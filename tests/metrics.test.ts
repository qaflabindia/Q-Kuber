/**
 * Operational metrics (design 16.9): the Prometheus text, the bearer token that guards it, what a real cell reports
 * (including a consumer that is behind), and that every metric the alert rules name is one the core produces.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import postgres from "postgres";
import { MemoryBus } from "@kuber/bus";
import type { Cell } from "@kuber/core";
import { CONSUMER_INPUTS, MONITORED_CHECKS, OpsAdmin, buildServer, collectMetrics, metricsAuthorized, recordCheck, renderPrometheus, type Sample } from "@kuber/core";
import { ROOT, enrol, startCell } from "./helpers.ts";

describe("metrics: the text format", () => {
  it("writes one HELP and TYPE per metric, labelled samples, and escapes label values", () => {
    const text = renderPrometheus([
      { name: "kuber_a", help: "first", type: "gauge", value: 3 },
      { name: "kuber_b", help: "second\nline", type: "gauge", labels: { consumer: "reporting" }, value: 1.5 },
      { name: "kuber_b", help: "second\nline", type: "gauge", labels: { consumer: 'we"ird\\' }, value: 2 },
    ]);
    expect(text).toBe([
      "# HELP kuber_a first", "# TYPE kuber_a gauge", "kuber_a 3",
      "# HELP kuber_b second line", "# TYPE kuber_b gauge", 'kuber_b{consumer="reporting"} 1.5', 'kuber_b{consumer="we\\"ird\\\\"} 2', "",
    ].join("\n"));
  });
  it("never writes NaN or Infinity, which a scraper would reject", () => {
    const text = renderPrometheus([{ name: "kuber_x", help: "h", type: "gauge", value: NaN }, { name: "kuber_y", help: "h", type: "gauge", value: Infinity }]);
    expect(text).toMatch(/kuber_x 0\n/); expect(text).toMatch(/kuber_y 0\n/);
  });
});

describe("metrics: the bearer token", () => {
  const token = "0123456789abcdef-token";
  it("accepts exactly the configured token", () => {
    expect(metricsAuthorized(`Bearer ${token}`, token)).toBe(true);
    expect(metricsAuthorized(`Bearer ${token}x`, token)).toBe(false);
    expect(metricsAuthorized(`Bearer ${token.slice(0, -1)}`, token)).toBe(false);
    expect(metricsAuthorized(token, token)).toBe(false);                      // no scheme
    expect(metricsAuthorized("Basic abc", token)).toBe(false);
    expect(metricsAuthorized(undefined, token)).toBe(false);
  });
  it("refuses everything when no token is configured or it is too short to be a secret", () => {
    expect(metricsAuthorized("Bearer anything-at-all-here", undefined)).toBe(false);
    expect(metricsAuthorized("Bearer short", "short")).toBe(false);
    expect(metricsAuthorized("Bearer ", "")).toBe(false);
  });
});

describe("metrics: a real cell", () => {
  const T = "metrics-tenant", B = "main", OWNER = "owner:metrics", TOKEN = "scrape-token-0123456789";
  const clock = { value: "2026-10-25" };
  let cell: Cell, stop: () => Promise<void>, ownerUrl: string;
  const find = (s: Sample[], name: string, consumer?: string) => s.find((x) => x.name === name && (consumer === undefined || x.labels?.consumer === consumer))!;
  beforeAll(async () => {
    const r = await startCell(clock);
    ({ cell, stop } = r); ownerUrl = r.db.ownerUrl;
    await enrol(cell, T, [OWNER]);
    await cell.gl.openBook(T, B, T, "freelancer", OWNER);
    for (let i = 0; i < 3; i++) await cell.gl.execute(T, B, { kind: "PostJournal", journalId: `m-${i}`, txnDate: "2026-10-01", narration: `n${i}`,
      lines: [{ accountId: "LIVING", amount: "100", dimensions: {} }, { accountId: "CASH", amount: "-100", dimensions: {} }] }, { principal: OWNER });
    await cell.settle();
  });
  afterAll(async () => { await stop(); });

  it("a cell that has caught up reports no backlog, no dead letters and a healthy relay", async () => {
    const s = await collectMetrics(cell);
    expect(find(s, "kuber_relay_ok").value).toBe(1);
    expect(find(s, "kuber_outbox_pending_events").value).toBe(0);
    expect(find(s, "kuber_outbox_oldest_pending_age_seconds").value).toBe(0);
    for (const c of Object.keys(CONSUMER_INPUTS)) {
      expect(find(s, "kuber_consumer_unprocessed_events", c).value, c).toBe(0);
      expect(find(s, "kuber_consumer_oldest_unprocessed_age_seconds", c).value, c).toBe(0);
      expect(find(s, "kuber_dead_letters_open", c).value, c).toBe(0);
    }
  });

  it("a consumer that is behind shows how many events and how old the oldest is, and only for that consumer", async () => {
    const owner = postgres(ownerUrl, { max: 1, onnotice: () => undefined });
    try {
      const gone = await owner`DELETE FROM es.inbox WHERE consumer = 'reporting' AND event_id IN (
        SELECT e.event_id FROM es.events e WHERE e.tenant_id = ${T} AND e.type = 'JournalPosted' ORDER BY e.global_position DESC LIMIT 2) RETURNING 1`;
      expect(gone).toHaveLength(2);
      await new Promise((r) => setTimeout(r, 1100));                          // let the oldest age past a second
      const s = await collectMetrics(cell);
      expect(find(s, "kuber_consumer_unprocessed_events", "reporting").value).toBe(2);
      expect(find(s, "kuber_consumer_oldest_unprocessed_age_seconds", "reporting").value).toBeGreaterThan(1);
      expect(find(s, "kuber_consumer_unprocessed_events", "evidence").value).toBe(0);      // the others are unaffected
    } finally { await owner.end(); }
  });

  it("an open dead letter is counted against its consumer", async () => {
    const [env] = await cell.store.readEvents({ tenantId: T, types: ["JournalPosted"], limit: 1 });
    await cell.deadLetters.record("bank", env!, 3, new Error("boom"));
    const s = await collectMetrics(cell);
    expect(find(s, "kuber_dead_letters_open", "bank").value).toBe(1);
    expect(find(s, "kuber_dead_letters_open", "reporting").value).toBe(0);
  });

  it("the route is served only with the token, carries no tenant names, and does not exist without a configured token", async () => {
    const app = buildServer(cell, { metricsToken: TOKEN });
    try {
      const get = (headers?: Record<string, string>) => app.inject({ method: "GET", url: "/metrics", ...(headers ? { headers } : {}) });
      expect((await get()).statusCode).toBe(401);
      expect((await get({ authorization: "Bearer wrong-token-0123456789" })).statusCode).toBe(401);
      const ok = await get({ authorization: `Bearer ${TOKEN}` });
      expect(ok.statusCode).toBe(200);
      expect(ok.headers["content-type"]).toMatch(/^text\/plain; version=0\.0\.4/);
      expect(ok.body).toMatch(/^kuber_relay_ok 1$/m);
      expect(ok.body).toMatch(/^kuber_consumer_unprocessed_events\{consumer="reporting"\} 2$/m);
      for (const secret of [T, OWNER, B]) expect(ok.body, `the text must not name ${secret}`).not.toContain(secret);
    } finally { await app.close(); }
    const bare = buildServer(cell, {});
    try { expect((await bare.inject({ method: "GET", url: "/metrics" })).statusCode).toBe(404); } finally { await bare.close(); }
  });
});

describe("metrics: an old gap stays visible however many events follow it", () => {
  // Regression: the age used to be measured only over the last LAG_WINDOW events, so an event left unprocessed while
  // more than that many newer ones arrived read as "caught up" and the stale-report alert cleared while it was wrong.
  const T = "metrics-old-gap", B = "main", OWNER = "owner:metrics-gap", WINDOW = 3;
  const find = (s: Sample[], name: string, consumer: string) => s.find((x) => x.name === name && x.labels?.consumer === consumer)!.value;
  it("reports the stuck event's age and counts it after the window has moved past it, and clears once it is processed", async () => {
    const { cell, stop, db } = await startCell({ value: "2026-10-25" });
    const owner = postgres(db.ownerUrl, { max: 1, onnotice: () => undefined });
    const post = (i: number) => cell.gl.execute(T, B, { kind: "PostJournal", journalId: `g-${i}`, txnDate: "2026-10-01", narration: `g${i}`,
      lines: [{ accountId: "LIVING", amount: "1", dimensions: {} }, { accountId: "CASH", amount: "-1", dimensions: {} }] }, { principal: OWNER });
    try {
      await enrol(cell, T, [OWNER]);
      await cell.gl.openBook(T, B, T, "freelancer", OWNER);
      await post(0); await cell.settle();
      const [stuck] = await owner<{ event_id: string; global_position: string }[]>`
        DELETE FROM es.inbox WHERE consumer = 'reporting' AND event_id = (
          SELECT event_id FROM es.events WHERE tenant_id = ${T} AND type = 'JournalPosted' ORDER BY global_position LIMIT 1)
        RETURNING event_id, (SELECT global_position FROM es.events e WHERE e.event_id = es.inbox.event_id)::text AS global_position`;
      expect(stuck).toBeDefined();
      expect(find(await collectMetrics(cell, { lagWindow: WINDOW }), "kuber_consumer_unprocessed_events", "reporting")).toBe(1);
      for (let i = 1; i <= 4; i++) await post(i);
      await cell.settle();
      const [{ head } = { head: "0" }] = await owner<{ head: string }[]>`SELECT max(global_position)::text AS head FROM es.events`;
      expect(BigInt(head) - BigInt(WINDOW), "the stuck event must now lie outside the window").toBeGreaterThan(BigInt(stuck!.global_position));
      await new Promise((r) => setTimeout(r, 1100));
      const s = await collectMetrics(cell, { lagWindow: WINDOW });
      expect(find(s, "kuber_consumer_oldest_unprocessed_age_seconds", "reporting")).toBeGreaterThan(1);
      expect(find(s, "kuber_consumer_unprocessed_events", "reporting")).toBe(1);
      expect(find(s, "kuber_consumer_oldest_unprocessed_age_seconds", "evidence")).toBe(0);
      const again = await collectMetrics(cell, { lagWindow: WINDOW });              // the watermark holds it on the next scrape too
      expect(find(again, "kuber_consumer_oldest_unprocessed_age_seconds", "reporting")).toBeGreaterThan(1);
      await owner`INSERT INTO es.inbox (consumer, event_id) VALUES ('reporting', ${stuck!.event_id})`;
      const done = await collectMetrics(cell, { lagWindow: WINDOW });
      expect(find(done, "kuber_consumer_oldest_unprocessed_age_seconds", "reporting")).toBe(0);
      expect(find(done, "kuber_consumer_unprocessed_events", "reporting")).toBe(0);
    } finally { await owner.end(); await stop(); }
  });
});

describe("metrics: checks that run outside the core", () => {
  const T = "metrics-checks", OWNER = "owner:metrics-checks";
  const val = (s: Sample[], name: string, check: string) => s.find((x) => x.name === name && x.labels?.check === check)!.value;
  it("report never-run as zeros, then each pass and failure, and the verify commands record their own outcome", async () => {
    const { cell, stop, db } = await startCell({ value: "2026-10-25" });
    const owner = postgres(db.ownerUrl, { max: 1, onnotice: () => undefined });
    try {
      let s = await collectMetrics(cell);
      for (const c of MONITORED_CHECKS) {
        expect(val(s, "kuber_check_last_success_timestamp_seconds", c), c).toBe(0);
        expect(val(s, "kuber_check_failing", c), c).toBe(0);
      }
      const before = Date.now() / 1000 - 5;
      await recordCheck(owner, "backup", true, "kuber-x.kbk, 120 tables");
      s = await collectMetrics(cell);
      expect(val(s, "kuber_check_last_success_timestamp_seconds", "backup")).toBeGreaterThan(before);
      expect(val(s, "kuber_check_failing", "backup")).toBe(0);
      await new Promise((r) => setTimeout(r, 20));
      await recordCheck(owner, "backup", false, "backup.sh exited 1");
      s = await collectMetrics(cell);
      expect(val(s, "kuber_check_failing", "backup")).toBe(1);                         // the success before it is kept
      expect(val(s, "kuber_check_last_success_timestamp_seconds", "backup")).toBeGreaterThan(before);
      await new Promise((r) => setTimeout(r, 20));
      await recordCheck(owner, "backup", true);
      expect(val(await collectMetrics(cell), "kuber_check_failing", "backup")).toBe(0);
      await expect(recordCheck(owner, "nightly" as never, true)).rejects.toThrow(/unknown check/);

      await enrol(cell, T, [OWNER]);
      await cell.gl.openBook(T, "main", T, "freelancer", OWNER);
      const ops = new OpsAdmin(owner, cell);
      expect((await ops.verify({ full: true })).problems).toEqual([]);
      expect((await ops.verifySignatures()).ok).toBe(true);
      s = await collectMetrics(cell);
      for (const c of ["integrity", "signatures"]) {
        expect(val(s, "kuber_check_last_success_timestamp_seconds", c), c).toBeGreaterThan(before);
        expect(val(s, "kuber_check_failing", c), c).toBe(0);
      }
      // The core's own connections can read the outcomes but cannot write one.
      await expect(cell.store.systemTx((t) => t`UPDATE es.check_status SET last_failed_at = NULL`)).rejects.toThrow(/permission denied/);
      // Except the GASTI watchdog's own outcome, through its function, which writes that one check only.
      await cell.store.systemTx((t) => t`SELECT es.record_gasti_check(false, 'ledger unreachable')`);
      expect(val(await collectMetrics(cell), "kuber_check_failing", "gasti")).toBe(1);
    } finally { await owner.end(); await stop(); }
  });
});

describe("metrics: the monitored consumers are the ones the cell runs", () => {
  it("lists every bus subscriber with exactly the event types it subscribes to, so a gap in one is never invisible", async () => {
    const subs = new Map<string, Set<string>>();
    const original = MemoryBus.prototype.subscribe;
    MemoryBus.prototype.subscribe = function (this: MemoryBus, sub: Parameters<MemoryBus["subscribe"]>[0]) {
      subs.set(sub.name, new Set(sub.filter.map((f) => f.split(".").at(-2)!)));
      return original.call(this, sub);
    };
    const { stop } = await startCell({ value: "2026-10-25" });
    try {
      expect([...subs.keys()].sort()).toEqual(Object.keys(CONSUMER_INPUTS).sort());
      for (const [name, types] of subs) expect([...types].sort(), name).toEqual([...CONSUMER_INPUTS[name]!].sort());
    } finally { MemoryBus.prototype.subscribe = original; await stop(); }
  });
});

describe("metrics: the alert rules", () => {
  const rules = readFileSync(join(ROOT, "deploy", "alerts.rules.yml"), "utf8");
  const referenced = [...new Set([...rules.matchAll(/\bkuber_[a-z_]+/g)].map((m) => m[0]))];
  it("name only metrics the core produces", async () => {
    const clock = { value: "2026-10-25" };
    const { cell, stop } = await startCell(clock);
    try {
      const produced = new Set((await collectMetrics(cell)).map((s) => s.name));
      expect(referenced.length).toBeGreaterThanOrEqual(5);
      expect(referenced.filter((m) => !produced.has(m))).toEqual([]);
    } finally { await stop(); }
  });
  it("page for the conditions the design says wake someone, with the design's thresholds", () => {
    expect(rules).toMatch(/KuberOutboxStalled[\s\S]*?kuber_outbox_oldest_pending_age_seconds > 60[\s\S]*?severity: page/);
    expect(rules).toMatch(/KuberReadModelStale[\s\S]*?kuber_consumer_oldest_unprocessed_age_seconds > 2\n\s+for: 5m[\s\S]*?severity: page/);
    expect(rules).toMatch(/KuberDeadLetters[\s\S]*?severity: ticket/);                       // a dead letter raises a ticket, it does not page
  });
  it("alert on a failed or missing integrity check or backup", () => {
    expect(rules).toMatch(/KuberIntegrityCheckFailed[\s\S]*?kuber_check_failing\{check=~"integrity\|signatures\|gasti"\} == 1[\s\S]*?severity: page/);
    expect(rules).toMatch(/KuberGastiWatchdogStopped[\s\S]*?check="gasti"\} > 1800[\s\S]*?severity: page/);
    expect(rules).toMatch(/KuberBackupFailed[\s\S]*?kuber_check_failing\{check="backup"\} == 1[\s\S]*?severity: page/);
    expect(rules).toMatch(/KuberBackupMissing[\s\S]*?kuber_check_last_success_timestamp_seconds\{check="backup"\} > 26 \* 3600[\s\S]*?severity: page/);
    expect(rules).toMatch(/KuberIntegrityCheckNotRun[\s\S]*?severity: ticket/);
  });
  it("say what they do not cover", () => {
    expect(rules).toMatch(/Not covered here/);
    for (const gap of ["control account", "PostingRejected"]) expect(rules).toContain(gap);
  });
});
