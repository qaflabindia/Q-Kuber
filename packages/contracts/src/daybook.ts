/**
 * The day book's search (transactions page): which journals a filter selects, the Day / Month / Quarter / Year
 * windows it can step through (quarters and years follow the book's fiscal calendar, including a shorter
 * transition year), and the URL form of a filter so a filtered view can be bookmarked, shared or saved.
 * Plain TypeScript: the core parses the same filter it is sent, the web app builds it (tests/daybook-search.test.ts).
 */
import { isIsoDate } from "./dates.ts";
export { isIsoDate };
import { fiscalYearIn, type FiscalSpec } from "./fiscal-calendar.ts";

export const DAYBOOK_STATUSES = ["posted", "provisional", "reversal", "reversed"] as const;
export type DaybookStatus = (typeof DAYBOOK_STATUSES)[number];
export const DAYBOOK_PERIODS = ["day", "month", "quarter", "year", "custom", "selected"] as const;
export type DaybookPeriodKind = (typeof DAYBOOK_PERIODS)[number];
export const DAYBOOK_SORTS = ["date", "posted", "amount"] as const;
export type DaybookSort = (typeof DAYBOOK_SORTS)[number];
/** Dimension keys a line can carry that the day book filters on (others are matched by free text). */
export const DAYBOOK_DIMENSIONS = ["costCentre", "profitCentre"] as const;

/** A filter on journals. Every set field narrows the result (AND); a list matches any of its values (OR). */
export interface DaybookFilter {
  from?: string; to?: string;
  voucherTypes?: string[];
  accounts?: string[];
  parties?: string[];
  statuses?: DaybookStatus[];
  /** Journal total (sum of its debits), paise, inclusive. */
  minAmount?: string; maxAmount?: string;
  /** The journal's original currency: a foreign currency on any of its lines, otherwise the book currency. */
  currencies?: string[];
  /** Line dimensions, e.g. { costCentre: "CC-01" }: some line carries every one given. */
  dimensions?: Record<string, string>;
  /** Free text: narration (including its reference), line memos, account and party names or codes, journal id, amount. */
  q?: string;
  /** Who recorded it: Q-Kuber's agent or a person. */
  by?: "agent" | "human";
  sort?: DaybookSort;
}

export interface DaybookWindow { kind: DaybookPeriodKind; from: string; to: string; label: string; on: string }

const pad = (n: number) => String(n).padStart(2, "0");
const ymd = (y: number, m: number, d: number) => new Date(Date.UTC(y, m - 1, d)).toISOString().slice(0, 10);
const addDays = (iso: string, n: number) => new Date(Date.parse(`${iso}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const dayLabel = (iso: string) => `${Number(iso.slice(8))} ${MONTHS[Number(iso.slice(5, 7)) - 1]} ${iso.slice(0, 4)}`;

/** The fiscal quarter containing `on`: three-month blocks from the start of its fiscal year; a transition year's last quarter may be shorter. */
export function fiscalQuarterIn(spec: FiscalSpec, on: string): { from: string; to: string; quarter: number; yearLabel: string } {
  const year = fiscalYearIn(spec, on);
  const sy = Number(year.from.slice(0, 4)), sm = Number(year.from.slice(5, 7));
  const months = (Number(on.slice(0, 4)) - sy) * 12 + Number(on.slice(5, 7)) - sm;
  const q = Math.floor(months / 3);
  const from = ymd(sy, sm + q * 3, 1);
  let to = ymd(sy, sm + q * 3 + 3, 0);
  if (to > year.to) to = year.to;
  return { from, to, quarter: q + 1, yearLabel: year.label };
}

/**
 * The window of `kind` containing `on`. "custom" uses `range`; "selected" is the app's selected accounting
 * period (also passed as `range`), so the day book opens on the same period as the reports.
 */
export function daybookWindow(kind: DaybookPeriodKind, on: string, spec: FiscalSpec, range?: { from: string; to: string }): DaybookWindow {
  if (!isIsoDate(on)) throw Error("Use a valid calendar date (YYYY-MM-DD)");
  switch (kind) {
    case "day": return { kind, on, from: on, to: on, label: dayLabel(on) };
    case "month": {
      const y = Number(on.slice(0, 4)), m = Number(on.slice(5, 7));
      return { kind, on, from: `${y}-${pad(m)}-01`, to: ymd(y, m + 1, 0), label: `${MONTHS[m - 1]} ${y}` };
    }
    case "quarter": {
      const q = fiscalQuarterIn(spec, on);
      return { kind, on, from: q.from, to: q.to, label: `Q${q.quarter} ${q.yearLabel}` };
    }
    case "year": {
      const y = fiscalYearIn(spec, on);
      return { kind, on, from: y.from, to: y.to, label: y.label };
    }
    case "custom": case "selected": {
      if (!range || !isIsoDate(range.from) || !isIsoDate(range.to) || range.from > range.to) throw Error("The period start must be on or before its end");
      return { kind, on, from: range.from, to: range.to, label: range.from === range.to ? dayLabel(range.from) : `${dayLabel(range.from)} – ${dayLabel(range.to)}` };
    }
  }
}

/** The previous (-1) or next (+1) window of the same kind: the anchor moves to a day inside it. */
export function stepWindow(w: DaybookWindow, dir: -1 | 1, spec: FiscalSpec): DaybookWindow {
  if (w.kind === "custom" || w.kind === "selected") {
    const len = Math.round((Date.parse(`${w.to}T00:00:00Z`) - Date.parse(`${w.from}T00:00:00Z`)) / 86_400_000) + 1;
    const from = addDays(w.from, dir * len), to = addDays(w.to, dir * len);
    return daybookWindow("custom", from, spec, { from, to });
  }
  const on = dir < 0 ? addDays(w.from, -1) : addDays(w.to, 1);
  return daybookWindow(w.kind, on, spec);
}

// ------------------------------------------------------------------ URL form
/** A list parameter: comma-separated, repeated (a GET form's checkboxes), or both. */
const listOf = (p: URLSearchParams, k: string) => [...new Set(p.getAll(k).flatMap((v) => v.split(",")).map((s) => s.trim()).filter(Boolean))];
const amountRe = /^\d{1,20}$/;

/** A filter as query parameters (the day book's URL, and a saved view's body). Empty fields are left out. */
export function filterToParams(f: DaybookFilter): URLSearchParams {
  const p = new URLSearchParams();
  const set = (k: string, v: string | undefined) => { if (v) p.set(k, v); };
  set("from", f.from); set("to", f.to);
  set("vt", f.voucherTypes?.join(","));
  set("acct", f.accounts?.join(","));
  set("party", f.parties?.join(","));
  set("status", f.statuses?.join(","));
  set("min", f.minAmount); set("max", f.maxAmount);
  set("cur", f.currencies?.join(","));
  for (const [k, v] of Object.entries(f.dimensions ?? {})) if (v) p.append("dim", `${k}:${v}`);
  set("q", f.q?.trim());
  set("by", f.by);
  if (f.sort && f.sort !== "date") p.set("sort", f.sort);
  return p;
}

/** The filter in a URL's parameters; unknown or malformed values are dropped, never guessed at. */
export function filterFromParams(p: URLSearchParams): DaybookFilter {
  const f: DaybookFilter = {};
  const from = p.get("from"), to = p.get("to");
  if (from && isIsoDate(from)) f.from = from;
  if (to && isIsoDate(to)) f.to = to;
  const vt = listOf(p, "vt"); if (vt.length) f.voucherTypes = vt;
  const acct = listOf(p, "acct"); if (acct.length) f.accounts = acct;
  const party = listOf(p, "party"); if (party.length) f.parties = party;
  const st = listOf(p, "status").filter((s): s is DaybookStatus => (DAYBOOK_STATUSES as readonly string[]).includes(s));
  if (st.length) f.statuses = st;
  const min = p.get("min"), max = p.get("max");
  if (min && amountRe.test(min)) f.minAmount = min;
  if (max && amountRe.test(max)) f.maxAmount = max;
  const cur = listOf(p, "cur").map((c) => c.toUpperCase()).filter((c) => /^[A-Z]{3}$/.test(c)); if (cur.length) f.currencies = cur;
  const dims: Record<string, string> = {};
  for (const d of p.getAll("dim")) { const i = d.indexOf(":"); if (i > 0 && i < d.length - 1) dims[d.slice(0, i)] = d.slice(i + 1); }
  if (Object.keys(dims).length) f.dimensions = dims;
  const q = p.get("q")?.trim(); if (q) f.q = q.slice(0, 200);
  const by = p.get("by"); if (by === "agent" || by === "human") f.by = by;
  const sort = p.get("sort"); if (sort && (DAYBOOK_SORTS as readonly string[]).includes(sort)) f.sort = sort as DaybookSort;
  return f;
}

/** How many filters (besides the period and sort) are set: the "Filters (3)" count and "Clear all". */
export function activeFilterCount(f: DaybookFilter): number {
  return [f.voucherTypes?.length, f.accounts?.length, f.parties?.length, f.statuses?.length, f.minAmount, f.maxAmount,
    f.currencies?.length, Object.keys(f.dimensions ?? {}).length, f.q, f.by].filter(Boolean).length;
}

/** Rupees typed by a person ("1,25,000.50") as paise; blank or invalid → undefined. */
export function rupeesToPaise(text: string): string | undefined {
  const m = /^(\d{1,18})(?:\.(\d{1,2}))?$/.exec(text.replace(/[,\s₹]/g, ""));
  if (!m) return undefined;
  return (BigInt(m[1]!) * 100n + BigInt((m[2] ?? "").padEnd(2, "0"))).toString();
}

/**
 * A saved view's query in its normal form: the filter's own parameters and the kind of period (a "Month" view
 * opens on the current month wherever it is used; only a custom range keeps its dates). Never a cursor.
 */
export function normaliseViewQuery(query: string): string {
  const p = new URLSearchParams(query);
  const f = filterFromParams(p);
  delete f.from; delete f.to;
  const out = filterToParams(f);
  const kind = p.get("period");
  if (kind && (DAYBOOK_PERIODS as readonly string[]).includes(kind)) {
    out.set("period", kind);
    const df = p.get("df"), dt = p.get("dt");
    if (kind === "custom" && df && dt && isIsoDate(df) && isIsoDate(dt) && df <= dt) { out.set("df", df); out.set("dt", dt); }
  }
  return out.toString();
}
