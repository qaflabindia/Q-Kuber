/**
 * Scale check (F09-F11): write/read throughput and cold-load cost for one mature book, plus
 * tenant fairness on the in-memory bus. Needs PostgreSQL (TEST_DATABASE_ADMIN_URL, as for tests).
 *
 *   npx tsx scripts/scale-bench.ts [journals=5000] [--explain] [--out <dir>]
 *
 * --explain   also EXPLAIN (ANALYZE, BUFFERS) the main read queries at this size and flag any sequential scan
 *             of a large table (F11 exit evidence)
 * --out <dir> write the result to <dir>/scale-<commit>-<journals>.json (F10/F11 exit evidence)
 *
 * Indicative only: one process, database on the same machine, no network between them.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import os from "node:os";
import { performance } from "node:perf_hooks";
import { GeneralLedger, bookStream } from "@kuber/gl";
import { enrol, startCell } from "../tests/helpers.ts";

const argv = process.argv.slice(2);
const N = Number(argv.find((a) => /^\d+$/.test(a)) ?? 5000);
const EXPLAIN = argv.includes("--explain"), OUT = argv.includes("--out") ? argv[argv.indexOf("--out") + 1] : undefined;
const T = "bench", B = "main", OWNER = "owner:bench";
const pct = (xs: number[], p: number) => { const s = [...xs].sort((a, b) => a - b); return +(s[Math.min(s.length - 1, Math.floor(p * s.length))] ?? 0).toFixed(2); };
const ms = async (f: () => Promise<unknown>) => { const t = performance.now(); await f(); return performance.now() - t; };

const clock = { value: "2026-10-25" };
const { cell, stop } = await startCell(clock);
try {
  await enrol(cell, T, [OWNER]);                                         // ops plans run under identity
  await cell.gl.openBook(T, B, T, "freelancer", OWNER);
  const day = (i: number) => { const d = new Date(Date.UTC(2025, 3, 1) + (i % 540) * 86_400_000); return d.toISOString().slice(0, 10); };
  const post = (i: number) => cell.gl.execute(T, B, { kind: "PostJournal", journalId: `j-${i}`, txnDate: day(i), narration: `Synthetic journal ${i} with a narration`,
    lines: [{ accountId: i % 3 ? "LIVING" : "BIZEXP", amount: String(100 + (i % 977)), dimensions: {} }, { accountId: i % 2 ? "BANK" : "CASH", amount: String(-(100 + (i % 977))), dimensions: {} }] },
    { principal: OWNER });

  // 1. sequential writes to one book (warm cache): throughput and latency as the book grows
  const lat: number[] = [];
  const t0 = performance.now();
  for (let i = 0; i < N; i++) lat.push(await ms(() => post(i)));
  const seqSecs = (performance.now() - t0) / 1000;
  const tail = lat.slice(-Math.min(500, lat.length));
  // Capture the projection boundary before draining the in-memory bus. This is the observable
  // lag a reader would see immediately after the write phase, rather than only the settled state.
  const projectionStatus = async (bookId: string) => {
    const [checkpoint] = await cell.store.tenantTx(T, (tx) => tx<{ seq: number | null; journals: number | null }[]>`
      SELECT seq, journals FROM reporting.checkpoints WHERE tenant_id = ${T} AND book_id = ${bookId}`);
    const [ledger] = await cell.store.tenantTx(T, (tx) => tx<{ n: number }[]>`
      SELECT count(*)::int AS n FROM es.events
      WHERE tenant_id = ${T} AND stream_id = ${`${T}/book/${bookId}`} AND type = 'JournalPosted'`);
    const projectedSeq = checkpoint?.seq ?? 0, ledgerSeq = ledger?.n ?? 0;
    return { book: bookId, projectedSeq, ledgerSeq, lag: ledgerSeq - projectedSeq };
  };
  const statusAfterWrites = await projectionStatus(B);

  // 2. cold load of the whole book by a fresh GL instance (a new replica), then a warm write on it
  const gl2 = new GeneralLedger(cell.store);
  const cold = await ms(() => gl2.state(T, B));
  const coldAgain = await ms(() => new GeneralLedger(cell.store).state(T, B));
  const coldNoSnapshot = await ms(() => new GeneralLedger(cell.store, { snapshotEvery: 0 }).state(T, B));   // full replay
  const heap = process.memoryUsage().heapUsed / 1e6;

  // 3. project everything, then interactive reads
  const tp = performance.now();
  for (;;) { try { await cell.settle(); break; } catch (e) { if (!/idle/.test(String(e))) throw e; } }   // idle() gives up after ~10 s
  const projectSecs = (performance.now() - tp) / 1000;
  const statusAfterSettle = await projectionStatus(B);
  const reads = async (label: string, f: () => Promise<unknown>, n = 100) => {
    await f();
    const xs: number[] = [];
    for (let i = 0; i < n; i++) xs.push(await ms(f));
    return { [label]: { p50: pct(xs, 0.5), p95: pct(xs, 0.95), p99: pct(xs, 0.99) } };
  };
  const readStats = {
    ...(await reads("ops.balance", () => cell.ops.plan(T, B, OWNER, "balance", {}), 30)),
    // the balance check verifies from the last checkpoint; a full verification re-reads the whole book
    ...(await reads("gl.verify (incremental)", () => cell.gl.verify(T, B), 30)),
    ...(await reads("gl.verify --full", () => cell.gl.verify(T, B, { full: true }), 5)),
    ...(await reads("ops.dashboard", () => cell.ops.plan(T, B, OWNER, "dashboard", {}))),
    ...(await reads("ops.reconcile", () => cell.ops.plan(T, B, OWNER, "reconcile", { account: "BANK", statementBalance: "0", asOf: "2026-09-30" }))),
    ...(await reads("reporting.trialBalance", () => cell.reporting.trialBalance(T, B))),
    ...(await reads("reporting.recentJournals(20)", () => cell.reporting.recentJournals(T, B, 20))),
    ...(await reads("agent.queue", () => cell.agent.queue(T))),
  };

  // 3b. query plans at this size (F11). The statements mirror modules/reporting/src/index.ts (recentJournals, drillPage,
  //     balancesIn) and packages/eventstore/src/store.ts (readStream); keep them in step when those change.
  type PlanNode = { "Node Type": string; "Relation Name"?: string; "Index Name"?: string; Plans?: PlanNode[] };
  const walk = (n: PlanNode, f: (n: PlanNode) => void) => { f(n); for (const c of n.Plans ?? []) walk(c, f); };
  const plans: Record<string, unknown> = {};
  if (EXPLAIN) {
    const explain = async (name: string, q: (tx: any) => Promise<any>, minRows = 1) => {
      const rows = await cell.store.tenantTx(T, q);
      const doc = (rows[0] as Record<string, unknown>)["QUERY PLAN"] as { Plan: PlanNode & { "Actual Rows": number }; "Planning Time": number; "Execution Time": number }[];
      const root = doc[0]!;
      const seq: string[] = [], idx: string[] = [];
      walk(root.Plan, (n) => { if (n["Node Type"] === "Seq Scan" && n["Relation Name"]) seq.push(n["Relation Name"]); if (n["Index Name"]) idx.push(n["Index Name"]); });
      // A plan that returned nothing explains the wrong query (a misspelt stream, a filter that matches no row).
      if (root.Plan["Actual Rows"] < minRows) throw new Error(`EXPLAIN of "${name}" returned ${root.Plan["Actual Rows"]} rows: the statement does not match the data`);
      plans[name] = { planningMs: +root["Planning Time"].toFixed(2), executionMs: +root["Execution Time"].toFixed(2), rows: root.Plan["Actual Rows"], seqScans: seq, indexes: [...new Set(idx)] };
    };
    const hi = 1_000_000_000;
    await explain("recentJournals(20)", (tx) => tx`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
      WITH heads AS MATERIALIZED (SELECT journal_id FROM reporting.lines WHERE tenant_id = ${T} AND book_id = ${B} AND line_no = 1 ORDER BY seq DESC LIMIT 20)
      SELECT l.journal_id, max(l.seq) AS seq, json_agg(json_build_object('accountId', l.account_id, 'amount', l.amount::text) ORDER BY l.line_no) AS lines
      FROM reporting.lines l JOIN heads h ON h.journal_id = l.journal_id WHERE l.tenant_id = ${T} AND l.book_id = ${B} GROUP BY l.journal_id ORDER BY max(l.seq) DESC`);
    await explain("recentJournals(20) older page", (tx) => tx`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
      WITH heads AS MATERIALIZED (SELECT journal_id FROM reporting.lines WHERE tenant_id = ${T} AND book_id = ${B} AND line_no = 1 AND seq < ${Math.floor(N / 2)} ORDER BY seq DESC LIMIT 20)
      SELECT l.journal_id, max(l.seq) AS seq FROM reporting.lines l JOIN heads h ON h.journal_id = l.journal_id WHERE l.tenant_id = ${T} AND l.book_id = ${B} GROUP BY l.journal_id`);
    await explain("drillPage first page (1000)", (tx) => tx`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
      SELECT journal_id, seq, txn_date::text, amount::text, party_id, narration, provisional, reverses, principal, line_no
      FROM reporting.lines WHERE tenant_id = ${T} AND book_id = ${B} AND account_id = ${"LIVING"}
        AND (${null}::date IS NULL OR txn_date >= ${null}::date) AND (${null}::date IS NULL OR txn_date <= ${null}::date)
      ORDER BY txn_date, seq, line_no LIMIT 1001`);
    await explain("drillPage first page, index forced (enable_seqscan off, for comparison)", async (tx) => { await tx`SET LOCAL enable_seqscan = off`; return tx`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
      SELECT journal_id, seq, txn_date::text, amount::text, party_id, narration, provisional, reverses, principal, line_no
      FROM reporting.lines WHERE tenant_id = ${T} AND book_id = ${B} AND account_id = ${"LIVING"}
        AND (${null}::date IS NULL OR txn_date >= ${null}::date) AND (${null}::date IS NULL OR txn_date <= ${null}::date)
      ORDER BY txn_date, seq, line_no LIMIT 1001`; });
    await explain("drillPage deep page (after the middle)", (tx) => tx`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
      SELECT journal_id, seq, txn_date::text, amount::text, party_id, narration, provisional, reverses, principal, line_no
      FROM reporting.lines WHERE tenant_id = ${T} AND book_id = ${B} AND account_id = ${"LIVING"}
        AND (${null}::date IS NULL OR txn_date >= ${null}::date) AND (${null}::date IS NULL OR txn_date <= ${null}::date)
        AND (txn_date, seq, line_no) > (${"2026-01-01"}::text::date, ${Math.floor(N / 2)}::int, ${1}::int)
      ORDER BY txn_date, seq, line_no LIMIT 1001`);
    await explain("balances (trial balance)", (tx) => tx`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
      SELECT a.account_id, a.name, a.nature, COALESCE(SUM(l.net), 0)::text AS bal, COALESCE(SUM(l.dr), 0)::text AS dr, COALESCE(SUM(l.cr), 0)::text AS cr
      FROM reporting.accounts a LEFT JOIN (SELECT account_id, txn_date, net, dr, cr FROM reporting.daily WHERE tenant_id = ${T} AND book_id = ${B}) l ON l.account_id = a.account_id
      WHERE a.tenant_id = ${T} AND a.book_id = ${B} GROUP BY a.account_id, a.name, a.nature ORDER BY a.nature, a.account_id`);
    await explain("balances as of a past sequence", (tx) => tx`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
      SELECT a.account_id, COALESCE(SUM(l.net), 0)::text AS bal
      FROM reporting.accounts a LEFT JOIN (SELECT account_id, amount AS net FROM reporting.lines WHERE tenant_id = ${T} AND book_id = ${B} AND seq <= ${Math.floor(N / 2)}) l ON l.account_id = a.account_id
      WHERE a.tenant_id = ${T} AND a.book_id = ${B} GROUP BY a.account_id`);
    await explain("stream tail (events after a version)", (tx) => tx`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
      SELECT event_id, global_position::text, stream_id, stream_version, type, data, meta FROM es.events
      WHERE stream_id = ${bookStream(T, B)} AND stream_version > ${Math.max(0, N - 200)} ORDER BY stream_version`);
    void hi;
  }

  // 4. concurrent writers across 8 books (different-book concurrency)
  for (let b = 0; b < 8; b++) await cell.gl.openBook(T, `b${b}`, T, "individual", OWNER);
  const M = 400;
  const tc = performance.now();
  await Promise.all(Array.from({ length: 8 }, async (_, b) => {
    for (let i = 0; i < M / 8; i++) await cell.gl.execute(T, `b${b}`, { kind: "PostJournal", journalId: `c-${b}-${i}`, txnDate: "2026-10-01", narration: "concurrent",
      lines: [{ accountId: "LIVING", amount: "100", dimensions: {} }, { accountId: "CASH", amount: "-100", dimensions: {} }] }, { principal: OWNER });
  }));
  const concurrentPerSec = M / ((performance.now() - tc) / 1000);

  const [size] = await cell.store.systemTx(async (tx) => tx<{ bytes: string }[]>`
    SELECT pg_database_size(current_database())::text AS bytes
  `);
  const resource = process.resourceUsage();

  const git = (...a: string[]) => { try { return execFileSync("git", a, { encoding: "utf8" }).trim(); } catch { return "unknown"; } };
  const result = {
    commit: git("rev-parse", "--short", "HEAD"), dirty: git("status", "--porcelain", "--untracked-files=no") !== "", ranAt: new Date().toISOString(),
    machine: { cpus: os.cpus().length, model: os.cpus()[0]?.model, memGB: +(os.totalmem() / 1e9).toFixed(0), platform: `${os.platform()} ${os.arch()}` },
    node: process.version, journals: N,
    sequentialWrites: { perSec: +(N / seqSecs).toFixed(1), p50ms: pct(lat, 0.5), lastWritesP50ms: pct(tail, 0.5), lastWritesP95ms: pct(tail, 0.95), lastWritesP99ms: pct(tail, 0.99) },
    concurrentWrites8Books: { perSec: +concurrentPerSec.toFixed(1) },
    coldLoadMs: +cold.toFixed(1), coldLoadAgainMs: +coldAgain.toFixed(1), coldReplayWithoutSnapshotMs: +coldNoSnapshot.toFixed(1),
    resources: { heapMB: +heap.toFixed(0), rssMB: +(process.memoryUsage().rss / 1e6).toFixed(0), userCpuMs: +(resource.userCPUTime / 1000).toFixed(1), systemCpuMs: +(resource.systemCPUTime / 1000).toFixed(1) },
    database: { sizeBytes: Number(size?.bytes ?? 0), sizeMB: +(Number(size?.bytes ?? 0) / 1e6).toFixed(2) },
    projectionLag: { afterWrites: [statusAfterWrites], afterSettle: [statusAfterSettle] },
    projectAllSecs: +projectSecs.toFixed(1),
    readsMs: readStats,
    ...(EXPLAIN ? { plans, seqScansOfLargeTables: Object.entries(plans).filter(([, v]) => (v as { seqScans: string[] }).seqScans.some((r) => r === "lines" || r === "events")).map(([k]) => k) } : {}),
    note: "One process, PostgreSQL on the same host, in-memory bus, a single run: indicative, not a capacity figure (section 16.5 load tests are per cell).",
  };
  console.log(JSON.stringify(result, null, 2));
  if (OUT) {
    mkdirSync(OUT, { recursive: true });
    const file = join(OUT, `scale-${result.commit}-${N}.json`);
    writeFileSync(file, JSON.stringify(result, null, 2) + "\n");
    console.error(`wrote ${file}`);
  }
} finally {
  await stop();
}
