/**
 * Operational metrics for monitoring (design 16.9): outbox backlog and age, open dead letters, how far each
 * consumer is behind, and whether the relay reaches the modules. Rendered in the Prometheus text format.
 *
 * Aggregates only: no tenant, book or person appears in a label, so the endpoint can be scraped by a system
 * that is not trusted with tenant data. The route is served only when KUBER_METRICS_TOKEN is set, and then
 * only to a request that presents it as a bearer token.
 *
 * Consumer lag has two parts. The count looks at the most recent LAG_WINDOW events, so a scrape every few seconds
 * stays cheap on a large event table. The age of the oldest unprocessed event does not depend on that window: an
 * event that has waited while more than LAG_WINDOW newer ones arrived must keep the stale-report alert firing, not
 * drop out of view. To find it without scanning the whole table on every scrape, each consumer keeps a watermark:
 * a position at or below which every relevant event was processed when last looked at. A scrape searches only above
 * it, stops at the first gap, and moves the watermark up to just below that gap, or (when there is none) to events
 * older than IN_FLIGHT_MARGIN_S so a transaction that commits late is still seen. The watermark is dropped and the
 * table rescanned from the start every FULL_RESCAN_MS, in case an inbox row was removed below it by hand.
 */
import { timingSafeEqual } from "node:crypto";
import type { Cell } from "./cell.ts";
import { CONSUMER_INPUTS } from "./ops-admin.ts";
import { MONITORED_CHECKS } from "./check-status.ts";

export const LAG_WINDOW = 50_000;
/** An event younger than this may still be in a transaction that has not committed: the watermark never passes it. */
export const IN_FLIGHT_MARGIN_S = 60;
export const FULL_RESCAN_MS = 60 * 60_000;

/** Per cell, per consumer: every relevant event at or below `position` was processed when last checked. */
const watermarks = new WeakMap<Cell, { reset: number; byConsumer: Map<string, bigint> }>();

export interface Sample { name: string; help: string; type: "gauge" | "counter"; labels?: Record<string, string>; value: number }

/** `lagWindow` is for tests: it lets a handful of events stand in for a window of fifty thousand. */
export async function collectMetrics(cell: Cell, opts: { lagWindow?: number } = {}): Promise<Sample[]> {
  const lagWindow = opts.lagWindow ?? LAG_WINDOW;
  const out: Sample[] = [];
  const gauge = (name: string, help: string, value: number, labels?: Record<string, string>) => out.push({ name, help, type: "gauge", value, ...(labels ? { labels } : {}) });

  const r = cell.relay.health();
  gauge("kuber_relay_ok", "1 when the outbox relay is reaching the modules, 0 when it is failing.", r.ok ? 1 : 0);
  gauge("kuber_relay_consecutive_failures", "Consecutive failed relay passes.", r.consecutiveFailures);

  const [o] = await cell.store.systemTx((t) => t<{ pending: number; oldest_s: number | null }[]>`
    SELECT count(*)::int AS pending, extract(epoch FROM now() - min(e.recorded_at))::float8 AS oldest_s
    FROM es.outbox o JOIN es.events e USING (global_position) WHERE o.published_at IS NULL`);
  gauge("kuber_outbox_pending_events", "Events recorded but not yet published to the bus.", o?.pending ?? 0);
  gauge("kuber_outbox_oldest_pending_age_seconds", "Age of the oldest unpublished event; 0 when none is waiting.", Math.max(0, o?.oldest_s ?? 0));

  const dead = await cell.store.systemTx((t) => t<{ consumer: string; n: number }[]>`
    SELECT consumer, count(*)::int AS n FROM es.dead_letters WHERE status = 'open' GROUP BY 1`);
  const open = new Map(dead.map((d) => [d.consumer, d.n]));
  for (const consumer of Object.keys(CONSUMER_INPUTS)) gauge("kuber_dead_letters_open", "Events a consumer gave up on, waiting for a person to retry or discard.", open.get(consumer) ?? 0, { consumer });

  let marks = watermarks.get(cell);
  if (!marks || Date.now() - marks.reset > FULL_RESCAN_MS) watermarks.set(cell, marks = { reset: Date.now(), byConsumer: new Map() });
  const [head] = await cell.store.systemTx((t) => t<{ head: string; settled: string }[]>`
    SELECT coalesce(max(global_position), 0)::text AS head,
           coalesce(max(global_position) FILTER (WHERE recorded_at < now() - make_interval(secs => ${IN_FLIGHT_MARGIN_S})), 0)::text AS settled
    FROM es.events`);
  const windowStart = BigInt(head?.head ?? "0") - BigInt(lagWindow);
  for (const [consumer, types] of Object.entries(CONSUMER_INPUTS)) {
    const [l] = await cell.store.systemTx((t) => t<{ n: number }[]>`
      SELECT count(*)::int AS n
      FROM es.events e
      WHERE e.global_position > ${windowStart.toString()}
        AND e.type IN ${t(types)}
        AND NOT EXISTS (SELECT 1 FROM es.inbox i WHERE i.consumer = ${consumer} AND i.event_id = e.event_id)
        AND NOT EXISTS (SELECT 1 FROM keys.shredded s WHERE s.tenant_id = e.tenant_id)`);
    // The oldest gap, searched from the watermark rather than the window, so it cannot age out of view.
    const mark = marks.byConsumer.get(consumer) ?? 0n;
    const [g] = await cell.store.systemTx((t) => t<{ pos: string; age: number }[]>`
      SELECT e.global_position::text AS pos, extract(epoch FROM now() - e.recorded_at)::float8 AS age
      FROM es.events e
      WHERE e.global_position > ${mark.toString()}
        AND e.type IN ${t(types)}
        AND NOT EXISTS (SELECT 1 FROM es.inbox i WHERE i.consumer = ${consumer} AND i.event_id = e.event_id)
        AND NOT EXISTS (SELECT 1 FROM keys.shredded s WHERE s.tenant_id = e.tenant_id)
      ORDER BY e.global_position LIMIT 1`);
    const settled = BigInt(head?.settled ?? "0");
    marks.byConsumer.set(consumer, g ? BigInt(g.pos) - 1n : (settled > mark ? settled : mark));
    // A gap older than the window is not in the count; it still counts as one so the backlog never reads as empty.
    const n = (l?.n ?? 0) + (g && BigInt(g.pos) <= windowStart ? 1 : 0);
    gauge("kuber_consumer_unprocessed_events", `Events this consumer has not processed: those among the last ${lagWindow} events, plus 1 when an older one is still waiting.`, n, { consumer });
    gauge("kuber_consumer_oldest_unprocessed_age_seconds", "Age of the oldest event this consumer has not processed, however far back; 0 when it is caught up.", Math.max(0, g?.age ?? 0), { consumer });
  }
  {
    // Emitted with zeros when anchoring is off, so the alert rule always has its series.
    const a = cell.anchorer ? await cell.anchorer.status() : { pendingBatches: 0, oldestPendingSeconds: 0, maxAttempts: 0, anchoredBatches: 0 };
    gauge("kuber_anchor_enabled", "1 when chain heads are anchored on a distributed ledger (INT-ANCHOR-01), 0 when anchoring is off.", cell.anchorer ? 1 : 0);
    gauge("kuber_anchor_pending_batches", "Anchor batches written but not yet committed on the distributed ledger.", a.pendingBatches);
    gauge("kuber_anchor_oldest_pending_age_seconds", "Age of the oldest anchor batch not yet on the ledger; 0 when none is waiting.", a.oldestPendingSeconds);
    gauge("kuber_anchor_pending_attempts", "Most failed attempts of any batch still waiting for the ledger.", a.maxAttempts);
    gauge("kuber_anchor_batches_total", "Anchor batches committed on the distributed ledger.", a.anchoredBatches);
  }
  {
    // Checks run by operator tools (es.check_status). Emitted for every monitored check, with zeros before its
    // first run, so "never succeeded" is a series the alert rules can see rather than a missing one.
    const rows = await cell.store.systemTx((t) => t<{ check_name: string; ok_s: number | null; failed_s: number | null }[]>`
      SELECT check_name, extract(epoch FROM last_ok_at)::float8 AS ok_s, extract(epoch FROM last_failed_at)::float8 AS failed_s FROM es.check_status`);
    const by = new Map(rows.map((r) => [r.check_name, r]));
    for (const check of MONITORED_CHECKS) {
      const r = by.get(check), okS = r?.ok_s ?? 0, failedS = r?.failed_s ?? 0;
      gauge("kuber_check_last_success_timestamp_seconds", "Unix time the check last passed (integrity: chain and digest verification; signatures: stored command signatures; backup: the encrypted backup verified; gasti: trust receipts against the ledger and DIDs); 0 if it never has.", okS, { check });
      gauge("kuber_check_last_failure_timestamp_seconds", "Unix time the check last failed; 0 if it never has.", failedS, { check });
      gauge("kuber_check_failing", "1 when the check's most recent run failed, 0 when it passed or has not run.", failedS > okS ? 1 : 0, { check });
    }
  }
  return out;
}

const esc = (v: string) => v.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
/** Prometheus text exposition: one HELP and TYPE per metric name, then its samples. */
export function renderPrometheus(samples: Sample[]): string {
  const lines: string[] = [], seen = new Set<string>();
  for (const s of samples) {
    if (!seen.has(s.name)) { seen.add(s.name); lines.push(`# HELP ${s.name} ${s.help.replace(/\n/g, " ")}`, `# TYPE ${s.name} ${s.type}`); }
    const labels = s.labels && Object.keys(s.labels).length ? `{${Object.entries(s.labels).map(([k, v]) => `${k}="${esc(v)}"`).join(",")}}` : "";
    lines.push(`${s.name}${labels} ${Number.isFinite(s.value) ? s.value : 0}`);
  }
  return lines.join("\n") + "\n";
}

/** True when the Authorization header carries the configured token (constant-time comparison). */
export function metricsAuthorized(header: string | undefined, token: string | undefined): boolean {
  if (!token || token.length < 16) return false;
  const m = /^Bearer (.+)$/.exec(header ?? "");
  if (!m) return false;
  const a = Buffer.from(m[1]!), b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}
