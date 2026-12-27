/**
 * A book's fiscal calendar (FIN-MDM-01, ORG-01). A book's year starts in one month; when the organisation
 * changes that month after a period of the book was locked or closed, the change cannot re-cut those periods.
 * It takes effect from the first day of the new start month after the last locked or closed period, and the
 * year running at that point ends the day before: a transition year shorter than twelve months (Companies Act
 * 2013 s.2(41) allows a shortened first year after a change). Earlier years keep their old boundaries.
 *
 * `startMonth` is the month in force now (for years starting on or after the last transition); each transition
 * records the month before it, so any date's year can be found again. A plain number is a calendar without
 * transitions, so every existing caller that passes a start month keeps working.
 */
export interface FiscalTransition { from: string; startMonth: number; previous: number }
export interface FiscalCalendar { startMonth: number; transitions?: readonly FiscalTransition[] }
export type FiscalSpec = number | FiscalCalendar;
export interface FiscalYear { from: string; to: string; label: string; months: number; transition: boolean }

const pad = (n: number) => String(n).padStart(2, "0");
const lastDay = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate();
const dayBefore = (iso: string) => new Date(Date.parse(`${iso}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
const monthsBetween = (from: string, to: string) =>
  (Number(to.slice(0, 4)) - Number(from.slice(0, 4))) * 12 + Number(to.slice(5, 7)) - Number(from.slice(5, 7)) + 1;

export const calendarOf = (spec: FiscalSpec | undefined | null): FiscalCalendar =>
  typeof spec === "number" ? { startMonth: spec } : spec ?? { startMonth: 4 };

/** The book's calendar from its configuration (books opened before FIN-MDM-01 start in April). */
export const fiscalCalendarOf = (c: { fiscalYearStartMonth?: number; fiscalYearTransitions?: readonly FiscalTransition[] } | undefined | null): FiscalCalendar =>
  ({ startMonth: c?.fiscalYearStartMonth ?? 4, ...(c?.fiscalYearTransitions?.length ? { transitions: c.fiscalYearTransitions } : {}) });

/** The plain twelve-month year containing `iso` for a start month (1 = January, 4 = April). */
function plainYear(iso: string, m: number) {
  const y = Number(iso.slice(0, 4)), mo = Number(iso.slice(5, 7));
  const start = mo >= m ? y : y - 1;
  const endY = m === 1 ? start : start + 1, endM = m === 1 ? 12 : m - 1;
  return { from: `${start}-${pad(m)}-01`, to: `${endY}-${pad(endM)}-${pad(lastDay(endY, endM))}`, label: m === 1 ? `FY ${start}` : `FY ${start}-${pad((start + 1) % 100)}` };
}

/** The start month in force on `iso`. */
export function startMonthOn(spec: FiscalSpec, iso: string): number {
  const cal = calendarOf(spec), ts = cal.transitions ?? [];
  if (!ts.length || iso >= ts[ts.length - 1]!.from) return cal.startMonth;
  let m = ts[0]!.previous;
  for (const t of ts) { if (iso >= t.from) m = t.startMonth; else break; }
  return m;
}

/** The fiscal year containing `iso`: twelve months, or a shorter transition year that ends where a new start month takes effect. */
export function fiscalYearIn(spec: FiscalSpec, iso: string): FiscalYear {
  const cal = calendarOf(spec);
  if (!Number.isInteger(cal.startMonth) || cal.startMonth < 1 || cal.startMonth > 12) throw Error("Invalid accounting calendar");
  const y = plainYear(iso, startMonthOn(cal, iso));
  const next = (cal.transitions ?? []).find((t) => t.from > iso);
  if (next && next.from <= y.to) {
    const to = dayBefore(next.from);
    const endsYear = to.slice(0, 4), startsYear = y.from.slice(0, 4);
    return { from: y.from, to, months: monthsBetween(y.from, to), transition: true,
      label: `FY ${startsYear}${endsYear !== startsYear ? `-${endsYear.slice(2)}` : ""} (transition, ${monthsBetween(y.from, to)} months)` };
  }
  return { ...y, months: 12, transition: false };
}

/**
 * The transition a change of start month to `month` needs when periods up to `lockedThrough` are locked or
 * closed: it takes effect on the first day of `month` after `lockedThrough`. Transitions not yet reached
 * (after `lockedThrough`) are replaced, since nothing was locked under them.
 */
export function plannedTransition(spec: FiscalSpec, month: number, lockedThrough: string): { keep: FiscalTransition[]; transition: FiscalTransition } {
  const cal = calendarOf(spec);
  const keep = (cal.transitions ?? []).filter((t) => t.from <= lockedThrough);
  const previous = startMonthOn({ startMonth: keep.length ? keep[keep.length - 1]!.startMonth : (cal.transitions?.[0]?.previous ?? cal.startMonth), transitions: keep }, lockedThrough);
  const y = Number(lockedThrough.slice(0, 4)), mo = Number(lockedThrough.slice(5, 7));
  const fromYear = month > mo ? y : y + 1;
  return { keep, transition: { from: `${fromYear}-${pad(month)}-01`, startMonth: month, previous } };
}
