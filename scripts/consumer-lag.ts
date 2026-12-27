/**
 * Consumer catch-up after a burst of writes (F09, F11): how long each consumer of JournalPosted takes per journal,
 * and when each finishes relative to the writer. The slowest consumer sets how far the read models fall behind.
 *
 *   npx tsx scripts/consumer-lag.ts [journals=3000] [--out <dir>]
 *
 * Needs PostgreSQL (TEST_DATABASE_ADMIN_URL). One tenant, one book, so every consumer works one lane: the worst
 * case for lag. One process, in-memory bus, database on the same host: indicative, not a capacity figure.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import os from "node:os";
import { MemoryBus } from "@kuber/bus";
import { enrol, startCell } from "../tests/helpers.ts";

const argv = process.argv.slice(2);
const N = Number(argv.find((a) => /^\d+$/.test(a)) ?? 3000);
const OUT = argv.includes("--out") ? argv[argv.indexOf("--out") + 1] : undefined;
type Stat = { events: number; journals: number; journalMs: number; lastAt: number };
const stats = new Map<string, Stat>();

// Time every handler by wrapping the subscription before the cell subscribes its consumers.
const subscribe = MemoryBus.prototype.subscribe;
MemoryBus.prototype.subscribe = function (this: MemoryBus, sub: Parameters<MemoryBus["subscribe"]>[0]) {
  const handler = sub.handler;
  stats.set(sub.name, { events: 0, journals: 0, journalMs: 0, lastAt: 0 });
  return subscribe.call(this, { ...sub, handler: async (e) => {
    const t = performance.now();
    try { await handler(e); } finally {
      const s = stats.get(sub.name)!, ms = performance.now() - t;
      s.events++; s.lastAt = Date.now();
      if (e.type === "JournalPosted") { s.journals++; s.journalMs += ms; }
    }
  } });
};

const T = "lag", B = "main", OWNER = "owner:lag";
const git = (...a: string[]) => { try { return execFileSync("git", a, { encoding: "utf8" }).trim(); } catch { return "unknown"; } };
const { cell, stop } = await startCell({ value: "2026-10-25" });
try {
  await enrol(cell, T, [OWNER]);
  await cell.gl.openBook(T, B, T, "freelancer", OWNER);
  const t0 = Date.now();
  for (let i = 0; i < N; i++) await cell.gl.execute(T, B, { kind: "PostJournal", journalId: `j-${i}`, txnDate: "2026-04-01", narration: `n ${i}`,
    lines: [{ accountId: "LIVING", amount: "100", dimensions: {} }, { accountId: "CASH", amount: "-100", dimensions: {} }] }, { principal: OWNER });
  const wroteMs = Date.now() - t0;
  for (;;) { try { await cell.settle(); break; } catch (e) { if (!/idle/.test(String(e))) throw e; } }
  const drainedMs = Date.now() - t0;
  const consumers = Object.fromEntries([...stats].filter(([, s]) => s.journals > 0).map(([name, s]) => [name, {
    journals: s.journals, msPerJournal: +(s.journalMs / s.journals).toFixed(2), maxPerSec: +(1000 / (s.journalMs / s.journals)).toFixed(0), finishedAtSecs: +((s.lastAt - t0) / 1000).toFixed(1) }]));
  const result = {
    commit: git("rev-parse", "--short", "HEAD"), dirty: git("status", "--porcelain", "--untracked-files=no") !== "", ranAt: new Date().toISOString(),
    machine: { cpus: os.cpus().length, model: os.cpus()[0]?.model, memGB: +(os.totalmem() / 1e9).toFixed(0), platform: `${os.platform()} ${os.arch()}` },
    journals: N, writeSecs: +(wroteMs / 1000).toFixed(1), writesPerSec: +(N / (wroteMs / 1000)).toFixed(0), drainedAtSecs: +(drainedMs / 1000).toFixed(1),
    lagSecs: +((drainedMs - wroteMs) / 1000).toFixed(1), consumers,
    note: "One tenant and one book (one lane per consumer), one process, in-memory bus, PostgreSQL in a container on the same host: indicative only.",
  };
  console.log(JSON.stringify(result, null, 2));
  if (OUT) { mkdirSync(OUT, { recursive: true }); const f = join(OUT, `consumer-lag-${result.commit}-${N}.json`); writeFileSync(f, JSON.stringify(result, null, 2) + "\n"); console.error(`wrote ${f}`); }
} finally { await stop(); }
