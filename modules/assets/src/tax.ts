/**
 * Depreciation under the Income-tax Act, 1961 (FIN-FA-03), pure. Tax depreciation is a separate book: it is never
 * posted to the ledger; the ledger carries the books' depreciation, and the gap between the two is the deferred tax
 * (FIN-FA-04). The tax year (the "previous year") runs April to March whatever the book's fiscal year, and is named by
 * the calendar year it starts in (2026 = 1 April 2026 to 31 March 2027).
 *
 * Per block of assets, per year (s.32(1)(ii), s.43(6)(c)):
 *   opening written down value (the block's brought-in value in its first year, else last year's closing)
 *   + actual cost of assets put to use in the year (s.43(1); the book cost unless a tax cost is stated)
 *   − moneys payable for assets of the block sold, discarded or destroyed in the year (with scrap value)
 *   = written down value before depreciation.
 * Depreciation is the block's rate on it, except that an asset put to use for less than 180 days in the year is
 * depreciated at half the rate (second proviso to s.32(1)); sale proceeds reduce the full-rate part first.
 * Additional depreciation (s.32(1)(iia)) on eligible new plant is its rate on the cost, half of it when used for less
 * than 180 days, the other half the next year (third proviso). If the proceeds exceed the opening value plus
 * additions the excess is a short-term capital gain and the block is nil (s.50(1)); if every asset of the block has
 * gone, what is left is a short-term capital loss and the block is nil (s.50(2)).
 */
import type { EventData } from "@kuber/contracts";
import type { BookState } from "@kuber/gl";
import { ASSET_DIM, FA_DIM, isCostAccount, live, type AssetRecord } from "./register.ts";

export interface TaxBlock {
  blockId: string; name: string; fromYear: number; openingWdv: bigint;
  versions: { fromYear: number; rateBp: number; additionalRateBp: number | null; source: string }[];
}
export type TaxAssignment = EventData<"AssetTaxBlockAssigned">;
export type ClosedYear = EventData<"TaxYearClosed">;

export const yearStart = (y: number) => `${y}-04-01`;
export const yearEnd = (y: number) => `${y + 1}-03-31`;
export const yearLabel = (y: number) => `${y}-${String((y + 1) % 100).padStart(2, "0")}`;
/** The tax year a date falls in. */
export const taxYearOf = (iso: string) => { const y = Number(iso.slice(0, 4)), m = Number(iso.slice(5, 7)); return m >= 4 ? y : y - 1; };
const days = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000) + 1;
/** Put to use for less than 180 days in the year (the second proviso to s.32(1)). */
export const halfYear = (on: string) => days(on, yearEnd(taxYearOf(on))) < 180;
const pct = (v: bigint, bp: number) => (v * BigInt(bp) + 5_000n) / 10_000n;
const half = (v: bigint, bp: number) => (v * BigInt(bp) + 10_000n) / 20_000n;

export function rateFor(b: TaxBlock, year: number) {
  return [...b.versions].filter((v) => v.fromYear <= year).sort((x, y) => x.fromYear - y.fromYear).at(-1) ?? null;
}

/** Each asset's tax additions: [date, amount] (the date is when the cost counts: never before the asset is put to use). */
export function taxAdditions(gl: BookState, a: AssetRecord, asg: TaxAssignment) {
  if (!a.available) return [] as [string, bigint][];
  const use = a.available.on, firstEnd = yearEnd(taxYearOf(use));
  const out: [string, bigint][] = [];
  if (asg.taxCost !== null) out.push([use, BigInt(asg.taxCost)]);
  for (const [, j] of live(gl)) {
    for (const l of j.lines) {
      if (l.dimensions?.[ASSET_DIM] !== a.assetId || !isCostAccount(gl.accounts.get(l.accountId)) || l.dimensions?.[FA_DIM] === "disposal") continue;
      const on = j.txnDate > use ? j.txnDate : use;
      if (asg.taxCost !== null && on <= firstEnd) continue; // the stated tax cost stands for the cost of its first year
      out.push([on, BigInt(l.amount)]);
    }
  }
  return out;
}

export interface BlockYear {
  blockId: string; name: string; rateBp: number; additionalRateBp: number | null; source: string | null;
  opening: bigint; additionsFull: bigint; additionsHalf: bigint; deductions: bigint; depreciation: bigint; additional: bigint;
  additionalCarriedIn: bigint; additionalCarried: bigint; closing: bigint; shortTermGain: bigint; shortTermLoss: bigint; ceased: boolean;
  assets: { assetId: string; name: string; putToUse: string | null; additions: bigint; half: boolean; deductions: bigint; eligible: boolean }[];
  problems: string[];
}

/**
 * One block's schedule for `year`. `prior` is the block's closed figures of year − 1 (absent in its first year).
 * `problems` are what blocks closing the year (no rate, the previous year still open).
 */
export function blockYear(gl: BookState, b: TaxBlock, year: number, assets: Map<string, AssetRecord>, assignments: TaxAssignment[], prior: ClosedYear["blocks"][number] | null): BlockYear {
  const problems: string[] = [];
  const r = rateFor(b, year);
  if (!r) problems.push(`no rate for ${yearLabel(year)}: the block starts in ${yearLabel(b.fromYear)}`);
  let opening = 0n, carriedIn = 0n;
  if (year === b.fromYear) opening = b.openingWdv;
  else if (prior) { opening = BigInt(prior.closing); carriedIn = BigInt(prior.additionalCarried); }
  else if (year > b.fromYear) problems.push(`${yearLabel(year - 1)} is not closed`);
  const from = yearStart(year), to = yearEnd(year);
  let addFull = 0n, addHalf = 0n, deductions = 0n, eligFull = 0n, eligHalf = 0n, assigned = 0, held = 0;
  const rows: BlockYear["assets"] = [];
  for (const g of assignments) {
    const a = assets.get(g.assetId);
    if (!a) continue;
    assigned++;
    let add = 0n, isHalf = false;
    for (const [on, v] of taxAdditions(gl, a, g)) {
      if (on < from || on > to) continue;
      add += v;
      if (halfYear(on)) { addHalf += v; isHalf = true; if (g.additionalEligible) eligHalf += v; }
      else { addFull += v; if (g.additionalEligible) eligFull += v; }
    }
    let ded = 0n, heldBp = 10_000;
    for (const d of a.disposals) {
      if (d.on <= to) heldBp = Math.max(0, heldBp - Math.round((heldBp * d.portionBp) / 10_000));
      if (d.on >= from && d.on <= to) ded += BigInt(d.proceeds);
    }
    deductions += ded;
    // An asset counts as held at the year end if any of it is left, or it was never put to use (still to come in).
    if (heldBp > 0) held++;
    if (add !== 0n || ded !== 0n || (a.available && a.available.on <= to && heldBp > 0))
      rows.push({ assetId: a.assetId, name: a.name, putToUse: a.available?.on ?? null, additions: add, half: isHalf, deductions: ded, eligible: g.additionalEligible });
  }
  const before = opening + addFull + addHalf - deductions;
  let depreciation = 0n, additional = 0n, carried = 0n, gain = 0n, loss = 0n, closing = before, ceased = false;
  if (before < 0n) { gain = -before; closing = 0n; }
  else if (assigned > 0 && held === 0) { ceased = true; loss = before; closing = 0n; }
  else if (r) {
    // Proceeds reduce the full-rate part first; what they exceed it by comes off the half-rate additions.
    const fullBase = opening + addFull - deductions;
    const halfBase = fullBase >= 0n ? addHalf : addHalf + fullBase;
    depreciation = pct(fullBase > 0n ? fullBase : 0n, r.rateBp) + half(halfBase > 0n ? halfBase : 0n, r.rateBp);
    if (r.additionalRateBp) {
      additional = pct(eligFull, r.additionalRateBp) + half(eligHalf, r.additionalRateBp);
      carried = (eligHalf * BigInt(r.additionalRateBp)) / 10_000n - half(eligHalf, r.additionalRateBp);
    }
    additional += carriedIn;
    if (depreciation > before) depreciation = before;
    if (additional > before - depreciation) additional = before - depreciation;
    closing = before - depreciation - additional;
  }
  return { blockId: b.blockId, name: b.name, rateBp: r?.rateBp ?? 0, additionalRateBp: r?.additionalRateBp ?? null, source: r?.source ?? null,
    opening, additionsFull: addFull, additionsHalf: addHalf, deductions, depreciation, additional, additionalCarriedIn: carriedIn, additionalCarried: carried,
    closing, shortTermGain: gain, shortTermLoss: loss, ceased, assets: rows, problems };
}

export const frozen = (y: BlockYear): ClosedYear["blocks"][number] => ({ blockId: y.blockId, rateBp: y.rateBp, additionalRateBp: y.additionalRateBp,
  opening: y.opening.toString(), additionsFull: y.additionsFull.toString(), additionsHalf: y.additionsHalf.toString(), deductions: y.deductions.toString(),
  depreciation: y.depreciation.toString(), additional: y.additional.toString(), additionalCarried: y.additionalCarried.toString(), closing: y.closing.toString(),
  shortTermGain: y.shortTermGain.toString(), shortTermLoss: y.shortTermLoss.toString(), ceased: y.ceased });

/** A closed block row back into the shape of a live one (the assets list is not frozen). */
export const thawed = (b: TaxBlock, c: ClosedYear["blocks"][number]): BlockYear => ({ blockId: c.blockId, name: b.name, rateBp: c.rateBp, additionalRateBp: c.additionalRateBp,
  source: null, opening: BigInt(c.opening), additionsFull: BigInt(c.additionsFull), additionsHalf: BigInt(c.additionsHalf), deductions: BigInt(c.deductions),
  depreciation: BigInt(c.depreciation), additional: BigInt(c.additional), additionalCarriedIn: 0n, additionalCarried: BigInt(c.additionalCarried), closing: BigInt(c.closing),
  shortTermGain: BigInt(c.shortTermGain), shortTermLoss: BigInt(c.shortTermLoss), ceased: c.ceased, assets: [], problems: [] });
