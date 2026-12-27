/**
 * The day book page's URL (plain TypeScript, tested in tests/daybook-search.test.ts). The page URL carries the
 * period as `period` (day, month, quarter, year, custom, selected) with `on` (a day inside it) or, for a custom
 * range, `df`/`dt`; and the filter in its URL form (packages/contracts/src/daybook.ts). The core is sent the
 * filter with the window's from/to. Period kinds other than "selected" leave the app's accounting period alone.
 */
import { DAYBOOK_PERIODS, daybookWindow, filterFromParams, filterToParams, isIsoDate, stepWindow,
  type DaybookFilter, type DaybookPeriodKind, type DaybookWindow } from "@kuber/contracts/daybook";
import type { FiscalSpec } from "@kuber/contracts/fiscal-calendar";

export interface DaybookUrlState { window: DaybookWindow; filter: DaybookFilter; cursor: string | null }

export function readDaybookUrl(p: URLSearchParams, ctx: { from: string; to: string; today: string; spec: FiscalSpec }): DaybookUrlState {
  const raw = p.get("period");
  // The accounting toolbar was just applied (it sets `preset`): show the period it chose.
  let kind: DaybookPeriodKind = raw && (DAYBOOK_PERIODS as readonly string[]).includes(raw) && !p.has("preset") ? raw as DaybookPeriodKind : "selected";
  const on = p.get("on") && isIsoDate(p.get("on")!) ? p.get("on")! : ctx.today;
  const df = p.get("df"), dt = p.get("dt");
  if (kind === "custom" && !(df && dt && isIsoDate(df) && isIsoDate(dt) && df <= dt)) kind = "selected";
  const window = daybookWindow(kind, on, ctx.spec, kind === "custom" ? { from: df!, to: dt! } : { from: ctx.from, to: ctx.to });
  const filter = filterFromParams(p);
  delete filter.from; delete filter.to;
  const cursor = p.get("cursor");
  return { window, filter, cursor: cursor && cursor.length <= 400 ? cursor : null };
}

/** The page URL's query for a window and filter (no cursor: a changed filter starts from the newest). */
export function daybookHref(window: Pick<DaybookWindow, "kind" | "on" | "from" | "to">, filter: DaybookFilter): string {
  const p = filterToParams({ ...filter, from: undefined, to: undefined });
  if (window.kind !== "selected") {
    p.set("period", window.kind);
    if (window.kind === "custom") { p.set("df", window.from); p.set("dt", window.to); } else p.set("on", window.on);
  }
  const s = p.toString();
  return s ? `?${s}` : "?";
}

/** The previous or next window's URL, keeping the filter. */
export const stepHref = (w: DaybookWindow, dir: -1 | 1, filter: DaybookFilter, spec: FiscalSpec) => daybookHref(stepWindow(w, dir, spec), filter);

/** What the core is sent: the filter, the window's dates, the page size and the cursor. */
export function coreQuery(s: DaybookUrlState, limit = 50, cursor = s.cursor): URLSearchParams {
  const q = filterToParams({ ...s.filter, from: s.window.from, to: s.window.to });
  if (s.filter.sort) q.set("sort", s.filter.sort);
  q.set("limit", String(limit));
  if (cursor) q.set("cursor", cursor);
  return q;
}

export const STATUS_LABEL: Record<string, string> = { posted: "Posted", provisional: "Provisional", reversal: "Reversal", reversed: "Reversed" };
export const PERIOD_LABEL: Record<DaybookPeriodKind, string> = { day: "Day", month: "Month", quarter: "Quarter", year: "Year", custom: "Custom", selected: "Selected period" };

const ZERO_DECIMAL = new Set(["JPY", "KRW", "VND", "CLP", "ISK"]);
/** A foreign amount in minor units as major units, e.g. ("-10000", "USD") → "-100.00", ("500", "JPY") → "500". */
export function foreignMajor(minor: string, currency: string): string {
  const v = BigInt(minor), a = v < 0n ? -v : v, sign = v < 0n ? "-" : "";
  if (ZERO_DECIMAL.has(currency)) return `${sign}${a}`;
  return `${sign}${a / 100n}.${(a % 100n).toString().padStart(2, "0")}`;
}
