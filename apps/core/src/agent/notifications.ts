/**
 * Notifications (AGT-28): the agent's work reaching the people who must act, without them watching a
 * board. Read from the event log with a durable per-event delivery record and a commit-aware low-water
 * mark, so nothing is missed across restarts, handler failures or out-of-order commits, and nothing is
 * sent twice (each notification is unique per person, kind and subject):
 *   - a task waits for its owner's answer, ends blocked (plans to approve, a failed check) or fails,
 *     or completes;
 *   - plans the agent prepared for someone: the owner is told; when the owner may not approve plans,
 *     or the workspace requires a second approver, every other member who may approve in the book is told;
 *   - a hand-off reaches a role (its members are told), and its sender hears when it is done or declined;
 *   - a code change waits for an instance operator's review, and its preparer hears the decision.
 * Each notification is sealed in the person's inbox (read in the web shell and the iOS Inbox). A
 * workspace may also forward them to a webhook it configures (Slack, Teams or an e-mail gateway): the
 * forwarded message names only the kind of work and the link, never book content.
 */
import { createHmac, randomUUID } from "node:crypto";
import type { Envelope } from "@kuber/contracts";
import { DeadLetterStore, type Migration } from "@kuber/eventstore";
import { can, rlsForTables, type PersonRole } from "@kuber/identity";
import type { Cell } from "../cell.ts";

export const NOTIFICATION_MIGRATIONS: Migration[] = [{ id: "agent-notifications-001", sql: `
CREATE TABLE agent.notifications (
 tenant_id TEXT NOT NULL, notification_id UUID NOT NULL, principal TEXT NOT NULL, book_id TEXT NOT NULL,
 kind TEXT NOT NULL, subject TEXT NOT NULL, body TEXT NOT NULL, read_at TIMESTAMPTZ, created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
 PRIMARY KEY(tenant_id,notification_id), UNIQUE(tenant_id,principal,kind,subject)
);
CREATE INDEX notifications_unread ON agent.notifications(tenant_id,principal,book_id,created_at DESC) WHERE read_at IS NULL;
CREATE TABLE agent.notification_settings (
 tenant_id TEXT PRIMARY KEY, webhook TEXT, updated_by TEXT NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE agent.notification_cursor (id INT PRIMARY KEY CHECK(id=1), position BIGINT NOT NULL);
` + rlsForTables("agent", ["notifications", "notification_settings"]) }, { id: "agent-notifications-002", sql: `
-- Per-event delivery record: an event is handled until it is delivered (or given up and dead-lettered),
-- however many pumps that takes, and whatever order the transactions that wrote the events committed in.
CREATE TABLE agent.notification_deliveries (
 global_position BIGINT PRIMARY KEY, attempts INT NOT NULL DEFAULT 0, delivered_at TIMESTAMPTZ, last_error TEXT,
 updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- The cursor becomes a commit-aware low-water mark: a candidate head is promoted only once every
-- transaction that could still commit an event at or below it has ended.
ALTER TABLE agent.notification_cursor ADD COLUMN pending_head BIGINT, ADD COLUMN pending_xmax xid8, ADD COLUMN pending_at TIMESTAMPTZ;
` }];

export type NotificationKind = "task_waiting" | "task_blocked" | "task_failed" | "task_completed" | "plans_for_you" | "handoff" | "handoff_closed" | "change_review" | "change_decided" | "task_message" | "zte_alert";
export interface Notification { id: string; book: string; kind: NotificationKind; title: string; detail: string; href: string; read: boolean; createdAt: string }
type Row = { notification_id: string; book_id: string; kind: NotificationKind; body: string; read_at: Date | null; created_at: Date };
const ctx = (id: string) => `agent-notification|${id}|body`;
const settingsCtx = (tenant: string) => `agent-notification-settings|${tenant}|webhook`;
const conflict = (message: string, statusCode = 409) => Object.assign(new Error(message), { statusCode });
const short = (s: string, n = 120) => { const l = s.replace(/\s+/g, " ").trim(); return l.length > n ? `${l.slice(0, n - 1)}…` : l; };
/** What a forwarded message may say: the kind of work only. */
const NEUTRAL: Record<NotificationKind, string> = {
  task_waiting: "A Q-Kuber task is waiting for your answer", task_blocked: "A Q-Kuber task needs your attention", task_failed: "A Q-Kuber task failed",
  task_completed: "A Q-Kuber task finished", plans_for_you: "Plans prepared by Q-Kuber wait for your approval", handoff: "Work was handed to your role",
  handoff_closed: "A hand-off you sent was closed", change_review: "A code change waits for review", change_decided: "A code change you prepared was decided", task_message: "Someone wrote on a Q-Kuber task you follow",
  zte_alert: "Q-Kuber's Zero Trust Execution flagged an action for your review",
};
export const NOTIFY_TYPES = ["OrchestratorTaskChanged", "AgentHandOffChanged", "AgentChangeChanged", "AgentTaskMessagePosted", "ZteBreachFlagged", "ZteDecisionRecorded"];

export interface WebhookSender { (url: string, body: string, signature: string): Promise<void> }
const fetchSender: WebhookSender = async (url, body, signature) => {
  const r = await fetch(url, { method: "POST", redirect: "error", headers: { "content-type": "application/json", "x-kuber-signature": signature }, body, signal: AbortSignal.timeout(10_000) });
  if (!r.ok) throw new Error(`webhook HTTP ${r.status}`);
};

/** The consumer name under which given-up events are dead-lettered. */
export const NOTIFY_CONSUMER = "agent-notifications";
export interface PumpOptions {
  /** Attempts before an event is given up and dead-lettered (default 8, about eight minutes of pumps). */
  maxAttempts?: number;
  /** How long after a candidate head is seen before its transactions are fenced (default 5 s). */
  settleMs?: number;
}

export class Notifications {
  private maxAttempts: number; private settleMs: number;
  constructor(private cell: Cell, private send: WebhookSender = fetchSender, opts: PumpOptions = {}) {
    this.maxAttempts = opts.maxAttempts ?? 8; this.settleMs = opts.settleMs ?? 5_000;
  }

  // ------------------------------------------------------------------ reading
  async list(tenant: string, book: string, principal: string, opts: { unread?: boolean; limit?: number } = {}): Promise<{ unread: number; items: Notification[] }> {
    await this.cell.identity.authorize(tenant, principal, "self", { book });
    const keys = await this.cell.store.keys(tenant);
    return this.cell.store.tenantTx(tenant, async (tx) => {
      const [c] = await tx<{ n: number }[]>`SELECT count(*)::int AS n FROM agent.notifications WHERE tenant_id=${tenant} AND principal=${principal} AND book_id=${book} AND read_at IS NULL`;
      const rows = (opts.limit ?? 50) === 0 ? [] : await tx<Row[]>`SELECT notification_id, book_id, kind, body, read_at, created_at FROM agent.notifications
        WHERE tenant_id=${tenant} AND principal=${principal} AND book_id=${book} ${opts.unread ? tx`AND read_at IS NULL` : tx``} ORDER BY created_at DESC LIMIT ${Math.min(opts.limit ?? 50, 200)}`;
      return { unread: c!.n, items: rows.map((r) => ({ id: r.notification_id, book: r.book_id, kind: r.kind, ...keys.openJson<{ title: string; detail: string; href: string }>(r.body, ctx(r.notification_id)), read: !!r.read_at, createdAt: r.created_at.toISOString() })) };
    });
  }

  /** Mark one notification read, or all of the person's in this book. */
  async markRead(tenant: string, book: string, principal: string, id: string | "all"): Promise<number> {
    await this.cell.identity.authorize(tenant, principal, "self", { book });
    const rows = await this.cell.store.tenantTx(tenant, (tx) => id === "all"
      ? tx`UPDATE agent.notifications SET read_at=now() WHERE tenant_id=${tenant} AND principal=${principal} AND book_id=${book} AND read_at IS NULL RETURNING 1`
      : tx`UPDATE agent.notifications SET read_at=now() WHERE tenant_id=${tenant} AND principal=${principal} AND notification_id=${id} AND read_at IS NULL RETURNING 1`);
    return rows.length;
  }

  // ------------------------------------------------------------------ webhook setting (Admin)
  async settings(tenant: string, principal: string): Promise<{ webhook: string | null; signingKey?: string }> {
    await this.cell.identity.authorize(tenant, principal, "settings.manage");
    const [r] = await this.cell.store.tenantTx(tenant, (tx) => tx<{ webhook: string | null }[]>`SELECT webhook FROM agent.notification_settings WHERE tenant_id=${tenant}`);
    if (!r?.webhook) return { webhook: null };
    const url = (await this.cell.store.keys(tenant)).openJson<{ url: string }>(r.webhook, settingsCtx(tenant)).url;
    return { webhook: url.replace(/^(https:\/\/[^/]+).*/, "$1/…"), signingKey: this.signingKey(tenant) };
  }
  async setWebhook(tenant: string, principal: string, url: string | null): Promise<{ webhook: string | null; signingKey?: string }> {
    await this.cell.identity.authorize(tenant, principal, "settings.manage");
    if (url !== null) {
      let u: URL;
      try { u = new URL(url); } catch { throw conflict("Give the webhook as an https:// address.", 400); }
      if (u.protocol !== "https:" || u.username || u.password) throw conflict("The webhook must be an https:// address without a user name or password.", 400);
    }
    const sealed = url === null ? null : (await this.cell.store.keys(tenant)).sealJson({ url }, settingsCtx(tenant));
    await this.cell.store.tenantTx(tenant, (tx) => tx`INSERT INTO agent.notification_settings(tenant_id,webhook,updated_by) VALUES(${tenant},${sealed},${principal})
      ON CONFLICT (tenant_id) DO UPDATE SET webhook=EXCLUDED.webhook, updated_by=EXCLUDED.updated_by, updated_at=now()`);
    return this.settings(tenant, principal);
  }

  // ------------------------------------------------------------------ the pump
  /**
   * Turn new events into notifications. Called by the Orchestrator's timer; safe to call twice or concurrently.
   *
   * Delivery is acknowledged per event (agent.notification_deliveries): an event whose handler fails stays
   * pending and is retried on the next pump, and is dead-lettered only after `maxAttempts`. Every pump scans
   * all undelivered events above the cursor, so an event that commits after a later-positioned one (positions
   * come from a sequence, assigned before commit) is still found.
   *
   * The cursor is only a low-water mark that bounds the scan. It never passes an undelivered event, and it
   * never passes a position that an open transaction could still commit: a candidate head (the sequence's
   * last value) is fenced with the snapshot's xmax once `settleMs` has passed (by then every transaction that
   * drew a position at or below it has an xid), and promoted only when the oldest running xid is past that fence.
   */
  async pump(limit = 500): Promise<number> {
    const [cur] = await this.cell.store.systemTx((tx) => tx<{ position: string }[]>`SELECT position::text FROM agent.notification_cursor WHERE id=1`);
    if (!cur) {
      // First run: start from now, never from the whole history.
      const [head] = await this.cell.store.systemTx((tx) => tx<{ pos: string }[]>`SELECT COALESCE(max(global_position),0)::text AS pos FROM es.events`);
      await this.cell.store.systemTx((tx) => tx`INSERT INTO agent.notification_cursor(id,position) VALUES(1,${head?.pos ?? "0"}) ON CONFLICT (id) DO NOTHING`);
      return 0;
    }
    const settled = await this.settle();
    const pending = await this.cell.store.systemTx((tx) => tx<{ pos: string }[]>`SELECT e.global_position::text AS pos FROM es.events e
      WHERE e.global_position > ${cur.position}::bigint AND e.type IN ${tx(NOTIFY_TYPES)}
        AND NOT EXISTS (SELECT 1 FROM agent.notification_deliveries d WHERE d.global_position=e.global_position AND d.delivered_at IS NOT NULL)
      ORDER BY e.global_position LIMIT ${limit}`);
    const events = pending.length ? await this.cell.store.readEvents({ positions: pending.map((p) => p.pos), limit }) : [];
    let made = 0;
    for (const e of events) {
      try {
        made += await this.handle(e.meta.tenantId, e.type, e.data as Record<string, unknown>, e.meta.principal);
        await this.cell.store.systemTx((tx) => tx`INSERT INTO agent.notification_deliveries(global_position,attempts,delivered_at) VALUES(${e.globalPosition}::bigint,1,now())
          ON CONFLICT (global_position) DO UPDATE SET attempts=agent.notification_deliveries.attempts+1, delivered_at=COALESCE(agent.notification_deliveries.delivered_at, now()), updated_at=now()`);
      } catch (err) {
        await this.failed(e, err).catch((x) => console.error(`notification failure for ${e.type} at ${e.globalPosition} could not be recorded: ${x instanceof Error ? x.message : x}`));
      }
    }
    if (settled !== null) await this.advance(cur.position, settled);
    return made;
  }

  /** A handler failed: count the attempt, and give the event up to the dead letters once attempts run out. */
  private async failed(e: Envelope, err: unknown) {
    const msg = (err instanceof Error ? err.message : String(err)).slice(0, 2000);
    const [r] = await this.cell.store.systemTx((tx) => tx<{ attempts: number }[]>`INSERT INTO agent.notification_deliveries(global_position,attempts,last_error) VALUES(${e.globalPosition}::bigint,1,${msg})
      ON CONFLICT (global_position) DO UPDATE SET attempts=agent.notification_deliveries.attempts+1, last_error=EXCLUDED.last_error, updated_at=now() RETURNING attempts`);
    const attempts = r?.attempts ?? 1;
    if (attempts < this.maxAttempts) { console.error(`notification for ${e.type} at ${e.globalPosition} failed (attempt ${attempts} of ${this.maxAttempts}), will retry: ${msg}`); return; }
    await new DeadLetterStore(this.cell.store).record(NOTIFY_CONSUMER, e, attempts, err);
    await this.cell.store.systemTx((tx) => tx`UPDATE agent.notification_deliveries SET delivered_at=now(), updated_at=now() WHERE global_position=${e.globalPosition}::bigint AND delivered_at IS NULL`);
    console.error(`notification for ${e.type} at ${e.globalPosition} given up after ${attempts} attempts and dead-lettered: ${msg}`);
  }

  /**
   * One step of the commit-aware checkpoint. Returns a head below which no transaction can still commit an
   * event, or null while none is ready. Three stages, one per pump: note the sequence head; after `settleMs`,
   * fence it with the current snapshot's xmax; once the oldest running xid reaches the fence, it is settled.
   */
  private async settle(): Promise<string | null> {
    return this.cell.store.systemTx(async (tx) => {
      const [c] = await tx<{ head: string | null; xmax: string | null; aged: boolean }[]>`SELECT pending_head::text AS head, pending_xmax::text AS xmax,
        (pending_at IS NOT NULL AND pending_at <= now() - make_interval(secs => ${this.settleMs / 1000})) AS aged FROM agent.notification_cursor WHERE id=1 FOR UPDATE`;
      if (!c) return null;
      if (c.head !== null && c.xmax !== null) {
        const [s] = await tx<{ done: boolean }[]>`SELECT pg_snapshot_xmin(pg_current_snapshot()) >= ${c.xmax}::xid8 AS done`;
        if (!s?.done) return null;
        await tx`UPDATE agent.notification_cursor SET pending_head=NULL, pending_xmax=NULL, pending_at=NULL WHERE id=1`;
        return c.head;
      }
      if (c.head !== null) {
        if (c.aged) await tx`UPDATE agent.notification_cursor SET pending_xmax=pg_snapshot_xmax(pg_current_snapshot()) WHERE id=1`;
        return null;
      }
      // The sequence's last value covers positions drawn by transactions that have not committed yet.
      await tx`UPDATE agent.notification_cursor SET pending_head=(SELECT last_value FROM es.events_global_position_seq), pending_xmax=NULL, pending_at=now() WHERE id=1`;
      return null;
    });
  }

  /** Move the low-water mark to the settled head, but never past an undelivered event; forget deliveries below it. */
  private async advance(from: string, settled: string) {
    await this.cell.store.systemTx(async (tx) => {
      const [u] = await tx<{ pos: string | null }[]>`SELECT min(e.global_position)::text AS pos FROM es.events e
        WHERE e.global_position > ${from}::bigint AND e.global_position <= ${settled}::bigint AND e.type IN ${tx(NOTIFY_TYPES)}
          AND NOT EXISTS (SELECT 1 FROM agent.notification_deliveries d WHERE d.global_position=e.global_position AND d.delivered_at IS NOT NULL)`;
      const to = u?.pos ? (BigInt(u.pos) - 1n).toString() : settled;
      if (BigInt(to) <= BigInt(from)) return;
      const [moved] = await tx<{ position: string }[]>`UPDATE agent.notification_cursor SET position=GREATEST(position, ${to}::bigint) WHERE id=1 RETURNING position::text`;
      await tx`DELETE FROM agent.notification_deliveries WHERE global_position <= ${moved!.position}::bigint`;
    });
  }

  protected async handle(tenant: string, type: string, d: Record<string, unknown>, by: string): Promise<number> {
    if (!tenant) return 0;
    if (type === "OrchestratorTaskChanged") return this.task(tenant, String(d.taskId), String(d.bookId), String(d.status));
    if (type === "AgentHandOffChanged") return this.handoff(tenant, String(d.handOffId), String(d.bookId), String(d.toRole), String(d.status), String(d.by ?? by));
    if (type === "AgentChangeChanged") return this.change(tenant, String(d.changeId), String(d.bookId), String(d.status), String(d.by ?? by));
    if (type === "AgentTaskMessagePosted") return this.message(tenant, String(d.taskId), String(d.bookId), Number(d.seq), String(d.kind), String(d.owner), String(d.by ?? by));
    if (type === "ZteBreachFlagged") return this.zte(tenant, "breach", d);
    if (type === "ZteDecisionRecorded" && d.decision === "escalate" && d.turnId) return this.zte(tenant, "escalate", d);
    return 0;
  }

  /**
   * ZTE flags the person the agent acted for (for an outside agent with no person: the book's Admins): a potential breach it
   * stopped, or an action that waits for their approval. The text names the tool, the check and the evidence id only.
   */
  private async zte(tenant: string, what: "breach" | "escalate", d: Record<string, unknown>): Promise<number> {
    const book = String(d.bookId), person = String(d.onBehalfOf ?? ""), tool = String(d.tool ?? "an action"), id = String(d.requestId);
    const to = person && !person.startsWith("agent:") && !person.startsWith("system:") ? [person]
      : (await this.cell.identity.members(tenant)).filter((m) => m.status === "active" && (m.books === null || m.books.includes(book))
          && can(m.role as PersonRole, "settings.manage")).map((m) => m.principal);
    const href = d.taskId ? `/orchestrator#task-${String(d.taskId)}` : "/agent";
    const body = what === "breach"
      ? { title: `ZTE ${d.stopped === "flagged" ? "flagged" : "stopped"} ${tool}: possible breach (${String(d.check)}, ${String(d.severity)})`, detail: `${short(String(d.detail ?? ""), 200)} · evidence ${id}`, href }
      : { title: d.enforced === false ? `Q-Kuber ran ${tool}: please review and approve` : `Q-Kuber needs your approval to run ${tool}`, detail: `${short(String(d.detail ?? ""), 200)} · evidence ${id} · turn ${String(d.turnId)}`, href };
    let n = 0;
    for (const p of to) n += await this.add(tenant, book, p, "zte_alert", `${what}:${id}`, body);
    return n;
  }

  private async task(tenant: string, id: string, book: string, status: string): Promise<number> {
    if (!["waiting", "blocked", "failed", "completed"].includes(status)) return 0;
    const [row] = await this.cell.store.tenantTx(tenant, (tx) => tx<{ principal: string; payload: string; result: string | null; parent_id: string | null }[]>`SELECT principal, payload, result, parent_id FROM agent.orchestrator_tasks WHERE tenant_id=${tenant} AND task_id=${id}`);
    if (!row || row.parent_id) return 0;                       // a subtask reports to its parent, not to the person
    const keys = await this.cell.store.keys(tenant);
    const goal = keys.openJson<{ goal: string }>(row.payload, `orchestrator|${id}|input`).goal;
    const result = row.result ? keys.openJson<{ reply?: string; cards?: { kind?: string; status?: string }[]; waitingFor?: { question?: string }; check?: { verdict?: string } }>(row.result, `orchestrator|${id}|result`) : null;
    const href = `/orchestrator#task-${id}`;
    let n = 0;
    if (status === "waiting") {
      if (result?.waitingFor?.question?.startsWith("Waiting for ") && /subtasks?:/.test(result.waitingFor.question)) return 0;   // waiting for its own subtasks
      n += await this.add(tenant, book, row.principal, "task_waiting", `${id}:${status}:${await this.version(tenant, id)}`, { title: `Q-Kuber asks: ${short(result?.waitingFor?.question ?? "a question about your task")}`, detail: short(goal, 200), href });
    } else if (status === "blocked") {
      const plans = (result?.cards ?? []).filter((c) => c.kind === "write" && c.status === "proposed").length;
      n += await this.add(tenant, book, row.principal, "task_blocked", `${id}:${status}:${await this.version(tenant, id)}`, {
        title: plans ? `${plans} plan${plans === 1 ? "" : "s"} from your task wait for approval` : result?.check?.verdict === "fail" ? "Your task did not pass its check" : "Your task needs your attention",
        detail: short(goal, 200), href });
      if (plans) n += await this.approvers(tenant, book, row.principal, id, goal);
    } else {
      n += await this.add(tenant, book, row.principal, status === "failed" ? "task_failed" : "task_completed", `${id}:${status}:${await this.version(tenant, id)}`,
        { title: status === "failed" ? "Your task failed" : "Your task finished", detail: short(goal, 200), href });
    }
    return n;
  }
  private async version(tenant: string, id: string): Promise<number> {
    const [r] = await this.cell.store.tenantTx(tenant, (tx) => tx<{ attempts: number }[]>`SELECT attempts FROM agent.orchestrator_tasks WHERE tenant_id=${tenant} AND task_id=${id}`);
    return r?.attempts ?? 0;
  }

  /**
   * Plans the agent prepared for `owner`. By default the owner approves them (they were told above); others
   * are told only when the owner may not approve plans or the workspace requires a second approver.
   */
  private async approvers(tenant: string, book: string, owner: string, taskId: string, goal: string): Promise<number> {
    let n = 0;
    const members = await this.cell.identity.members(tenant);
    const self = members.find((m) => m.principal === owner);
    const ownerMayApprove = !!self && self.status === "active" && (self.books === null || self.books.includes(book)) && can(self.role as PersonRole, "plan.approve");
    if (ownerMayApprove && !(await this.cell.identity.settings(tenant)).requireSecondApprover) return 0;
    for (const m of members) {
      if (m.status !== "active" || m.principal === owner || !(m.books === null || m.books.includes(book)) || !can(m.role as PersonRole, "plan.approve")) continue;
      n += await this.add(tenant, book, m.principal, "plans_for_you", `${taskId}:${await this.version(tenant, taskId)}`, { title: `Plans Q-Kuber prepared for ${owner.slice(owner.indexOf(":") + 1)} wait for another approver`, detail: short(goal, 200), href: "/inbox" });
    }
    return n;
  }

  private async handoff(tenant: string, id: string, book: string, toRole: string, status: string, by: string): Promise<number> {
    const [h] = await this.cell.store.tenantTx(tenant, (tx) => tx<{ from_principal: string; body: string; decided_by: string | null }[]>`SELECT from_principal, body, decided_by FROM agent.handoffs WHERE tenant_id=${tenant} AND handoff_id=${id}`);
    if (!h) return 0;
    const { title } = (await this.cell.store.keys(tenant)).openJson<{ title: string }>(h.body, `agent-collab|${id}|handoff`);
    let n = 0;
    if (status === "open") {
      for (const m of await this.cell.identity.members(tenant)) {
        if (m.status !== "active" || m.role !== toRole || m.principal === by || !(m.books === null || m.books.includes(book))) continue;
        n += await this.add(tenant, book, m.principal, "handoff", id, { title: `Handed to ${toRole}: ${short(title)}`, detail: `From ${h.from_principal.slice(h.from_principal.indexOf(":") + 1)}`, href: "/inbox" });
      }
    } else if (h.from_principal !== by) {
      n += await this.add(tenant, book, h.from_principal, "handoff_closed", `${id}:${status}`, { title: `${status === "done" ? "Done" : "Declined"}: ${short(title)}`, detail: `By ${by.slice(by.indexOf(":") + 1)}`, href: "/inbox" });
    }
    return n;
  }

  private async change(tenant: string, id: string, book: string, status: string, by: string): Promise<number> {
    const [c] = await this.cell.store.tenantTx(tenant, (tx) => tx<{ principal: string; body: string }[]>`SELECT principal, body FROM agent.code_changes WHERE tenant_id=${tenant} AND change_id=${id}`);
    if (!c) return 0;
    const { title } = (await this.cell.store.keys(tenant)).openJson<{ title: string }>(c.body, `agent-change|${id}|body`);
    let n = 0;
    if (status === "proposed") {
      for (const op of this.cell.instanceOperators.filter((o) => o.tenant === tenant && o.principal !== c.principal))
        n += await this.add(tenant, book, op.principal, "change_review", id, { title: `Code change to review: ${short(title)}`, detail: `Prepared by Q-Kuber for ${c.principal.slice(c.principal.indexOf(":") + 1)}`, href: "/orchestrator" });
    } else if (c.principal !== by) {
      n += await this.add(tenant, book, c.principal, "change_decided", `${id}:${status}`, { title: `Code change ${status}: ${short(title)}`, detail: `By ${by.slice(by.indexOf(":") + 1)}`, href: "/orchestrator" });
    }
    return n;
  }

  /**
   * AGT-29: a person wrote on a task's thread. The owner hears of a colleague's message; the colleagues who
   * wrote on it hear of the owner's. The agent's own question or reply is told through the task's status.
   */
  private async message(tenant: string, id: string, book: string, seq: number, kind: string, owner: string, by: string): Promise<number> {
    if (kind !== "person") return 0;
    const [m] = await this.cell.store.tenantTx(tenant, (tx) => tx<{ body: string | null; used_attempt: number | null }[]>`SELECT body, used_attempt FROM agent.task_messages WHERE tenant_id=${tenant} AND task_id=${id} AND seq=${seq}`);
    if (!m?.body) return 0;
    const [t] = await this.cell.store.tenantTx(tenant, (tx) => tx<{ status: string; payload: string }[]>`SELECT status, payload FROM agent.orchestrator_tasks WHERE tenant_id=${tenant} AND task_id=${id}`);
    if (!t) return 0;
    // The owner's answer to a waiting task (recorded as read on the next attempt) is not news to anyone.
    if (by === owner && m.used_attempt !== null) return 0;
    const keys = await this.cell.store.keys(tenant);
    const text = keys.openJson<{ text: string }>(m.body, `agent-task-thread|${id}|${seq}`).text;
    const goal = keys.openJson<{ goal: string }>(t.payload, `orchestrator|${id}|input`).goal;
    const from = by.slice(by.indexOf(":") + 1);
    const to = by === owner ? (await this.cell.store.tenantTx(tenant, (tx) => tx<{ author: string }[]>`SELECT DISTINCT author FROM agent.task_messages WHERE tenant_id=${tenant} AND task_id=${id} AND kind='person' AND author<>${owner}`)).map((r) => r.author) : [owner];
    let n = 0;
    for (const p of to) n += await this.add(tenant, book, p, "task_message", `${id}:${seq}`, { title: `${from} wrote on ${p === owner ? "your task" : "a task you follow"}: ${short(text, 100)}`, detail: short(goal, 200), href: p === owner ? `/orchestrator#task-${id}` : `/orchestrator/follow/${id}` });
    return n;
  }

  /** One notification per person, kind and subject (a replayed event adds nothing), then the workspace webhook. */
  private async add(tenant: string, book: string, principal: string, kind: NotificationKind, subject: string, body: { title: string; detail: string; href: string }): Promise<number> {
    const id = randomUUID(), keys = await this.cell.store.keys(tenant);
    const rows = await this.cell.store.tenantTx(tenant, (tx) => tx`INSERT INTO agent.notifications(tenant_id,notification_id,principal,book_id,kind,subject,body)
      VALUES(${tenant},${id},${principal},${book},${kind},${subject},${keys.sealJson(body, ctx(id))}) ON CONFLICT (tenant_id,principal,kind,subject) DO NOTHING RETURNING 1`);
    if (!rows.length) return 0;
    await this.forward(tenant, { id, kind, principal, book, title: NEUTRAL[kind], href: body.href }).catch((e) => console.error(`notification webhook failed: ${e instanceof Error ? e.message : e}`));
    return 1;
  }

  private async forward(tenant: string, n: { id: string; kind: NotificationKind; principal: string; book: string; title: string; href: string }) {
    const [s] = await this.cell.store.tenantTx(tenant, (tx) => tx<{ webhook: string | null }[]>`SELECT webhook FROM agent.notification_settings WHERE tenant_id=${tenant}`);
    if (!s?.webhook) return;
    const keys = await this.cell.store.keys(tenant);
    const url = keys.openJson<{ url: string }>(s.webhook, settingsCtx(tenant)).url;
    const body = JSON.stringify({ id: n.id, tenant, book: n.book, to: n.principal, kind: n.kind, text: n.title, link: n.href, at: new Date().toISOString() });
    // Signed with a per-tenant key derived from the instance's notification key, so the receiver can tell Q-Kuber sent it.
    const signature = createHmac("sha256", this.signingKey(tenant)).update(body).digest("hex");
    await this.send(url, body, signature);
  }
  /** The per-tenant webhook signing key (shown to the Admin once, when they set the webhook). */
  signingKey(tenant: string) { return createHmac("sha256", process.env.KUBER_NOTIFY_SIGNING_KEY ?? process.env.CORE_AUTH_SECRET ?? "kuber-notify").update(`notify|${tenant}`).digest("hex"); }
}
