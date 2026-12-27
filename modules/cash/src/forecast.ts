/**
 * The 13-week cash forecast (FIN-CASH-05), pure. Opening cash is the usable cash of the position (bank evidence less
 * uncleared payments, restricted cash and approved payment batches, so none of those is counted again). Each week:
 * opening + expected receipts − expected disbursements = closing, and closing is the next week's opening.
 *
 * Every line names its source (an open receivable or payable, TDS due, or a manual assumption), its date and week,
 * probability, owner and confidence. Open items come from the ledger as of the forecast date, so a settled invoice is
 * no longer an expected receipt; a manual assumption leaves the forecast when its actual journal is recorded.
 */
export interface ForecastLine {
  source: "receivable" | "payable" | "tds" | "manual" | "transit"; ref: string; description: string; partyId: string | null; date: string; week: number;
  direction: "in" | "out"; amount: string; probabilityBp: number; expected: string; owner: string; confidence: "high" | "medium" | "low"; assumption: string | null;
}
export interface ForecastWeek { week: number; from: string; to: string; opening: string; receipts: string; disbursements: string; closing: string; belowMinimum: boolean }

export const addDays = (iso: string, n: number) => new Date(Date.parse(`${iso}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const daysBetween = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);

/** The week (1-based) a date falls in, from `start`; earlier dates are week 1 (due now), later than the horizon null. */
export function weekOf(start: string, date: string, weeks: number) {
  const d = daysBetween(start, date);
  if (d < 0) return 1;
  const w = Math.floor(d / 7) + 1;
  return w > weeks ? null : w;
}

export interface Candidate { source: ForecastLine["source"]; ref: string; description: string; partyId: string | null; date: string; direction: "in" | "out"; amount: bigint;
  probabilityBp: number; owner: string; confidence: ForecastLine["confidence"]; assumption: string | null }

export function buildForecast(start: string, weeks: number, opening: bigint, minimum: bigint, candidates: Candidate[]) {
  const lines: ForecastLine[] = [];
  const beyond: Candidate[] = [];
  for (const c of candidates) {
    if (c.amount <= 0n || c.probabilityBp <= 0) continue;
    const w = weekOf(start, c.date, weeks);
    if (w === null) { beyond.push(c); continue; }
    const expected = (c.amount * BigInt(c.probabilityBp) + 5_000n) / 10_000n;
    lines.push({ ...c, week: w, amount: c.amount.toString(), expected: expected.toString() });
  }
  lines.sort((a, b) => a.week - b.week || a.date.localeCompare(b.date) || a.direction.localeCompare(b.direction) || a.ref.localeCompare(b.ref));
  const out: ForecastWeek[] = [];
  let bal = opening;
  for (let w = 1; w <= weeks; w++) {
    const mine = lines.filter((l) => l.week === w);
    const rec = mine.filter((l) => l.direction === "in").reduce((t, l) => t + BigInt(l.expected), 0n);
    const dis = mine.filter((l) => l.direction === "out").reduce((t, l) => t + BigInt(l.expected), 0n);
    const closing = bal + rec - dis;
    out.push({ week: w, from: addDays(start, (w - 1) * 7), to: addDays(start, w * 7 - 1), opening: bal.toString(), receipts: rec.toString(), disbursements: dis.toString(),
      closing: closing.toString(), belowMinimum: closing < minimum });
    bal = closing;
  }
  const low = out.reduce((m, w) => (BigInt(w.closing) < BigInt(m.closing) ? w : m), out[0]!);
  const shortfall = out.find((w) => w.belowMinimum) ?? null;
  return {
    start, weeks: out, lines, minimumCash: minimum.toString(),
    lowest: { week: low.week, from: low.from, closing: low.closing },
    shortfall: shortfall ? { week: shortfall.week, from: shortfall.from, closing: shortfall.closing, gap: (minimum - BigInt(shortfall.closing)).toString() } : null,
    beyondHorizon: beyond.map((c) => ({ ref: c.ref, date: c.date, direction: c.direction, amount: c.amount.toString() })),
    ties: out.every((w, i) => BigInt(w.opening) + BigInt(w.receipts) - BigInt(w.disbursements) === BigInt(w.closing) && (i === 0 ? BigInt(w.opening) === opening : w.opening === out[i - 1]!.closing)),
  };
}
