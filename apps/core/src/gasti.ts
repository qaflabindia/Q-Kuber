/**
 * GASTI in the core (the LENS agentic trust layer on Q-Kuber's Fabric ledger): every event becomes a signed agent
 * trust receipt on the ledger (packages/anchor/src/gasti-recorder.ts), and a watchdog checks the receipts against
 * the event store, the ledger and the agents' DIDs every few minutes.
 *
 * Runs on the system connection. The agent's identity seeds are sealed under each workspace's data key; event data
 * is opened with the same keys (a crypto-shredded workspace's receipts carry only what its envelopes say).
 */
import type { Sql } from "postgres";
import { AgentIdentities, GastiRecorder, verifyReceiptCredential, type GastiOptions, type TrustLedger } from "@kuber/anchor";
import { isSealed, openEventData } from "@kuber/eventstore";
import type { EventStore } from "@kuber/eventstore";

const seedContext = (subject: string) => `gasti|identity|${subject}`;

export function gastiRecorder(store: Pick<EventStore, "keys">, sql: Sql, ledger: TrustLedger, log: (l: Record<string, unknown>) => void,
  tuning: Pick<GastiOptions, "batchSize" | "lagMs" | "maxBackoffMs" | "now" | "errata"> = {}): GastiRecorder {
  const identities = new AgentIdentities(sql, {
    seal: async (tenant, subject, seed) => ({ $c: (await store.keys(tenant)).sealJson({ seed }, seedContext(subject)) }),
    open: async (tenant, subject, sealed) => (await store.keys(tenant)).openJson<{ seed: string }>((sealed as { $c: string }).$c, seedContext(subject)).seed,
  });
  return new GastiRecorder({
    sql, ledger, identities, log, ...tuning,
    open: async (ev) => {
      if (!isSealed(ev.data)) return ev.data as Record<string, unknown>;
      const keys = await store.keys(ev.tenant_id);
      return openEventData(keys, ev.event_id, ev.type, ev.stream_id, ev.data as never).data as Record<string, unknown>;
    },
  });
}

/** The watchdog: verify the latest receipts (and their signatures) and leave the outcome in es.check_status ("gasti"). */
export function startGastiWatchdog(recorder: GastiRecorder, sql: Sql, intervalMs: number, log: (l: Record<string, unknown>) => void) {
  const run = async () => {
    const v = await recorder.verify({ sample: 500, verifySignature: verifyReceiptCredential });
    const ok = v.problems.length === 0;
    const detail = (ok ? `${v.checked} receipt(s) and ${v.signaturesChecked} signature(s) match the ledger; ${v.pending} pending`
      : v.problems.slice(0, 5).join("; ")).slice(0, 500);
    await sql`SELECT es.record_gasti_check(${ok}, ${detail})`;
    if (!ok) log({ gasti: true, watchdog: "failed", problems: v.problems.slice(0, 20) });
  };
  const timer = setInterval(() => { void run().catch((e) => log({ gasti: true, watchdog: "error", error: (e as Error).message })); }, intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}
