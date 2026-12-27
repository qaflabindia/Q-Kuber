import { authorizeDevelopment } from "../capabilities/instance.ts";
/**
 * Due-date triggers (AGT-20): agent work that starts itself on a date. A schedule belongs to one
 * person in one book and runs once, weekly or monthly, a set number of days before each due date.
 * Each run creates an ordinary Orchestrator task for that person (deduplicated by schedule and due
 * date), so it is authorized again at that time under their mandate. A schedule whose owner may no
 * longer queue work is paused with the reason, never run as someone else.
 */
import { createHash, randomUUID } from "node:crypto";
import type { Migration } from "@kuber/eventstore";
import { rlsForTables } from "@kuber/identity";
import type { Cell } from "../cell.ts";
import type { ScheduleInput } from "./runtime-tools.ts";

export const SCHEDULE_MIGRATIONS: Migration[] = [{ id: "agent-schedules-001", sql: `
CREATE TABLE agent.task_schedules (
 tenant_id TEXT NOT NULL, schedule_id UUID NOT NULL, book_id TEXT NOT NULL, principal TEXT NOT NULL,
 payload TEXT NOT NULL, cadence TEXT NOT NULL CHECK(cadence IN ('once','weekly','monthly')), day INT,
 next_due DATE NOT NULL, lead_days INT NOT NULL DEFAULT 0 CHECK(lead_days BETWEEN 0 AND 15),
 status TEXT NOT NULL CHECK(status IN ('active','paused','ended')), last_run DATE, last_task UUID, last_error TEXT,
 created_by TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
 PRIMARY KEY(tenant_id,schedule_id)
);
CREATE INDEX task_schedules_due ON agent.task_schedules((next_due - lead_days)) WHERE status='active';
CREATE INDEX task_schedules_owner ON agent.task_schedules(tenant_id,book_id,principal);
` + rlsForTables("agent", ["task_schedules"]) }];

const conflict = (message: string, statusCode = 409) => Object.assign(new Error(message), { statusCode });
const ctx = (id: string) => `agent-schedule|${id}|payload`;
const day = (iso: string) => new Date(`${iso}T00:00:00Z`);
const iso = (d: Date) => d.toISOString().slice(0, 10);
export const addDays = (date: string, n: number) => { const d = day(date); d.setUTCDate(d.getUTCDate() + n); return iso(d); };
const lastOfMonth = (y: number, m: number) => new Date(Date.UTC(y, m + 1, 0)).getUTCDate();

/** The first due date on or after `from` for this cadence. Monthly day 31 means the last day of each month. */
export function nextDue(cadence: "weekly" | "monthly", d: number, from: string): string {
  const start = day(from);
  if (cadence === "weekly") {
    const isoDay = ((start.getUTCDay() + 6) % 7) + 1;        // 1 = Monday … 7 = Sunday
    return addDays(from, (d - isoDay + 7) % 7);
  }
  let y = start.getUTCFullYear(), m = start.getUTCMonth();
  for (;;) {
    const dd = d >= 29 ? lastOfMonth(y, m) : d;
    const candidate = iso(new Date(Date.UTC(y, m, dd)));
    if (candidate >= from) return candidate;
    m++; if (m > 11) { m = 0; y++; }
  }
}

export interface Schedule {
  id: string; book: string; principal: string; goal: string; mode: "finance" | "administration" | "auto"; cadence: "once" | "weekly" | "monthly"; day: number | null;
  nextDue: string; nextRun: string; leadDays: number; status: "active" | "paused" | "ended"; lastRun: string | null; lastTask: string | null; lastError: string | null; createdBy: string;
}
type Row = { schedule_id: string; book_id: string; principal: string; payload: string; cadence: Schedule["cadence"]; day: number | null; next_due: Date | string; lead_days: number;
  status: Schedule["status"]; last_run: Date | string | null; last_task: string | null; last_error: string | null; created_by: string; tenant_id: string };
const dateOf = (v: Date | string | null) => v === null ? null : typeof v === "string" ? v.slice(0, 10) : iso(v);

/** A stable request id for one run, so a run that is retried (or ticked twice) is one task. */
export const runRequestId = (scheduleId: string, due: string) => {
  const h = createHash("sha256").update(`${scheduleId}|${due}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
};

export interface TaskCreator { create(tenant: string, principal: string, book: string, raw: unknown): Promise<{ id: string }> }

export class Schedules {
  constructor(private cell: Cell) {}

  async create(tenant: string, book: string, principal: string, input: ScheduleInput & { mode?: "finance" | "administration" | "auto" }, today: string): Promise<Schedule> {
    const mode = input.mode ?? "finance";
    if (mode === "administration") await authorizeDevelopment(this.cell, tenant, principal, book);
    else await this.cell.identity.authorize(tenant, principal, "copilot", { book });
    if (input.cadence !== "once" && input.day === undefined) throw conflict("Give the day: 1 (Monday) to 7 for weekly, 1 to 28 or 31 (last day) for monthly.", 400);
    if (input.cadence === "weekly" && input.day! > 7) throw conflict("A weekly day is 1 (Monday) to 7 (Sunday).", 400);
    if (input.cadence === "monthly" && input.day! > 28 && input.day !== 31) throw conflict("A monthly day is 1 to 28, or 31 for the last day of the month.", 400);
    if (input.cadence === "once" && !input.due) throw conflict("A one-off schedule needs its due date.", 400);
    const earliest = addDays(today, input.leadDays);
    const due = input.cadence === "once" ? input.due! : nextDue(input.cadence, input.day!, input.due && input.due > earliest ? input.due : earliest);
    if (due < today) throw conflict("That due date has passed.", 400);
    const keys = await this.cell.store.keys(tenant), id = randomUUID();
    const row = await this.cell.store.tenantTx(tenant, async (tx) => {
      const [n] = await tx<{ n: number }[]>`SELECT count(*)::int AS n FROM agent.task_schedules WHERE tenant_id=${tenant} AND principal=${principal} AND status='active'`;
      if (n!.n >= 50) throw conflict("You have 50 active schedules. Pause or end some first.", 429);
      const [r] = await tx<Row[]>`INSERT INTO agent.task_schedules(tenant_id,schedule_id,book_id,principal,payload,cadence,day,next_due,lead_days,status,created_by)
        VALUES(${tenant},${id},${book},${principal},${keys.sealJson({ goal: input.goal, mode }, ctx(id))},${input.cadence},${input.cadence === "once" ? null : input.day!},${due},${input.leadDays},'active',${principal}) RETURNING *`;
      return r!;
    });
    return this.view(tenant, row);
  }

  async list(tenant: string, book: string, principal: string): Promise<Schedule[]> {
    await this.cell.identity.authorize(tenant, principal, "self", { book });
    const rows = await this.cell.store.tenantTx(tenant, (tx) => tx<Row[]>`SELECT * FROM agent.task_schedules WHERE tenant_id=${tenant} AND book_id=${book} AND principal=${principal}
      ORDER BY (status='active') DESC, next_due, created_at LIMIT 100`);
    return Promise.all(rows.map((r) => this.view(tenant, r)));
  }

  async decide(tenant: string, book: string, principal: string, id: string, action: "pause" | "resume" | "end", today: string): Promise<Schedule> {
    await this.cell.identity.authorize(tenant, principal, "self", { book });
    const row = await this.cell.store.tenantTx(tenant, async (tx) => {
      const [r] = await tx<Row[]>`SELECT * FROM agent.task_schedules WHERE tenant_id=${tenant} AND book_id=${book} AND principal=${principal} AND schedule_id=${id} FOR UPDATE`;
      if (!r) throw conflict("Schedule not found", 404);
      if (r.status === "ended") throw conflict("This schedule has ended.");
      let due = dateOf(r.next_due)!;
      // Resuming skips due dates that passed while paused: no burst of late runs.
      if (action === "resume" && r.cadence !== "once") while (addDays(due, -r.lead_days) < today) due = nextDue(r.cadence, r.day!, addDays(due, 1));
      if (action === "resume" && r.cadence === "once" && due < today) throw conflict("This one-off schedule's due date has passed.");
      const status = action === "pause" ? "paused" : action === "resume" ? "active" : "ended";
      const [u] = await tx<Row[]>`UPDATE agent.task_schedules SET status=${status},next_due=${due},last_error=${action === "resume" ? null : r.last_error},updated_at=now()
        WHERE tenant_id=${tenant} AND schedule_id=${id} RETURNING *`;
      return u!;
    });
    return this.view(tenant, row);
  }

  /** Start every run due on or before `today`. Called by the Orchestrator's timer; safe to call twice. Returns the tasks created. */
  async runDue(orchestrator: TaskCreator, today: string, limit = 50): Promise<{ schedule: string; task?: string; error?: string }[]> {
    const due = await this.cell.store.systemTx((tx) => tx<Row[]>`SELECT * FROM agent.task_schedules WHERE status='active' AND next_due - lead_days <= ${today}::date
      ORDER BY next_due - lead_days, schedule_id LIMIT ${limit}`);
    const out: { schedule: string; task?: string; error?: string }[] = [];
    for (const r of due) {
      const dueDate = dateOf(r.next_due)!;
      const { goal, mode } = (await this.cell.store.keys(r.tenant_id)).openJson<{ goal: string; mode: Schedule["mode"] }>(r.payload, ctx(r.schedule_id));
      try {
        const task = await orchestrator.create(r.tenant_id, r.principal, r.book_id, {
          requestId: runRequestId(r.schedule_id, dueDate), goal: `${goal}\n\nScheduled work, due ${dueDate}.`.slice(0, 2000),
          project: `sched-${r.schedule_id.slice(0, 8)}-${dueDate}`, mode, start: true,
        });
        const next = r.cadence === "once" ? null : nextDue(r.cadence, r.day!, addDays(dueDate, 1));
        await this.cell.store.systemTx((tx) => tx`UPDATE agent.task_schedules SET last_run=${dueDate}, last_task=${task.id}, last_error=NULL,
          next_due=${next ?? dueDate}, status=${next ? "active" : "ended"}, updated_at=now() WHERE tenant_id=${r.tenant_id} AND schedule_id=${r.schedule_id} AND next_due=${dueDate}`);
        out.push({ schedule: r.schedule_id, task: task.id });
      } catch (e) {
        const error = (e instanceof Error ? e.message : String(e)).slice(0, 300);
        // The owner may no longer queue this work (role, scope or membership changed): pause, never run as someone else.
        await this.cell.store.systemTx((tx) => tx`UPDATE agent.task_schedules SET status='paused', last_error=${error}, updated_at=now() WHERE tenant_id=${r.tenant_id} AND schedule_id=${r.schedule_id}`);
        out.push({ schedule: r.schedule_id, error });
      }
    }
    return out;
  }

  private async view(tenant: string, r: Row): Promise<Schedule> {
    const { goal, mode } = (await this.cell.store.keys(tenant)).openJson<{ goal: string; mode: Schedule["mode"] }>(r.payload, ctx(r.schedule_id));
    const nd = dateOf(r.next_due)!;
    return { id: r.schedule_id, book: r.book_id, principal: r.principal, goal, mode, cadence: r.cadence, day: r.day, nextDue: nd, nextRun: addDays(nd, -r.lead_days), leadDays: r.lead_days,
      status: r.status, lastRun: dateOf(r.last_run), lastTask: r.last_task, lastError: r.last_error, createdBy: r.created_by };
  }
}
