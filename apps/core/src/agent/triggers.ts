/**
 * Policy triggers (AGT-23): the work the Accounts department's policies say must start on its own.
 * The statutory calendar (GST, TDS, PF/ESI, advance tax), the period-end close and a bank statement
 * arriving each create an Orchestrator task for the person who owns that trigger in the book. An
 * Admin turns a trigger on and names its owner, who must hold one of the roles the policy names.
 *
 * Each run is an ordinary task for the owner, deduplicated by trigger and period (or statement), so
 * it is authorized again at run time under the owner's mandate. An owner who may no longer queue the
 * work pauses the trigger with the reason; a trigger never runs as someone else. Turning a trigger on
 * never back-fills: the first run is the next occurrence, or the next statement after that moment.
 */
import { createHash } from "node:crypto";
import type { Migration } from "@kuber/eventstore";
import { rlsForTables } from "@kuber/identity";
import type { Cell } from "../cell.ts";
import { addDays } from "./schedules.ts";

export const TRIGGER_MIGRATIONS: Migration[] = [{ id: "agent-triggers-001", sql: `
CREATE TABLE agent.policy_triggers (
 tenant_id TEXT NOT NULL, book_id TEXT NOT NULL, trigger_id TEXT NOT NULL, owner TEXT NOT NULL,
 status TEXT NOT NULL CHECK(status IN ('active','paused','off')), last_due DATE, last_task UUID, last_error TEXT,
 cursor BIGINT NOT NULL DEFAULT 0, updated_by TEXT NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
 PRIMARY KEY(tenant_id,book_id,trigger_id)
);
CREATE INDEX policy_triggers_active ON agent.policy_triggers(trigger_id) WHERE status='active';
` + rlsForTables("agent", ["policy_triggers"]) }];

const conflict = (message: string, statusCode = 409) => Object.assign(new Error(message), { statusCode });
const day = (iso: string) => new Date(`${iso}T00:00:00Z`);
const iso = (d: Date) => d.toISOString().slice(0, 10);
const ymd = (y: number, m: number, d: number) => iso(new Date(Date.UTC(y, m, d)));        // m is 0-based and may overflow
const lastDay = (y: number, m: number) => ymd(y, m + 1, 0);
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const monthName = (y: number, m: number) => { const d = new Date(Date.UTC(y, m, 1)); return `${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`; };

/** One occurrence of a periodic trigger: the period it covers and the statutory due date. */
export interface Occurrence { period: string; label: string; due: string }

export interface TriggerDef {
  id: string; policy: string; title: string; roles: string[]; kind: "calendar" | "event";
  /** Days before the due date the task is created (the policy's trigger). */
  leadDays: number;
  /** Occurrences whose due date falls in the month of `y`/`m` (0-based). */
  occurrences?: (y: number, m: number) => Occurrence[];
  goal: (o: Occurrence) => string;
}

/** The trigger catalogue, read from the policies (POL-101..104, POL-503, POL-504). */
export const TRIGGERS: TriggerDef[] = [
  { id: "gst-payment", policy: "POL-101", title: "GST payment", roles: ["controller", "superuser"], kind: "calendar", leadDays: 7,
    occurrences: (y, m) => [{ period: ymd(y, m - 1, 1).slice(0, 7), label: monthName(y, m - 1), due: ymd(y, m, 20) }],
    goal: (o) => `Prepare the GST payment for ${o.label} (GSTR-3B due ${o.due}) under POL-101. Check output tax against GSTR-1 as filed, input tax credit against GSTR-2B net of blocked and reversed credits, the electronic cash and credit ledgers, and funds in the paying account. Prepare the challan and the payment plan for approval, to pay by the due date minus 2 days. If the amount differs by more than 1% or ₹10,000, hold, explain the difference and hand it to the Controller.` },
  { id: "tds-deposit", policy: "POL-102", title: "TDS deposit", roles: ["controller", "superuser"], kind: "calendar", leadDays: 5,
    occurrences: (y, m) => {
      // Deductions of month m-1 are due on the 7th of month m; March deductions are due on 30 April.
      const prev = new Date(Date.UTC(y, m - 1, 1)).getUTCMonth();
      const out: Occurrence[] = [];
      if (prev !== 2) out.push({ period: ymd(y, m - 1, 1).slice(0, 7), label: monthName(y, m - 1), due: ymd(y, m, 7) });
      if (new Date(Date.UTC(y, m, 1)).getUTCMonth() === 3) out.push({ period: ymd(y, m - 1, 1).slice(0, 7), label: monthName(y, m - 1), due: ymd(y, m, 30) });
      return out;
    },
    goal: (o) => `Prepare the TDS deposit for deductions made in ${o.label} (due ${o.due}) under POL-102. Reconcile the TDS payable ledger with the deductions by section, check PAN-wise amounts and lower-deduction certificates, and prepare the challan and payment plan for approval. Hold and explain any difference between the ledger and the deductions.` },
  { id: "pf-esi", policy: "POL-103", title: "PF and ESI contributions", roles: ["controller", "superuser"], kind: "calendar", leadDays: 5,
    occurrences: (y, m) => [{ period: ymd(y, m - 1, 1).slice(0, 7), label: monthName(y, m - 1), due: ymd(y, m, 15) }],
    goal: (o) => `Prepare the PF and ESI contributions for wages of ${o.label} (due ${o.due}) under POL-103. Agree employer and employee contributions with the payroll register, check the payable ledgers, and prepare the payment plans for approval. Hold and explain any difference.` },
  { id: "advance-tax", policy: "POL-104", title: "Advance tax instalment", roles: ["superuser", "controller"], kind: "calendar", leadDays: 10,
    occurrences: (y, m) => {
      const pct: Record<number, [number, string]> = { 5: [15, "first"], 8: [45, "second"], 11: [75, "third"], 2: [100, "final"] };
      const p = pct[new Date(Date.UTC(y, m, 1)).getUTCMonth()];
      if (!p) return [];
      const fyStart = m <= 2 ? y - 1 : y;
      return [{ period: `FY${fyStart}-${String((fyStart + 1) % 100).padStart(2, "0")}-${p[1]}`, label: `the ${p[1]} instalment of FY ${fyStart}-${String((fyStart + 1) % 100).padStart(2, "0")} (cumulative ${p[0]}%)`, due: ymd(y, m, 15) }];
    },
    goal: (o) => `Prepare ${o.label}, due ${o.due}, under POL-104. Estimate the year's taxable income from the books to date and the budget, compute the cumulative instalment due less tax already paid and TDS credit, and prepare the challan and payment plan for the CFO's approval. Show the estimate and its assumptions.` },
  { id: "period-close", policy: "POL-504", title: "Period close", roles: ["controller", "superuser"], kind: "calendar", leadDays: 0,
    occurrences: (y, m) => {
      const mm = new Date(Date.UTC(y, m, 1)).getUTCMonth(), end = lastDay(y, m);
      const extra = mm === 2 ? " This is also the financial year end." : mm % 3 === 2 ? " This is also a quarter end." : "";
      return [{ period: end.slice(0, 7), label: `${monthName(y, m)}.${extra}`, due: end }];
    },
    goal: (o) => `Prepare the period close for ${o.label} Work through the close checklist under POL-504: bank reconciliations, suspense and clearing accounts, accruals and prepayments, depreciation, the trial balance, then prepare a soft close of the period for approval. Report anything that blocks the close and who must act.` },
  { id: "bank-reconciliation", policy: "POL-503", title: "Bank reconciliation on a new statement", roles: ["controller", "treasurer", "superuser"], kind: "event", leadDays: 0,
    goal: (o) => `Reconcile ${o.label} under POL-503. Match the statement lines to the books, explain every unmatched item, prepare plans for bank charges, interest and receipts that are not yet recorded, and report the reconciliation difference. The difference must be zero or every part of it explained.` },
];
const byId = new Map(TRIGGERS.map((t) => [t.id, t]));

/** Occurrences after the last one run whose task is due to be created by `today` (an overdue one included: late statutory work still has to be done). */
export function dueOccurrences(t: TriggerDef, today: string, after: string | null): Occurrence[] {
  if (!t.occurrences) return [];
  const d = day(today), out: Occurrence[] = [];
  // Look one month back (a run missed while the core was down) and far enough ahead to cover the lead time.
  for (let k = -1; k <= 1; k++) for (const o of t.occurrences(d.getUTCFullYear(), d.getUTCMonth() + k)) {
    if (addDays(o.due, -t.leadDays) <= today && (after === null || o.due > after)) out.push(o);
  }
  return out.sort((a, b) => a.due.localeCompare(b.due));
}

/** The latest occurrence whose run date is before `today` (the baseline when a trigger is turned on). */
export function lastPassed(t: TriggerDef, today: string): string | null {
  if (!t.occurrences) return null;
  const d = day(today); let best: string | null = null;
  for (let k = -2; k <= 1; k++) for (const o of t.occurrences(d.getUTCFullYear(), d.getUTCMonth() + k)) if (addDays(o.due, -t.leadDays) < today && (!best || o.due > best)) best = o.due;
  return best;
}

export const triggerRequestId = (tenant: string, book: string, trigger: string, key: string) => {
  const h = createHash("sha256").update(`policy-trigger|${tenant}|${book}|${trigger}|${key}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-b${h.slice(17, 20)}-${h.slice(20, 32)}`;
};

export interface TriggerView {
  id: string; policy: string; title: string; roles: string[]; kind: TriggerDef["kind"]; leadDays: number;
  status: "active" | "paused" | "off"; owner: string | null; lastDue: string | null; lastTask: string | null; lastError: string | null;
  /** For calendar triggers: the next due date and the day its task is created. */
  next: { due: string; runOn: string; label: string } | null;
}
type Row = { tenant_id: string; book_id: string; trigger_id: string; owner: string; status: "active" | "paused" | "off"; last_due: Date | string | null; last_task: string | null; last_error: string | null; cursor: string | number };
const dateOf = (v: Date | string | null) => v === null ? null : typeof v === "string" ? v.slice(0, 10) : iso(v);
export interface TaskCreator { create(tenant: string, principal: string, book: string, raw: unknown): Promise<{ id: string }> }

export class Triggers {
  constructor(private cell: Cell) {}

  async list(tenant: string, book: string, principal: string, today: string): Promise<TriggerView[]> {
    await this.cell.identity.authorize(tenant, principal, "self", { book });
    const rows = await this.cell.store.tenantTx(tenant, (tx) => tx<Row[]>`SELECT * FROM agent.policy_triggers WHERE tenant_id=${tenant} AND book_id=${book}`);
    const by = new Map(rows.map((r) => [r.trigger_id, r]));
    return TRIGGERS.map((t) => this.view(t, by.get(t.id), today));
  }

  /** Turn a trigger on (naming its owner), pause it or turn it off. Needs settings.manage in the book. */
  async set(tenant: string, book: string, principal: string, id: string, input: { action: "on" | "pause" | "off"; owner?: string }, today: string): Promise<TriggerView> {
    await this.cell.identity.authorize(tenant, principal, "settings.manage", { book });
    const t = byId.get(id);
    if (!t) throw conflict("Unknown trigger", 404);
    if (input.action === "off") {
      const [r] = await this.cell.store.tenantTx(tenant, (tx) => tx<Row[]>`UPDATE agent.policy_triggers SET status='off', updated_by=${principal}, updated_at=now()
        WHERE tenant_id=${tenant} AND book_id=${book} AND trigger_id=${id} RETURNING *`);
      return this.view(t, r, today);
    }
    if (input.action === "pause") {
      const [r] = await this.cell.store.tenantTx(tenant, (tx) => tx<Row[]>`UPDATE agent.policy_triggers SET status='paused', updated_by=${principal}, updated_at=now()
        WHERE tenant_id=${tenant} AND book_id=${book} AND trigger_id=${id} AND status<>'off' RETURNING *`);
      if (!r) throw conflict("This trigger is off.", 404);
      return this.view(t, r, today);
    }
    const owner = input.owner;
    if (!owner) throw conflict("Name the person who owns this trigger.", 400);
    const member = await this.cell.identity.member(tenant, owner);
    if (!member) throw conflict(`${owner} is not a member of this workspace.`, 400);
    if (!t.roles.includes(member.role)) throw conflict(`${t.policy} is owned by ${t.roles.join(" or ")}; ${owner} is ${member.role}.`, 400);
    await this.cell.identity.authorize(tenant, owner, "copilot", { book }).catch(() => { throw conflict(`${owner} may not queue agent work in this book.`, 400); });
    const [head] = await this.cell.store.systemTx((tx) => tx<{ pos: string }[]>`SELECT COALESCE(max(global_position),0)::text AS pos FROM es.events WHERE tenant_id=${tenant}`);
    const pos = head?.pos ?? "0";
    const baseline = lastPassed(t, today);
    const [r] = await this.cell.store.tenantTx(tenant, (tx) => tx<Row[]>`INSERT INTO agent.policy_triggers(tenant_id,book_id,trigger_id,owner,status,last_due,cursor,updated_by)
      VALUES(${tenant},${book},${id},${owner},'active',${baseline},${pos},${principal})
      ON CONFLICT (tenant_id,book_id,trigger_id) DO UPDATE SET owner=EXCLUDED.owner, status='active', last_error=NULL, updated_by=EXCLUDED.updated_by, updated_at=now(),
        last_due=CASE WHEN agent.policy_triggers.status='off' THEN EXCLUDED.last_due ELSE GREATEST(agent.policy_triggers.last_due, EXCLUDED.last_due) END,
        cursor=CASE WHEN agent.policy_triggers.status='off' THEN EXCLUDED.cursor ELSE agent.policy_triggers.cursor END
      RETURNING *`);
    return this.view(t, r, today);
  }

  /** Create every task that is due. Called by the Orchestrator's timer; safe to call twice. */
  async runDue(orchestrator: TaskCreator, today: string, limit = 100): Promise<{ trigger: string; book: string; task?: string; error?: string }[]> {
    const rows = await this.cell.store.systemTx((tx) => tx<Row[]>`SELECT * FROM agent.policy_triggers WHERE status='active' ORDER BY tenant_id, book_id, trigger_id LIMIT ${limit}`);
    const out: { trigger: string; book: string; task?: string; error?: string }[] = [];
    for (const r of rows) {
      const t = byId.get(r.trigger_id);
      if (!t) continue;
      try {
        if (t.kind === "calendar") {
          for (const o of dueOccurrences(t, today, dateOf(r.last_due))) {
            const task = await orchestrator.create(r.tenant_id, r.owner, r.book_id, {
              requestId: triggerRequestId(r.tenant_id, r.book_id, t.id, o.period), goal: `${o.due < today ? `This is overdue (due ${o.due}). ` : ""}${t.goal(o)}\n\nStarted by the ${t.title} trigger (${t.policy}).`.slice(0, 2000),
              project: `${t.id}-${o.period}`.slice(0, 60), mode: "finance", start: true,
            });
            await this.cell.store.systemTx((tx) => tx`UPDATE agent.policy_triggers SET last_due=${o.due}, last_task=${task.id}, last_error=NULL, updated_at=now()
              WHERE tenant_id=${r.tenant_id} AND book_id=${r.book_id} AND trigger_id=${t.id}`);
            out.push({ trigger: t.id, book: r.book_id, task: task.id });
          }
        } else {
          // Event payloads are sealed at rest: read them through the store, which opens them.
          const events = (await this.cell.store.readEvents({ tenantId: r.tenant_id, types: ["BankStatementImported"], after: String(r.cursor), limit: 20 }))
            .map((e) => ({ pos: e.globalPosition, data: e.data as Record<string, unknown> }));
          for (const e of events) {
            const d = e.data as { statementId: string; bookId: string; bankAccountId: string; periodFrom: string; periodTo: string; status: string };
            if (d.bookId === r.book_id) {
              const o: Occurrence = { period: d.statementId, label: `bank account ${d.bankAccountId} for the statement of ${d.periodFrom} to ${d.periodTo}${d.status === "held" ? " (the statement is held: report why before matching)" : ""}`, due: d.periodTo };
              const task = await orchestrator.create(r.tenant_id, r.owner, r.book_id, {
                requestId: triggerRequestId(r.tenant_id, r.book_id, t.id, d.statementId), goal: `${t.goal(o)}\n\nStarted by the ${t.title} trigger (${t.policy}).`.slice(0, 2000),
                project: `bankrec-${d.periodTo}`.slice(0, 60), mode: "finance", start: true, resources: [`bank_account:${d.bankAccountId}`.slice(0, 100)],
              });
              out.push({ trigger: t.id, book: r.book_id, task: task.id });
              await this.cell.store.systemTx((tx) => tx`UPDATE agent.policy_triggers SET last_due=${d.periodTo}, last_task=${task.id}, last_error=NULL WHERE tenant_id=${r.tenant_id} AND book_id=${r.book_id} AND trigger_id=${t.id}`);
            }
            await this.cell.store.systemTx((tx) => tx`UPDATE agent.policy_triggers SET cursor=GREATEST(cursor, ${e.pos}::bigint), updated_at=now() WHERE tenant_id=${r.tenant_id} AND book_id=${r.book_id} AND trigger_id=${t.id}`);
          }
        }
      } catch (e) {
        const error = (e instanceof Error ? e.message : String(e)).slice(0, 300);
        await this.cell.store.systemTx((tx) => tx`UPDATE agent.policy_triggers SET status='paused', last_error=${error}, updated_at=now() WHERE tenant_id=${r.tenant_id} AND book_id=${r.book_id} AND trigger_id=${r.trigger_id}`);
        out.push({ trigger: r.trigger_id, book: r.book_id, error });
      }
    }
    return out;
  }

  private view(t: TriggerDef, r: Row | undefined, today: string): TriggerView {
    const lastDue = r ? dateOf(r.last_due) : null;
    let next: TriggerView["next"] = null;
    if (t.occurrences) {
      const d = day(today);
      const all = [0, 1, 2, 3].flatMap((k) => t.occurrences!(d.getUTCFullYear(), d.getUTCMonth() + k)).filter((o) => o.due >= today && (!lastDue || o.due > lastDue)).sort((a, b) => a.due.localeCompare(b.due));
      if (all[0]) next = { due: all[0].due, runOn: addDays(all[0].due, -t.leadDays) < today ? today : addDays(all[0].due, -t.leadDays), label: all[0].label.replace(/\..*$/, "") };
    }
    return { id: t.id, policy: t.policy, title: t.title, roles: t.roles, kind: t.kind, leadDays: t.leadDays, status: r?.status ?? "off", owner: r?.owner ?? null,
      lastDue, lastTask: r?.last_task ?? null, lastError: r?.last_error ?? null, next };
  }
}
