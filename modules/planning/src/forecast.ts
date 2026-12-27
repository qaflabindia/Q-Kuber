/**
 * Driver-based forecasts and their accuracy (FIN-PLAN-04), pure.
 *
 *   snapshot   the ledger's monthly actuals by account (and segment) for the months up to the forecast's as-of date,
 *              taken only from journals dated on or before it and already posted when the forecast was built (the
 *              ledger sequence is kept). The forecast is computed from the snapshot alone, so rebuilding it reproduces
 *              it exactly, and nothing posted later, even when dated earlier, can reach it.
 *   drivers    per account and segment: run rate (the average of the last n months), growth (the run rate compounded
 *              monthly), seasonal (the same month last year, grown) or a fixed amount a month
 *   overlays   management adjustments by account, segment and month, each with its reason and owner, kept apart from
 *              the drivers so their effect on accuracy can be measured
 *   accuracy   for each forecast and each month after its as-of date that has ended by the evaluation date: the error
 *              (forecast − actual) by horizon in months, as weighted absolute percentage error, bias, and the same for
 *              the drivers alone (what the overlays added). Actuals are read as at the evaluation date. Lines with no
 *              actual, accounts or months excluded with a reason, and months not yet ended are disclosed, never dropped
 *              silently.
 */
import { createHash } from "node:crypto";
import { divRound } from "@kuber/contracts";
import type { BookState } from "@kuber/gl";
import { keyOf, ledgerLines, monthOf, type Key } from "./engine.ts";

export interface SnapshotRow { accountId: string; segment: string | null; month: string; amount: string }
export interface Driver { accountId: string; segment: string | null; method: "run_rate" | "growth" | "seasonal" | "fixed"; lookbackMonths: number; growthPct: string; amount: string; owner: string; note: string | null }
export interface Overlay { accountId: string; segment: string | null; month: string; amount: string; reason: string; owner: string }
export interface ForecastLine { accountId: string; segment: string | null; month: string; amount: string; source: "actual" | "driver" | "overlay"; note: string; owner: string }

export const addMonth = (m: string, n: number) => { const [y, mm] = m.split("-").map(Number) as [number, number]; const t = y * 12 + (mm - 1) + n; return `${Math.floor(t / 12)}-${String((t % 12) + 1).padStart(2, "0")}`; };
export const monthsBetween = (a: string, b: string) => { const [y1, m1] = a.split("-").map(Number) as [number, number], [y2, m2] = b.split("-").map(Number) as [number, number]; return (y2 - y1) * 12 + (m2 - m1); };
export const monthEnd = (m: string) => { const [y, mm] = m.split("-").map(Number) as [number, number]; return new Date(Date.UTC(y, mm, 0)).toISOString().slice(0, 10); };
export const monthRange = (from: string, to: string) => { const out: string[] = []; for (let m = from; m <= to; m = addMonth(m, 1)) out.push(m); return out; };

/** Monthly actuals in [from, asOf] from journals dated on or before `asOf` and posted at or before `ledgerSeq`. */
export function snapshotOf(gl: BookState, from: string, asOf: string, dimension: string | null, ledgerSeq = gl.seq): SnapshotRow[] {
  const by = new Map<string, SnapshotRow & { v: bigint }>();
  // Journals are kept in posting order, one ledger sequence number each.
  const seqOf = new Map<string, number>();
  let n = 0;
  for (const id of gl.journals.keys()) seqOf.set(id, ++n);
  for (const w of ledgerLines(gl, from, asOf, dimension)) {
    if ((seqOf.get(w.journalId) ?? 0) > ledgerSeq) continue;
    const k = `${keyOf(w)}|${monthOf(w.date)}`, x = by.get(k);
    if (x) x.v += w.amount; else by.set(k, { accountId: w.accountId, segment: w.segment, month: monthOf(w.date), amount: "", v: w.amount });
  }
  return [...by.values()].map(({ v, ...r }) => ({ ...r, amount: v.toString() }))
    .sort((a, b) => a.accountId.localeCompare(b.accountId) || (a.segment ?? "").localeCompare(b.segment ?? "") || a.month.localeCompare(b.month));
}
export const hashOf = (x: unknown) => createHash("sha256").update(JSON.stringify(x)).digest("hex");

const micro = (pct: string) => { const m = /^(-?)(\d{1,3})(?:\.(\d{1,4}))?$/.exec(pct); if (!m) throw new RangeError(`not a percentage: ${pct}`); const v = BigInt(m[2]!) * 10_000n + BigInt((m[3] ?? "").padEnd(4, "0")); return m[1] ? -v : v; };
const grow = (v: bigint, pct: string, times: number) => { const g = 1_000_000n + micro(pct); let x = v; for (let k = 0; k < times; k++) x = divRound(x * g, 1_000_000n); return x; };

/**
 * The forecast's lines: actuals for the months up to the as-of month (from the snapshot), each driver for every month
 * after it to `to`, and each overlay separately. Same snapshot, drivers and overlays, same lines.
 */
export function forecastLines(snapshot: SnapshotRow[], drivers: Driver[], overlays: Overlay[], asOf: string, fromMonth: string, toMonth: string): ForecastLine[] {
  const asOfMonth = monthOf(asOf), out: ForecastLine[] = [];
  const actual = (k: Key, m: string) => snapshot.filter((r) => r.accountId === k.accountId && (k.segment === null || r.segment === k.segment) && r.month === m).reduce((t, r) => t + BigInt(r.amount), 0n);
  for (const r of snapshot) if (r.month >= fromMonth && r.month <= asOfMonth && BigInt(r.amount) !== 0n)
    out.push({ accountId: r.accountId, segment: r.segment, month: r.month, amount: r.amount, source: "actual", note: `actual to ${asOf}`, owner: "ledger" });
  const ahead = monthRange(addMonth(asOfMonth, 1), toMonth);
  for (const d of drivers) {
    const n = Math.max(1, d.lookbackMonths), hist = monthRange(addMonth(asOfMonth, -(n - 1)), asOfMonth);
    const runRate = divRound(hist.reduce((t, m) => t + actual(d, m), 0n), BigInt(n));
    ahead.forEach((m, k) => {
      let v: bigint, note: string;
      if (d.method === "fixed") { v = BigInt(d.amount); note = "fixed a month"; }
      else if (d.method === "growth") { v = grow(runRate, d.growthPct, k + 1); note = `run rate of ${n} month(s) grown ${d.growthPct}% a month`; }
      else if (d.method === "seasonal") { const ly = actual(d, addMonth(m, -12)); v = grow(ly === 0n ? runRate : ly, d.growthPct, 1); note = ly === 0n ? `no ${addMonth(m, -12)} actual: run rate of ${n} month(s)` : `${addMonth(m, -12)} actual grown ${d.growthPct}%`; }
      else { v = runRate; note = `run rate of ${n} month(s)`; }
      out.push({ accountId: d.accountId, segment: d.segment, month: m, amount: v.toString(), source: "driver", note: d.note ? `${note}; ${d.note}` : note, owner: d.owner });
    });
  }
  for (const o of overlays) out.push({ accountId: o.accountId, segment: o.segment, month: o.month, amount: o.amount, source: "overlay", note: o.reason, owner: o.owner });
  return out;
}

/** One plan line per key and month: actual, driver and overlay added, with the parts named in the driver text. */
export function versionLines(lines: ForecastLine[]) {
  const by = new Map<string, { accountId: string; segment: string | null; month: string; amount: bigint; parts: string[]; owner: string }>();
  for (const l of lines) {
    const k = `${keyOf(l)}|${l.month}`, x = by.get(k), part = `${l.source} ${l.amount}${l.source === "overlay" ? ` (${l.note})` : ""}`;
    if (x) { x.amount += BigInt(l.amount); x.parts.push(part); if (l.source !== "actual") x.owner = l.owner; }
    else by.set(k, { accountId: l.accountId, segment: l.segment, month: l.month, amount: BigInt(l.amount), parts: [part], owner: l.owner });
  }
  return [...by.values()].map((x) => ({ accountId: x.accountId, segment: x.segment, month: x.month, amount: x.amount.toString(), driver: x.parts.join(" + ").slice(0, 500), owner: x.owner }));
}

export interface Exclusion { exclusionId: string; accountId: string; month: string | null; reason: string }
export interface Built { versionId: string; name: string; asOf: string; ledgerSeq: number; lines: ForecastLine[]; dimension?: string | null }
const bp = (a: bigint, b: bigint) => (b === 0n ? null : Number(divRound(a * 10_000n, b)));

/**
 * Accuracy of each forecast at `evaluateAsOf`, by horizon. `actualOf(key, month)` must read the ledger as at
 * `evaluateAsOf` (journals dated on or before it).
 */
export function accuracy(built: Built[], actualOf: (k: Key, month: string, f: Built) => bigint, evaluateAsOf: string, exclusions: Exclusion[]) {
  const rows: { versionId: string; name: string; asOf: string; month: string; horizon: number; accountId: string; segment: string | null; forecast: string; driverOnly: string; actual: string; error: string }[] = [];
  const disclosed: { versionId: string; accountId: string | null; segment: string | null; month: string; reason: string }[] = [];
  for (const f of built) {
    const asOfMonth = monthOf(f.asOf), keys = new Map<string, { key: Key; month: string; fc: bigint; drv: bigint }>();
    for (const l of f.lines) {
      if (l.source === "actual" || l.month <= asOfMonth) continue;
      const k = `${keyOf(l)}|${l.month}`, x = keys.get(k) ?? { key: { accountId: l.accountId, segment: l.segment }, month: l.month, fc: 0n, drv: 0n };
      x.fc += BigInt(l.amount); if (l.source === "driver") x.drv += BigInt(l.amount);
      keys.set(k, x);
    }
    const notDue = new Set<string>();
    for (const x of keys.values()) {
      if (monthEnd(x.month) > evaluateAsOf) { notDue.add(x.month); continue; }
      const ex = exclusions.find((e) => e.accountId === x.key.accountId && (e.month === null || e.month === x.month));
      if (ex) { disclosed.push({ versionId: f.versionId, accountId: x.key.accountId, segment: x.key.segment, month: x.month, reason: `excluded: ${ex.reason}` }); continue; }
      const a = actualOf(x.key, x.month, f);
      if (a === 0n) disclosed.push({ versionId: f.versionId, accountId: x.key.accountId, segment: x.key.segment, month: x.month, reason: "no actual: counted in absolute error, not in percentage error" });
      rows.push({ versionId: f.versionId, name: f.name, asOf: f.asOf, month: x.month, horizon: monthsBetween(asOfMonth, x.month), accountId: x.key.accountId, segment: x.key.segment,
        forecast: x.fc.toString(), driverOnly: x.drv.toString(), actual: a.toString(), error: (x.fc - a).toString() });
    }
    for (const m of [...notDue].sort()) disclosed.push({ versionId: f.versionId, accountId: null, segment: null, month: m, reason: `not yet ended at ${evaluateAsOf}` });
  }
  const horizons = [...new Set(rows.map((r) => r.horizon))].sort((a, b) => a - b).map((h) => {
    const rs = rows.filter((r) => r.horizon === h), pct = rs.filter((r) => r.actual !== "0");
    const abs = (v: bigint) => (v < 0n ? -v : v);
    const sumA = pct.reduce((t, r) => t + abs(BigInt(r.actual)), 0n);
    const absErr = rs.reduce((t, r) => t + abs(BigInt(r.error)), 0n), absErrPct = pct.reduce((t, r) => t + abs(BigInt(r.error)), 0n);
    const drvErrPct = pct.reduce((t, r) => t + abs(BigInt(r.driverOnly) - BigInt(r.actual)), 0n), bias = pct.reduce((t, r) => t + BigInt(r.error), 0n);
    return { horizon: h, lines: rs.length, inPercentage: pct.length, absoluteError: absErr.toString(), wapeBp: bp(absErrPct, sumA), biasBp: bp(bias, sumA), driverOnlyWapeBp: bp(drvErrPct, sumA) };
  });
  return { evaluateAsOf, horizons, rows, disclosed };
}
