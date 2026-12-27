/**
 * Agent journal search on a mature book (kuber_search_journals): the bounded day book query it now uses, against
 * the old in-memory path (copy the book's journals, filter, sort all matches, slice a page), idle and while
 * another writer posts to the same book. Needs PostgreSQL (TEST_DATABASE_ADMIN_URL, as for tests).
 *
 *   npx tsx scripts/journal-search-bench.ts [journals=20000] [--out <dir>]
 *
 * Indicative only: one process, database on the same machine, in-memory bus.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import os from "node:os";
import { performance } from "node:perf_hooks";
import { COPILOT } from "@kuber/identity";
import { readTools } from "../apps/core/src/index.ts";
import { enrol, startCell } from "../tests/helpers.ts";

const argv = process.argv.slice(2);
const N = Number(argv.find((a) => /^\d+$/.test(a)) ?? 20000);
const OUT = argv.includes("--out") ? argv[argv.indexOf("--out") + 1] : undefined;
const T = "bench", B = "main", OWNER = "owner:bench";
const pct = (xs: number[], p: number) => { const s = [...xs].sort((a, b) => a - b); return +(s[Math.min(s.length - 1, Math.floor(p * s.length))] ?? 0).toFixed(2); };
const ms = async (f: () => Promise<unknown>) => { const t = performance.now(); await f(); return performance.now() - t; };
const stats = (xs: number[]) => ({ n: xs.length, p50: pct(xs, 0.5), p95: pct(xs, 0.95), p99: pct(xs, 0.99), max: pct(xs, 1) });

const clock = { value: "2026-10-25" };
const { cell, stop } = await startCell(clock);
try {
  await enrol(cell, T, [OWNER]);
  await cell.gl.openBook(T, B, T, "freelancer", OWNER);
  const day = (i: number) => new Date(Date.UTC(2023, 3, 1) + (i % 1200) * 86_400_000).toISOString().slice(0, 10);
  // Every 50th journal is a Kaveri payment; one journal at the oldest end carries a rare word (worst case for text search).
  const narration = (i: number) => i === 0 ? "Zanzibar spice import duty" : i % 50 === 0 ? `Vendor payment ${i} Kaveri` : `Synthetic journal ${i} with a narration`;
  const post = (id: string, i: number) => cell.gl.execute(T, B, { kind: "PostJournal", journalId: id, txnDate: day(i), narration: narration(i),
    lines: [{ accountId: i % 3 ? "LIVING" : "BIZEXP", amount: String(100 + (i % 977)), dimensions: {} }, { accountId: i % 2 ? "BANK" : "CASH", amount: String(-(100 + (i % 977))), dimensions: {} }] },
    { principal: OWNER });

  const tb = performance.now();
  for (let i = 0; i < N; i++) await post(`j-${i}`, i);
  const buildSecs = (performance.now() - tb) / 1000;
  for (;;) { try { await cell.settle(); break; } catch (e) { if (!/idle/.test(String(e))) throw e; } }

  const tool = readTools(cell, { tenant: T, book: B, principal: COPILOT, onBehalfOf: OWNER }, () => clock.value).find((t) => t.name === "kuber_search_journals")!;
  // The previous implementation, verbatim in effect: the whole book in memory, every match sorted, then one page.
  const oldSearch = async (a: { text?: string; account?: string; limit?: number; offset?: number }) => {
    const s = await cell.gl.state(T, B);
    const words = (a.text ?? "").toLowerCase().split(/\s+/).filter(Boolean);
    const amt = (ls: { amount: string }[]) => ls.reduce((x, l) => (BigInt(l.amount) > 0n ? x + BigInt(l.amount) : x), 0n);
    const hits = [...s.journals.entries()].filter(([, j]) => (!a.account || j.lines.some((l) => l.accountId === a.account)) && words.every((w) => j.narration.toLowerCase().includes(w)))
      .map(([id, j], i) => ({ id, j, i, amount: amt(j.lines) })).sort((x, y) => (x.j.txnDate < y.j.txnDate ? 1 : x.j.txnDate > y.j.txnDate ? -1 : y.i - x.i));
    return hits.slice(a.offset ?? 0, (a.offset ?? 0) + (a.limit ?? 20));
  };

  const cases: [string, Record<string, unknown>][] = [
    ["first page, no filter", {}],
    ["account BANK", { account: "BANK" }],
    ["text, common (Kaveri, 1 in 50)", { text: "Kaveri" }],
    ["text, rare and oldest (Zanzibar)", { text: "Zanzibar" }],
    ["text + amount range", { text: "Kaveri", minAmount: "5", maxAmount: "9" }],
  ];
  const run = (args: Record<string, unknown>) => tool.run(args);
  const measure = async (f: () => Promise<unknown>, n: number) => { await f(); const xs: number[] = []; for (let i = 0; i < n; i++) xs.push(await ms(f)); return stats(xs); };

  // 1. idle book
  const idle: Record<string, unknown> = {};
  for (const [label, args] of cases) idle[label] = { new: await measure(() => run(args), 30), old: await measure(() => oldSearch(args as { text?: string; account?: string }), 30) };
  const first = await run({ text: "Kaveri" }) as { data: { next: string } };
  idle["text, page 2 via cursor"] = { new: await measure(() => run({ text: "Kaveri", after: first.data.next }), 30),
    old: await measure(() => oldSearch({ text: "Kaveri", offset: 20 }), 30) };
  const rare = await run({ text: "Zanzibar" }) as { data: { scanned: number; next: string | null; journals: unknown[] } };

  // 2. under concurrent posting: one writer posts to the same book while eight agents search it
  const during = async (search: (args: Record<string, unknown>) => Promise<unknown>, secs: number) => {
    let stopW = false, posted = 0, k = N + 1_000_000 * Math.random() | 0;
    const writer = (async () => { while (!stopW) { await post(`live-${k}`, k); k++; posted++; } })();
    const lat: number[] = [], until = performance.now() + secs * 1000;
    const tw = performance.now();
    await Promise.all(Array.from({ length: 8 }, async (_, w) => {
      while (performance.now() < until) { const [, args] = cases[w % cases.length]!; lat.push(await ms(() => search(args))); }
    }));
    stopW = true; await writer;
    const elapsed = (performance.now() - tw) / 1000;
    return { searches: stats(lat), searchesPerSec: +(lat.length / elapsed).toFixed(1), postsPerSec: +(posted / elapsed).toFixed(1) };
  };
  const concurrent = { new: await during(run, 20), old: await during((a) => oldSearch(a as { text?: string; account?: string }), 20) };
  for (;;) { try { await cell.settle(); break; } catch (e) { if (!/idle/.test(String(e))) throw e; } }

  const result = {
    commit: (() => { try { return execFileSync("git", ["rev-parse", "--short", "HEAD"], { encoding: "utf8" }).trim(); } catch { return "unknown"; } })(),
    dirty: (() => { try { return execFileSync("git", ["status", "--porcelain"], { encoding: "utf8" }).trim().length > 0; } catch { return null; } })(),
    at: new Date().toISOString(), journals: N, buildSecs: +buildSecs.toFixed(1),
    host: { cpus: os.cpus().length, model: os.cpus()[0]?.model, node: process.version },
    idle, rareTextScan: { scanned: rare.data.scanned, found: rare.data.journals.length, next: rare.data.next !== null }, concurrent,
  };
  console.log(JSON.stringify(result, null, 2));
  if (OUT) { mkdirSync(OUT, { recursive: true }); const f = join(OUT, `journal-search-${result.commit}-${N}.json`); writeFileSync(f, JSON.stringify(result, null, 2) + "\n"); console.error(`wrote ${f}`); }
} finally {
  await stop();
}
