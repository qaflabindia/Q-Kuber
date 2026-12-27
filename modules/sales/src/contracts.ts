/**
 * Revenue contracts (FIN-REV-01/02; Ind AS 115 / IFRS 15, simplified; laksh 15 November 2026).
 *
 * Billing and earning are separate. An invoice issued under a contract credits the contract liability (deferred revenue),
 * never revenue. Revenue is recognised by the period operation recognise_contract_revenue, obligation by obligation:
 *
 *   point_in_time   the whole price, once delivery or acceptance evidence dated on or before the date is recorded
 *   straight_line   equal monthly amounts over the obligation's service period (a part month by its share of days)
 *   milestone       each milestone's amount, once its evidence is recorded
 *
 * The accounting owner chooses the basis per obligation when defining the contract and says why; a second person approves
 * it before any revenue is recognised from it. Percentage-of-completion (input methods) is not supported.
 *
 * Per contract the books then hold one net position (IFRS 15.105): billed beyond what is earned is a contract liability;
 * earned beyond what is billed is a contract asset (unbilled revenue). Each recognition moves both to that position, so an
 * invoice that lands on a contract with an asset is netted at the next recognition.
 *
 * An approved contract or order alone produces no revenue: with no time elapsed and no evidence, nothing is earned; an
 * obligation whose date has passed without evidence goes to review instead of being assumed.
 */
import type { EventData } from "@kuber/contracts";
import type { BookState } from "@kuber/gl";

export const CONTRACT_DIM = "contract", OBLIGATION_DIM = "obligation";
export const CONTRACT_LIABILITY = "CONTRACTLIAB", CONTRACT_ASSET = "CONTRACTASSET";

export type ContractData = EventData<"SalesContractDefined">;
export type Evidence = EventData<"SalesPerformanceRecorded"> & { by: string };
export interface Contract extends ContractData {
  by: string; definedAt: string; approvedBy: string | null; approvedAt: string | null; approvalNote: string | null;
  evidence: Evidence[]; recognitions: (EventData<"SalesRevenueRecognised"> & { by: string })[];
}

const day = (iso: string) => Date.parse(`${iso}T00:00:00Z`) / 86_400_000;
const daysIn = (y: number, m: number) => new Date(Date.UTC(y, m + 1, 0)).getUTCDate();

/**
 * Weight of the service period [start, end] covered by `asOf`, in month units scaled by 10^6: each calendar month the
 * period touches weighs (days covered in that month) / (days in that month). Returns [elapsed, total].
 */
export function monthWeights(start: string, end: string, asOf: string): [bigint, bigint] {
  const SCALE = 1_000_000n;
  let total = 0n, elapsed = 0n;
  let y = Number(start.slice(0, 4)), m = Number(start.slice(5, 7)) - 1;
  for (let guard = 0; guard < 1200; guard++) {
    const first = `${y}-${String(m + 1).padStart(2, "0")}-01`, dim = daysIn(y, m);
    const last = `${y}-${String(m + 1).padStart(2, "0")}-${String(dim).padStart(2, "0")}`;
    if (first > end) break;
    const from = start > first ? start : first, to = end < last ? end : last;
    const covered = BigInt(day(to) - day(from) + 1);
    total += (covered * SCALE) / BigInt(dim);
    if (asOf >= from) {
      const upTo = asOf < to ? asOf : to;
      elapsed += (BigInt(day(upTo) - day(from) + 1) * SCALE) / BigInt(dim);
    }
    m += 1; if (m === 12) { m = 0; y += 1; }
  }
  return [elapsed, total];
}

export interface ObligationEarning {
  obligationId: string; description: string; basis: string; price: bigint; earned: bigint; recognised: bigint; delta: bigint;
  /** Why it is earned (or not): the evidence or the months elapsed. */
  basisText: string;
  /** The obligation's date has passed but no evidence supports it: a person reviews it; nothing is assumed. */
  review: string | null;
}

/** What each obligation of a contract has earned by `asOf`, and what is recognised so far. */
export function earnings(c: Contract, asOf: string): ObligationEarning[] {
  return c.obligations.map((o) => {
    const price = BigInt(o.price);
    const recognised = c.recognitions.reduce((t, r) => t + BigInt(r.byObligation.find((x) => x.obligationId === o.obligationId)?.amount ?? "0"), 0n);
    const ev = c.evidence.filter((e) => e.obligationId === o.obligationId && e.date <= asOf);
    let earned = 0n, basisText = "", review: string | null = null;
    if (o.basis === "point_in_time") {
      const proof = ev.find((e) => e.kind === "delivery" || e.kind === "acceptance");
      earned = proof ? price : 0n;
      basisText = proof ? `${proof.kind} on ${proof.date}: ${proof.evidence}` : "no delivery or acceptance evidence yet";
      const due = o.end ?? c.end;
      if (!proof && asOf >= due) review = `due by ${due} and no delivery or acceptance evidence is recorded`;
    } else if (o.basis === "straight_line") {
      const s = o.start ?? c.start, e = o.end ?? c.end;
      const [el, tot] = monthWeights(s, e, asOf);
      earned = tot > 0n ? (asOf >= e ? price : (price * el) / tot) : 0n;
      basisText = `${fmtMonths(el)} of ${fmtMonths(tot)} months of ${s} to ${e}`;
    } else {
      for (const ms of o.milestones) {
        const proof = ev.find((x) => x.kind === "milestone" && x.milestoneId === ms.milestoneId);
        if (proof) earned += BigInt(ms.amount);
      }
      const done = o.milestones.filter((ms) => ev.some((x) => x.milestoneId === ms.milestoneId));
      basisText = `${done.length} of ${o.milestones.length} milestones evidenced${done.length ? `: ${done.map((d) => d.description).join(", ")}` : ""}`;
      const due = o.end ?? c.end;
      if (done.length < o.milestones.length && asOf >= due) review = `due by ${due} and ${o.milestones.length - done.length} milestone(s) have no evidence`;
    }
    return { obligationId: o.obligationId, description: o.description, basis: o.basis, price, earned, recognised, delta: earned - recognised, basisText, review };
  });
}
const fmtMonths = (w: bigint) => { const whole = w / 1_000_000n, frac = (w % 1_000_000n) / 10_000n; return frac ? `${whole}.${String(frac).padStart(2, "0")}` : String(whole); };

/**
 * The contract's position in the books: the contract liability and asset balances carrying its id, what was recognised
 * (revenue lines carrying its id) and so what was billed (liability − asset + recognised).
 */
export function position(gl: BookState, contractId: string) {
  let liability = 0n, asset = 0n, recognised = 0n;
  for (const j of gl.journals.values()) for (const l of j.lines) {
    if (l.dimensions?.[CONTRACT_DIM] !== contractId) continue;
    const v = BigInt(l.amount);
    if (l.accountId === CONTRACT_LIABILITY) liability -= v;
    else if (l.accountId === CONTRACT_ASSET) asset += v;
    else if (l.dimensions?.[OBLIGATION_DIM]) recognised -= v;
  }
  return { liability, asset, recognised, billed: liability - asset + recognised };
}
