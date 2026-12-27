/**
 * Recurring cash flows proposed from repeated confirmed payment messages (Mobile/Web parity plan, open work item 1).
 *
 * A payment message (SMS, notification or email, shared explicitly by a person) posts a provisional journal; a bank
 * statement line later confirms it. When the same cash account pays (or receives) the same amount to the same payee,
 * against the same account, on a regular weekly or monthly rhythm, and every one of those entries has been confirmed by
 * the bank, that is evidence of a standing arrangement: rent, a subscription, a salary, an EMI.
 *
 * This file only proposes. A proposal changes nothing until a person with cash.manage accepts it, and then it becomes an
 * ordinary recurring forecast assumption (FIN-CASH-05): projected cash, never a posted journal. The bank statement stays
 * the binding checkpoint, so the projection can never be counted as cash and nothing can be posted twice.
 *
 * The rules are deliberately strict, so that a proposal is a fact pattern a person can check at a glance:
 *   - only confirmed (bank-matched), unreversed entries that came from a payment message count;
 *   - the payee must be known (a party, or the payee named in the message); amount and date alone never group;
 *   - amounts must be identical to the paisa (a variable bill is not a standing arrangement);
 *   - at least three consecutive occurrences: monthly means consecutive calendar months on a steady day (within
 *     DAY_TOLERANCE days, month ends treated as the same day), weekly means every 7 days (within one day);
 *   - the rhythm must still be live: at most one expected occurrence may be missing on `asOf` (statements arrive
 *     after the payment, so the latest occurrence may not be confirmed yet); two missed occurrences end it.
 * Pure and deterministic: dates are IsoDates, amounts integer paise.
 */
import { stableId } from "@kuber/contracts";

export const MIN_OCCURRENCES = 3;
export const DAY_TOLERANCE = 3;
export const MESSAGE_CHANNELS = ["sms", "notification", "email"] as const;
export type MessageChannel = (typeof MESSAGE_CHANNELS)[number];
export const isMessageChannel = (c: string | null | undefined): c is MessageChannel => !!c && (MESSAGE_CHANNELS as readonly string[]).includes(c);

/** One confirmed message capture, as the ledger and the capture record know it. */
export interface ConfirmedCapture {
  journalId: string; txnDate: string; direction: "in" | "out"; amount: bigint;
  cashAccount: string; counterAccount: string; partyId: string | null;
  /** The payee as the person's message named it (normalised by `payeeKey`), when there was one. */
  payee: string | null; channel: MessageChannel;
}

export interface RecurringProposal {
  proposalId: string; bookId: string; recurrence: "weekly" | "monthly";
  direction: "in" | "out"; amount: string; cashAccount: string; counterAccount: string; partyId: string | null; payee: string;
  /** The first expected date on or after `asOf`: where the forecast assumption starts. */
  nextDate: string;
  /** Monthly: the typical day of the month (the latest occurrence's day; month ends become the last day). */
  day: number | "last" | null;
  occurrences: number; firstDate: string; lastDate: string;
  confidence: "high" | "medium";
  evidence: { journalId: string; txnDate: string; channel: MessageChannel }[];
  description: string;
}

const DAY = 86_400_000;
const ms = (d: string) => Date.parse(`${d}T00:00:00Z`);
const iso = (t: number) => new Date(t).toISOString().slice(0, 10);
const addDays = (d: string, n: number) => iso(ms(d) + n * DAY);
const daysBetween = (a: string, b: string) => Math.round((ms(b) - ms(a)) / DAY);
const ymd = (d: string) => d.split("-").map(Number) as [number, number, number];
const lastDay = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate();
const monthIndex = (d: string) => { const [y, m] = ymd(d); return y * 12 + (m - 1); };
const isMonthEnd = (d: string) => { const [y, m, dd] = ymd(d); return dd === lastDay(y, m); };

/** A payee for grouping: letters and digits only, lower case, single spaces; empty is no payee. */
export function payeeKey(s: string | null | undefined): string | null {
  const k = (s ?? "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  return k.length >= 2 ? k : null;
}

/** The date `months` calendar months after `from`'s month, on `day` (clamped to the month's length). */
export function monthDate(from: string, months: number, day: number | "last") {
  const [y, m] = ymd(from);
  const t = new Date(Date.UTC(y, m - 1 + months, 1));
  const yy = t.getUTCFullYear(), mm = t.getUTCMonth() + 1, last = lastDay(yy, mm);
  const d = day === "last" ? last : Math.min(day, last);
  return `${yy}-${String(mm).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

/** Distance between two days of the month, where every month end is the same day. */
function dayGap(a: string, b: string) {
  if (isMonthEnd(a) && isMonthEnd(b)) return 0;
  const da = isMonthEnd(a) ? 31 : ymd(a)[2], db = isMonthEnd(b) ? 31 : ymd(b)[2];
  return Math.abs(da - db);
}

/** The longest run, ending at the latest occurrence, that keeps the rhythm. */
function monthlyRun(dates: string[]): string[] | null {
  const run = [dates.at(-1)!];
  for (let i = dates.length - 2; i >= 0; i--) {
    const prev = dates[i]!, next = run[0]!;
    if (monthIndex(next) - monthIndex(prev) !== 1) break;
    if (dayGap(prev, dates.at(-1)!) > DAY_TOLERANCE) break;
    run.unshift(prev);
  }
  return run.length >= MIN_OCCURRENCES ? run : null;
}
function weeklyRun(dates: string[]): string[] | null {
  const run = [dates.at(-1)!];
  for (let i = dates.length - 2; i >= 0; i--) {
    const gap = daysBetween(dates[i]!, run[0]!);
    if (gap < 6 || gap > 8) break;
    run.unshift(dates[i]!);
  }
  return run.length >= MIN_OCCURRENCES ? run : null;
}

const rupees = (p: bigint) => {
  const r = p / 100n, f = p % 100n;
  const s = r.toString().replace(/\B(?=(\d{2})+(\d)(?!\d))/g, ",");      // Indian grouping: 12,34,567
  return `₹${s}${f ? `.${f.toString().padStart(2, "0")}` : ""}`;
};

/**
 * Every recurring pattern among `captures` that is still live on `asOf`, strongest evidence first. A group whose
 * entries fall twice in one month (or twice in one week) is not a single standing arrangement and is not proposed.
 */
export function detectRecurring(bookId: string, captures: ConfirmedCapture[], asOf: string): RecurringProposal[] {
  const groups = new Map<string, ConfirmedCapture[]>();
  for (const c of captures) {
    if (c.amount <= 0n) continue;
    const who = c.partyId ? `party:${c.partyId}` : payeeKey(c.payee) ? `payee:${payeeKey(c.payee)}` : null;
    if (!who) continue;
    const key = [c.cashAccount, c.counterAccount, c.direction, c.amount.toString(), who].join("|");
    const g = groups.get(key);
    if (g) g.push(c); else groups.set(key, [c]);
  }
  const out: RecurringProposal[] = [];
  for (const [key, g0] of groups) {
    const g = [...g0].sort((a, b) => a.txnDate.localeCompare(b.txnDate) || a.journalId.localeCompare(b.journalId));
    const dates = g.map((c) => c.txnDate);
    let recurrence: "weekly" | "monthly" | null = null, run: string[] | null = null;
    const months = new Set(dates.map(monthIndex));
    if (months.size === dates.length) { run = monthlyRun(dates); if (run) recurrence = "monthly"; }
    if (!recurrence && new Set(dates).size === dates.length) { run = weeklyRun(dates); if (run) recurrence = "weekly"; }
    if (!recurrence || !run) continue;
    const used = g.slice(g.length - run.length);
    const last = run.at(-1)!;
    const day: number | "last" | null = recurrence === "monthly" ? (isMonthEnd(last) && ymd(last)[2] >= 28 ? "last" : ymd(last)[2]) : null;
    // the next expected date after the latest occurrence, rolled forward to asOf; a rhythm missed by more than the tolerance has stopped
    let next = recurrence === "monthly" ? monthDate(last, 1, day!) : addDays(last, 7);
    if (addDays(next, recurrence === "monthly" ? DAY_TOLERANCE : 1) < asOf) {
      const missed = recurrence === "monthly" ? monthDate(last, 2, day!) : addDays(last, 14);
      if (missed <= asOf) continue;
    }
    for (let k = 2; next < asOf && k < 400; k++) next = recurrence === "monthly" ? monthDate(last, k, day!) : addDays(last, 7 * k);
    const c0 = used[0]!;
    const payee = c0.payee?.trim() || c0.partyId || "payee";
    const exact = recurrence === "weekly" || run.every((d) => dayGap(d, last) === 0);
    out.push({
      proposalId: stableId("cash-recurring-proposal", `${bookId}|${key}`), bookId, recurrence,
      direction: c0.direction, amount: c0.amount.toString(), cashAccount: c0.cashAccount, counterAccount: c0.counterAccount, partyId: c0.partyId, payee,
      nextDate: next, day, occurrences: run.length, firstDate: run[0]!, lastDate: last,
      confidence: run.length >= 6 || exact ? "high" : "medium",
      evidence: used.map((c) => ({ journalId: c.journalId, txnDate: c.txnDate, channel: c.channel })),
      description: `${c0.direction === "out" ? "Pay" : "Receive"} ${rupees(c0.amount)} ${c0.direction === "out" ? "to" : "from"} ${payee} ${recurrence === "monthly" ? "every month" : "every week"} (seen ${run.length} times in confirmed payment messages)`,
    });
  }
  return out.sort((a, b) => b.occurrences - a.occurrences || a.nextDate.localeCompare(b.nextDate) || a.proposalId.localeCompare(b.proposalId));
}
