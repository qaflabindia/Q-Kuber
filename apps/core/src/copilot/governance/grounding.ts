/**
 * Grounding check (TAGOF GEN-01 confabulation control; enforcement point EP-5, output boundary).
 *
 * Every monetary figure and percentage in a reply must come from the turn's tool outputs:
 *
 *   money      ₹ / Rs / INR amounts in Indian (1,30,206.50) or western (130,206.50) grouping or none,
 *              with or without lakh / lac / L / crore / cr / k / thousand ("₹1.2 lakh", "90k",
 *              "INR 2.5 cr", "Rs. 45,000/-"), numbers followed by rupees / INR / Rs, and paise amounts
 *   percent    "12.5%", "40 percent", "40 per cent"
 *
 * Figures are normalised exactly (no floating point) to paise. A figure is grounded when its value
 * appears in some tool output, or is exactly the sum or difference of at most two tool figures.
 * A tool number's unit comes from its field when the field names one: `"amount_paise": 12345` (or
 * amountPaise, "12345" quoted) is ₹123.45 only, `"total_inr": 500` is ₹500 only, and a field named
 * for another currency (amount_usd, priceEur, …) grounds no rupee figure at all. A bare number with
 * no currency mark, unit or unit-bearing field is a count and grounds no money figure: the reply must
 * rest on a typed source, or the check fails. So counts ("3 drafts", "12 months") never combine into
 * a figure; ISO dates in tool outputs are ignored.
 * Percentages are grounded only against percentages the tools state. Dates and counts in the reply
 * are not figures unless money-marked. Signs are ignored (a balance shown as -₹500 in a tool and as
 * ₹500 in a reply is the same figure).
 */
import type { GroundingResult } from "./contracts.ts";

/** Exact decimal scale: values are held in millionths of a rupee (10,000 per paisa). */
const SCALE = 1_000_000n;
const PAISA = SCALE / 100n;

const NUM = String.raw`\d{1,3}(?:,\d{2,3})+(?:\.\d+)?|\d+(?:\.\d+)?`;
const UNIT = String.raw`lakhs?|lacs?|lac|crores?|cr|k|thousand|mn|million|l`;
const MULT: [RegExp, bigint][] = [[/^(lakhs?|lacs?|lac|l)$/i, 100_000n], [/^(crores?|cr)$/i, 10_000_000n], [/^(k|thousand)$/i, 1_000n], [/^(mn|million)$/i, 1_000_000n]];

/** "1,30,206.50" × unit → millionths of a rupee (exact); null when finer than the scale. */
export function scaled(num: string, unit = "", perRupee = SCALE): bigint | null {
  const n = num.replace(/,/g, "");
  const [w, f = ""] = n.split(".");
  if (!/^\d+$/.test(w!) || !/^\d*$/.test(f)) return null;
  const mul = MULT.find(([re]) => re.test(unit))?.[1] ?? 1n;
  const num10 = BigInt(w! + f) * mul * perRupee, den = 10n ** BigInt(f.length);
  return num10 % den === 0n ? num10 / den : null;
}

export interface Figure { text: string; kind: "money" | "percent"; value: bigint; paise?: string }

const RE = {
  prefixed: new RegExp(String.raw`(?:₹|\bRs\.?|\bINR)\s*-?\s*(${NUM})(?:\s*(${UNIT})\b)?(?:\s*\/-)?`, "gi"),
  currencyWord: new RegExp(String.raw`(?<![\w.,])(${NUM})\s*(?:(${UNIT})\s+)?(?:rupees?|inr|rs\b\.?|ரூபாய்|रुपये|रुपया)`, "gi"),
  paise: new RegExp(String.raw`(?<![\w.,])(${NUM})\s*paise\b`, "gi"),
  unit: new RegExp(String.raw`(?<![\w.,₹])(${NUM})\s*(lakhs?|lacs?|lac|crores?|cr|k|thousand)\b`, "gi"),
  percent: new RegExp(String.raw`(?<![\w.,])(${NUM})\s*(?:%|percent\b|per\s+cent\b)`, "gi"),
};

/** Monetary figures and percentages in a reply, each once (the first, most specific reading of a span wins). */
export function extractFigures(text: string): Figure[] {
  const original = text;
  // Both digit blocks are contiguous. Preserve offsets so audit messages retain
  // the original spelling and digits.
  text = text.replace(/[०-९௦-௯]/g, digit =>
    String(digit.charCodeAt(0) - (digit >= "௦" ? 0x0be6 : 0x0966)));
  const taken: [number, number][] = [];
  const out: (Figure & { at: number })[] = [];
  const free = (a: number, b: number) => !taken.some(([x, y]) => a < y && x < b);
  const scan = (re: RegExp, kind: Figure["kind"], value: (m: RegExpExecArray) => bigint | null) => {
    re.lastIndex = 0;
    for (let m = re.exec(text); m; m = re.exec(text)) {
      const a = m.index, b = a + m[0].length;
      if (!free(a, b)) continue;
      const v = value(m);
      if (v === null) continue;
      taken.push([a, b]);
      out.push({ at: a, text: original.slice(a, b).trim(), kind, value: v, ...(kind === "money" && v % PAISA === 0n ? { paise: (v / PAISA).toString() } : {}) });
    }
  };
  scan(RE.prefixed, "money", (m) => scaled(m[1]!, m[2] ?? ""));
  scan(RE.currencyWord, "money", (m) => scaled(m[1]!, m[2] ?? ""));
  scan(RE.paise, "money", (m) => scaled(m[1]!, "", PAISA));
  scan(RE.unit, "money", (m) => scaled(m[1]!, m[2]!));
  scan(RE.percent, "percent", (m) => scaled(m[1]!));
  return out.sort((x, y) => x.at - y.at).map(({ at: _at, ...f }) => f);
}

/**
 * A number under a field that names its unit or currency: `"amount_paise": 12345`, `amountPaise: "12345"`,
 * `total_inr=500`, `"price_usd": 12`. Group 1 is the field, group 2 the number.
 */
const KEYED = /"?([A-Za-z][A-Za-z0-9_]*?)"?\s*[:=]\s*"?(-?\d+(?:\.\d+)?)"?(?![\d.])/g;
const KEY_PAISE = /(?:^|_|[a-z0-9])(?:paise|Paise|PAISE)$/;
const KEY_RUPEES = /(?:^|_)(?:inr|rupees?|rs)$|[a-z0-9](?:Inr|INR|Rupees?)$/;
const KEY_FOREIGN = /(?:^|_)(?:usd|eur|gbp|aed|sgd|jpy|cny|aud|cad|chf|cents?)$|[a-z0-9](?:Usd|USD|Eur|EUR|Gbp|GBP|Aed|AED|Sgd|SGD|Jpy|JPY|Cny|CNY|Aud|AUD|Cad|CAD|Chf|CHF|Cents?)$/;

/** The unit a field name carries, or null when it names none. */
export function keyUnit(key: string): "paise" | "rupees" | "foreign" | null {
  if (KEY_PAISE.test(key) || /^paise$/i.test(key)) return "paise";
  if (KEY_FOREIGN.test(key)) return "foreign";
  if (KEY_RUPEES.test(key)) return "rupees";
  return null;
}

const TOKEN = new RegExp(String.raw`(₹|\bRs\.?\s*|\bINR\s*)?(-?)(${NUM})(?:\s*(${UNIT})\b)?(\s*(?:%|percent\b|per\s+cent\b|rupees?\b|paise\b))?`, "gi");
const DATE_PART = /\d{4}-\d{2}-\d{2}/g;
const COMPLETENESS_LINE = /^Completeness:.*$/gm;

export interface ToolValues {
  /** Every money value a tool output shows, in the unit its mark or field gives it. */
  money: Set<bigint>;
  /** Values that may be added or subtracted (the same money values; counts never combine into a figure). */
  moneyTerms: Set<bigint>;
  /** Percentages the tools state (numbers followed by % or "percent"). */
  percent: Set<bigint>;
}

export function toolValues(outputs: string[]): ToolValues {
  const money = new Set<bigint>(), moneyTerms = new Set<bigint>(), percent = new Set<bigint>();
  for (const raw of outputs) {
    // Dates are not figures; nor are the counts in a tool's "Completeness:" line (rows shown, rows in all).
    let o = raw.replace(COMPLETENESS_LINE, "").replace(DATE_PART, (d) => " ".repeat(d.length));
    // A field that names its unit fixes how its number is read; the span is then blanked so the
    // generic scan below cannot read the same number a second way (paise as rupees: a 100× error).
    o = o.replace(KEYED, (whole, key: string, num: string) => {
      const unit = keyUnit(key);
      if (!unit) return whole;
      const n = num.replace("-", "");
      const v = unit === "paise" ? scaled(n, "", PAISA) : unit === "rupees" ? scaled(n) : null;
      if (v !== null) { money.add(v); moneyTerms.add(v); }
      return " ".repeat(whole.length);
    });
    TOKEN.lastIndex = 0;
    for (let m = TOKEN.exec(o); m; m = TOKEN.exec(o)) {
      const [, cur, , num, unit = "", suffix = ""] = m;
      const suf = suffix.trim().toLowerCase();
      if (/^(%|percent|per\s+cent)$/.test(suf)) { const p = scaled(num!); if (p !== null) percent.add(p); continue; }
      // A number with no currency, no unit and no unit-bearing field is a count, not money: guessing
      // rupees or paise for it is how a 100× error passes the check.
      const marked = !!cur || !!unit || /^rupee/.test(suf) || suf === "paise";
      if (!marked) continue;
      const v = suf === "paise" ? scaled(num!, "", PAISA) : scaled(num!, unit);
      if (v !== null) { money.add(v); moneyTerms.add(v); }
    }
  }
  return { money, moneyTerms, percent };
}

/** v is in `direct`, or v = a + b, a − b or b − a for some a, b in `terms`. */
function groundedIn(v: bigint, direct: Set<bigint>, terms: Set<bigint>): boolean {
  if (direct.has(v)) return true;
  for (const a of terms) {
    if (terms.has(v - a) || terms.has(a - v) || terms.has(a + v)) return true;
  }
  return false;
}

export function checkGrounding(reply: string, toolOutputs: string[]): GroundingResult {
  const figs = extractFigures(reply);
  if (!figs.length) return { ok: true, ungrounded: [] };
  const vals = toolValues(toolOutputs);
  const ungrounded = figs.filter((f) => !(f.kind === "money" ? groundedIn(f.value, vals.money, vals.moneyTerms) : groundedIn(f.value, vals.percent, vals.percent))).map((f) => f.text);
  return { ok: ungrounded.length === 0, ungrounded };
}

// ---------------------------------------------------------------- completeness (context integrity: fragments)
/** A tool result as the completeness check sees it. */
export interface Fragment { text: string; completeness?: { complete: boolean }; scopeTotals?: string[] }
export interface CompletenessResult { ok: boolean; partialTotals: string[] }

/** The reply says the figures are partial (then a total over the rows shown is stated honestly). */
export const PARTIAL_MARK = /\b(showing \d+|shown|partial(ly)?|incomplete|first \d+|top \d+|largest \d+|of the \d+|more exist|at least|not (all|every|the whole|complete)|so far|only (the|those)|excluding|excluded|left out|on this page|this page)\b/i;
/** The sentence presents a figure as a total of the whole. */
export const TOTAL_MARK = /\b(totals?|in all|altogether|overall|combined|sum(med)?|all together|grand|across all|all (of )?(the |your |my )?(accounts|journals|entries|transactions|payments|parties|entities|lines|items|vendors|customers))\b/i;

/**
 * GEN-01 for partial results: a figure presented as a total (its sentence says total, overall, in
 * all, …) may not come from a result that is incomplete (a page, a top-N cut, entities outside the
 * scope) unless the reply marks it partial. A figure is fine when a complete result, or an incomplete
 * result's scope totals (figures that cover the whole scope, such as a ledger's closing balance),
 * ground it; it is a partial total when only the incomplete results' rows ground it. Figures no
 * tool grounds at all are the grounding check's business, not counted here.
 */
export function checkCompleteness(reply: string, fragments: Fragment[]): CompletenessResult {
  const partial = fragments.filter((f) => f.completeness && !f.completeness.complete);
  if (!partial.length || PARTIAL_MARK.test(reply)) return { ok: true, partialTotals: [] };
  const complete = toolValues(fragments.filter((f) => !f.completeness || f.completeness.complete).map((f) => f.text));
  for (const f of partial) for (const p of f.scopeTotals ?? []) { if (/^-?\d+$/.test(p)) { const v = BigInt(p.replace("-", "")) * PAISA; complete.money.add(v); complete.moneyTerms.add(v); } }
  const rows = toolValues(partial.map((f) => f.text));
  const out: string[] = [];
  for (const sentence of reply.split(/(?<=[.!?;\n])\s+/)) {
    if (!TOTAL_MARK.test(sentence)) continue;
    for (const fig of extractFigures(sentence)) {
      if (fig.kind !== "money") continue;
      if (groundedIn(fig.value, complete.money, complete.moneyTerms)) continue;
      const all = new Set([...rows.moneyTerms, ...complete.moneyTerms]);
      if (groundedIn(fig.value, rows.money, all)) out.push(fig.text);
    }
  }
  return { ok: out.length === 0, partialTotals: [...new Set(out)] };
}
