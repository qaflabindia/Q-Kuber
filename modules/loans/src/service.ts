/**
 * Borrowings (FIN-CASH-06): one stream per book (`<tenant>/loans/<book>`).
 *
 *   Contract     lender, kind (term loan or working capital), sanction and maturity dates, limit, rate (fixed, or floating
 *                with its benchmark and spread), day count, repayment (EMI, equal principal or bullet; instalments and
 *                frequency), security (the charge and the assets it covers) and covenants with their contractual definition,
 *                test frequency, cure period and owner. Rate resets are dated, with the reason.
 *   Ledger       every line of a loan carries the dimension loan=<id>: principal on Term loans (non-current) and Current
 *                maturities of long-term borrowings, or Working capital loans; interest accrued on Interest accrued on
 *                borrowings; the cost on Interest and finance charges; upfront fees on Unamortised borrowing costs (netted
 *                with borrowings, amortised over the loan's life).
 *   Roll-forward opening principal + drawdowns − principal repaid = closing principal, from the ledger, journal by journal;
 *                interest is separate (accrued, paid, outstanding). Reclassification to current maturities moves nothing.
 *   Covenants    each due test date is tested on its contractual metric (DSCR, interest cover, debt to equity, net worth,
 *                or a certified KPI); the value, threshold and headroom are kept; a breach opens an owned action due at the
 *                end of the cure period, which is closed only as cured or waived (with the lender's letter).
 */
import type { TransactionSql } from "postgres";
import { divRound, stableId, type Account, type Envelope, type EventData } from "@kuber/contracts";
import type { EventStore, ModuleGuard } from "@kuber/eventstore";
import type { BookState, GeneralLedger } from "@kuber/gl";
import { addDays, addMonths, currentPortion, dueDates, rateOn, schedule, type Loan, type RateReset } from "./schedule.ts";

export class LoanError extends Error {
  constructor(public code: string, message: string, public status = 409) { super(message); }
}
export const loansStream = (tenant: string, book: string) => `${tenant}/loans/${book}`;
export const LOAN_DIM = "loan";
export const TERM = "TERMLOANS", CURRENT = "LOANCURR", WORKING = "WCLOANS", ACCRUED = "LOANINT", COST = "LOANCOST", FEES = "LOANFEES";
export const PRINCIPAL_ACCOUNTS = [TERM, CURRENT, WORKING];
const acct = (accountId: string, name: string, nature: Account["nature"], taxonomyTag: string): Account =>
  ({ accountId, name, nature, taxonomyTag, isGroupAccount: false, isContra: false, isControl: false, isCashLike: false, requiredDims: [] });
export const LOAN_ACCOUNTS: Record<string, Account> = {
  [TERM]: acct(TERM, "Term loans", "liability", "BS.long_term_borrowings"),
  [CURRENT]: acct(CURRENT, "Current maturities of long-term borrowings", "liability", "BS.short_term_borrowings"),
  [WORKING]: acct(WORKING, "Working capital loans", "liability", "BS.short_term_borrowings"),
  [ACCRUED]: acct(ACCRUED, "Interest accrued on borrowings", "liability", "BS.other_current_liabilities"),
  [COST]: acct(COST, "Interest and finance charges on borrowings", "expense", "PL.finance_costs"),
  [FEES]: acct(FEES, "Unamortised borrowing costs", "liability", "BS.long_term_borrowings"),
};

type Movement = EventData<"LoanMovementRecorded"> & { by: string };
type Test = EventData<"CovenantTested"> & { by: string };
type Action = EventData<"CovenantActionSet"> & { by: string };
export interface LoansState { version: number; loans: Map<string, Loan>; resets: Map<string, RateReset[]>; movements: Movement[]; tests: Test[]; actions: Map<string, Action> }
const empty = (): LoansState => ({ version: 0, loans: new Map(), resets: new Map(), movements: [], tests: [], actions: new Map() });

function evolve(s: LoansState, e: Envelope): LoansState {
  const n = { ...s, version: e.streamVersion }, by = e.meta.principal;
  switch (e.type) {
    case "LoanSet": { const { bookId: _b, ...d } = e.data as EventData<"LoanSet">; n.loans = new Map(s.loans).set(d.loanId, d); break; }
    case "LoanRateReset": { const d = e.data as EventData<"LoanRateReset">; n.resets = new Map(s.resets).set(d.loanId, [...(s.resets.get(d.loanId) ?? []), { from: d.from, annual: d.annual, reason: d.reason }]); break; }
    case "LoanMovementRecorded": n.movements = [...s.movements, { ...(e.data as EventData<"LoanMovementRecorded">), by }]; break;
    case "CovenantTested": n.tests = [...s.tests, { ...(e.data as EventData<"CovenantTested">), by }]; break;
    case "CovenantActionSet": { const d = e.data as EventData<"CovenantActionSet">; n.actions = new Map(s.actions).set(d.actionId, { ...d, by }); break; }
  }
  return n;
}
export async function loansState(store: EventStore, tenant: string, book: string, tx?: TransactionSql) {
  return (await store.readStream(tenant, loansStream(tenant, book), 0, tx)).reduce(evolve, empty());
}

// ---------------------------------------------------------------- from the ledger
const loanOf = (l: { dimensions?: Record<string, string> }) => l.dimensions?.[LOAN_DIM] ?? null;
/** Principal owed (positive) on a loan at the end of `asOf`. */
export function principalOf(gl: BookState, loanId: string, asOf: string, accounts = PRINCIPAL_ACCOUNTS) {
  let v = 0n;
  for (const j of gl.journals.values()) if (j.txnDate <= asOf) for (const l of j.lines) if (accounts.includes(l.accountId) && loanOf(l) === loanId) v -= BigInt(l.amount);
  return v;
}
/** Net principal change per journal (positive: more owed), oldest first. */
export function principalMoves(gl: BookState, loanId: string) {
  const out: { journalId: string; date: string; amount: bigint }[] = [];
  for (const [journalId, j] of gl.journals) {
    let v = 0n, touched = false;
    for (const l of j.lines) if (PRINCIPAL_ACCOUNTS.includes(l.accountId) && loanOf(l) === loanId) { v -= BigInt(l.amount); touched = true; }
    if (touched) out.push({ journalId, date: j.txnDate, amount: v });
  }
  return out.sort((a, b) => a.date.localeCompare(b.date));
}
const balanceOn = (gl: BookState, accountId: string, loanId: string, asOf: string) => principalOf(gl, loanId, asOf, [accountId]);

/** Opening principal + drawdowns − repayments = closing, for [from, to]; interest separately. */
export function rollForward(gl: BookState, st: LoansState, loanId: string, from: string, to: string) {
  const opening = principalOf(gl, loanId, addDays(from, -1)), closing = principalOf(gl, loanId, to);
  let drawdowns = 0n, repayments = 0n;
  for (const m of principalMoves(gl, loanId)) if (m.date >= from && m.date <= to) { if (m.amount > 0n) drawdowns += m.amount; else repayments -= m.amount; }
  const mv = st.movements.filter((m) => m.loanId === loanId && m.date >= from && m.date <= to);
  const sum = (k: Movement["kind"], f: "interest" | "fee") => mv.filter((m) => m.kind === k).reduce((t, m) => t + BigInt(m[f]), 0n);
  return {
    opening: opening.toString(), drawdowns: drawdowns.toString(), repayments: repayments.toString(), closing: closing.toString(), ties: opening + drawdowns - repayments === closing,
    interestAccrued: sum("interest", "interest").toString(), feesAmortised: sum("interest", "fee").toString(), interestPaid: sum("repayment", "interest").toString(),
    interestOutstanding: balanceOn(gl, ACCRUED, loanId, to).toString(),
    current: balanceOn(gl, CURRENT, loanId, to).toString(), nonCurrent: (balanceOn(gl, TERM, loanId, to) + balanceOn(gl, WORKING, loanId, to)).toString(),
    unamortisedFees: (-balanceOn(gl, FEES, loanId, to)).toString(),
  };
}

// ---------------------------------------------------------------- covenant metrics
const RATIO = 10_000n;
const ratio = (a: bigint, b: bigint) => { if (b === 0n) return null; const q = divRound(a * RATIO, b), n = q < 0n ? -q : q; return `${q < 0n ? "-" : ""}${n / RATIO}.${String(n % RATIO).padStart(4, "0")}`; };
const rupees = (p: bigint) => `${p < 0n ? "-" : ""}${(p < 0n ? -p : p) / 100n}.${String((p < 0n ? -p : p) % 100n).padStart(2, "0")}`;
export const METRICS: Record<string, string> = {
  dscr: "Debt service coverage: (profit after tax + depreciation + finance costs) ÷ (principal repaid + finance costs), trailing twelve months",
  interest_cover: "Interest cover: (profit before tax + finance costs) ÷ finance costs, trailing twelve months",
  debt_equity: "Debt to equity: borrowings ÷ net worth (equity and retained profit), on the test date",
  net_worth: "Net worth in rupees (equity and retained profit), on the test date",
};
/** A metric's value on a test date, from the ledger (built-in metrics) or the injected KPI reader (kpi:<id>). */
export async function metricValue(gl: BookState, st: LoansState, metric: string, testDate: string, kpi?: (id: string, from: string, to: string) => Promise<string | null>):
  Promise<{ value: string | null; detail: string }> {
  const from = addDays(addMonths(testDate, -12), 1);
  if (metric.startsWith("kpi:")) {
    const v = kpi ? await kpi(metric.slice(4), from, testDate) : null;
    return { value: v, detail: v === null ? `${metric.slice(4)} is not available for ${from} to ${testDate}` : `${metric.slice(4)} for ${from} to ${testDate} (certified metric)` };
  }
  const tag = (id: string) => gl.accounts.get(id)?.taxonomyTag ?? "";
  const nature = (id: string) => gl.accounts.get(id)?.nature ?? "";
  let pat = 0n, finance = 0n, dep = 0n, tax = 0n, borrowings = 0n, worth = 0n;
  for (const j of gl.journals.values()) {
    const inWindow = j.txnDate >= from && j.txnDate <= testDate && j.voucherType !== "closing", toDate = j.txnDate <= testDate;
    for (const l of j.lines) {
      const v = BigInt(l.amount), n = nature(l.accountId), t = tag(l.accountId);
      if (inWindow && (n === "income" || n === "expense")) {
        pat -= v;
        if (t === "PL.finance_costs") finance += v;
        if (t === "PL.depreciation") dep += v;
        if (t === "PL.tax") tax += v;
      }
      if (toDate) {
        if (/^BS\.(long_term_borrowings|short_term_borrowings|borrowings)$/.test(t)) borrowings -= v;
        if (n === "equity" || n === "income" || n === "expense") worth -= v;
      }
    }
  }
  const repaid = st.movements.filter((m) => m.kind === "repayment" && m.date >= from && m.date <= testDate).reduce((s, m) => s + BigInt(m.principal), 0n);
  switch (metric) {
    case "dscr": return { value: ratio(pat + dep + finance, repaid + finance), detail: `(${rupees(pat)} + ${rupees(dep)} + ${rupees(finance)}) ÷ (${rupees(repaid)} + ${rupees(finance)}), ${from} to ${testDate}` };
    case "interest_cover": return { value: ratio(pat + tax + finance, finance), detail: `(${rupees(pat + tax)} + ${rupees(finance)}) ÷ ${rupees(finance)}, ${from} to ${testDate}` };
    case "debt_equity": return { value: ratio(borrowings, worth), detail: `${rupees(borrowings)} ÷ ${rupees(worth)} on ${testDate}` };
    case "net_worth": return { value: rupees(worth), detail: `equity and retained profit on ${testDate}` };
    default: return { value: null, detail: `unknown metric ${metric}: use ${Object.keys(METRICS).join(", ")} or kpi:<metric id>` };
  }
}
const decimal = (x: string) => { const [w, f = ""] = x.replace("-", "").split("."); const v = BigInt(w!) * 1_000_000n + BigInt(f.padEnd(6, "0").slice(0, 6)); return x.startsWith("-") ? -v : v; };
export function judge(value: string | null, comparator: "gte" | "lte", threshold: string) {
  if (value === null) return { met: null, headroom: null };
  const v = decimal(value), t = decimal(threshold), h = comparator === "gte" ? v - t : t - v;
  const abs = h < 0n ? -h : h;
  return { met: h >= 0n, headroom: `${h < 0n ? "-" : ""}${abs / 1_000_000n}.${String(abs % 1_000_000n).padStart(6, "0").slice(0, 4)}` };
}
/** Test dates of a covenant up to `asOf` not yet tested. */
export function dueTests(st: LoansState, loan: Loan, asOf: string) {
  const out: { covenant: Loan["covenants"][number]; testDate: string }[] = [];
  for (const c of loan.covenants) {
    for (let k = 0, d = c.firstTest; d <= asOf && d <= addMonths(loan.maturityDate, 12) && k < 600; k++, d = addMonths(c.firstTest, k * c.everyMonths)) {
      if (!st.tests.some((t) => t.loanId === loan.loanId && t.covenantId === c.covenantId && t.testDate === d)) out.push({ covenant: c, testDate: d });
    }
  }
  return out.sort((a, b) => a.testDate.localeCompare(b.testDate));
}

export interface LoansDeps { store: EventStore; gl: GeneralLedger; guard: ModuleGuard; clock: () => string;
  /** A certified KPI's value for a period (kpi:<id> covenants), from the reporting module. */
  kpi?: (tenant: string, book: string, id: string, from: string, to: string) => Promise<string | null> }

const LoanInput = (l: Loan) => {
  if (l.maturityDate <= l.sanctionDate) throw new LoanError("bad_loan", "the maturity date is after the sanction date", 400);
  if (l.repayment.firstDue <= l.sanctionDate) throw new LoanError("bad_loan", "the first instalment falls after the sanction date", 400);
  const last = dueDates(l).at(-1)!;
  if (last > l.maturityDate) throw new LoanError("bad_loan", `the last instalment (${last}) falls after the maturity date (${l.maturityDate})`, 400);
  if (BigInt(l.limit) <= 0n) throw new LoanError("bad_loan", "the sanctioned limit is positive", 400);
  if (new Set(l.covenants.map((c) => c.covenantId)).size !== l.covenants.length) throw new LoanError("bad_loan", "each covenant has its own id", 400);
  for (const c of l.covenants) if (!METRICS[c.metric] && !c.metric.startsWith("kpi:")) throw new LoanError("bad_loan", `covenant ${c.name}: unknown metric ${c.metric}; use ${Object.keys(METRICS).join(", ")} or kpi:<metric id>`, 400);
  for (const c of l.covenants) if (/^(agent|system):/.test(c.owner)) throw new LoanError("bad_loan", `covenant ${c.name}: a person owns the action on a breach`, 400);
};

export class LoansService {
  constructor(private d: LoansDeps) {}
  state(tenant: string, book: string, tx?: TransactionSql) { return loansState(this.d.store, tenant, book, tx); }
  private async run(tenant: string, book: string, principal: string, action: string, decide: (s: LoansState) => Promise<{ type: string; data: unknown }[]> | { type: string; data: unknown }[], tx?: TransactionSql) {
    const go = async (t: TransactionSql) => {
      await this.d.guard.permit(tenant, principal, action, { book }, t);
      const stream = loansStream(tenant, book);
      await t`SELECT pg_advisory_xact_lock(hashtextextended(${stream}, 0))`;
      const s = await this.state(tenant, book, t);
      const events = await decide(s);
      if (!events.length) return s;
      const written = await this.d.store.append("loans", tenant, { streamId: stream, expected: s.version, events: events as never }, { principal }, t);
      return written.reduce(evolve, s);
    };
    return tx ? go(tx) : this.d.store.tenantTx(tenant, go);
  }

  /** The contract (new, or amended: an amendment keeps the id; the limit cannot fall below what is drawn). */
  async setLoan(tenant: string, book: string, principal: string, l: Omit<Loan, "loanId" | "closedOn" | "covenants"> & { loanId?: string; closedOn?: string | null;
    covenants: (Omit<Loan["covenants"][number], "covenantId"> & { covenantId?: string })[] }) {
    const loanId = l.loanId ?? stableId("loan", `${tenant}/${book}/${l.lender}/${l.reference ?? l.sanctionDate}`);
    const loan: Loan = { ...l, loanId, closedOn: l.closedOn ?? null, covenants: l.covenants.map((c) => ({ ...c, covenantId: c.covenantId ?? stableId("covenant", `${loanId}/${c.name}`) })) };
    LoanInput(loan);
    const gl = await this.d.gl.state(tenant, book);
    if (!gl.exists) throw new LoanError("no_book", `book ${book} does not exist`, 404);
    const drawn = principalOf(gl, loanId, "9999-12-31");
    if (drawn > BigInt(loan.limit) && loan.kind === "working_capital") throw new LoanError("below_drawn", `the limit is below what is drawn (${rupees(drawn)})`);
    if (loan.closedOn && drawn !== 0n) throw new LoanError("not_repaid", `the loan still has ${rupees(drawn)} outstanding; it is closed only when repaid`);
    const s = await this.run(tenant, book, principal, "loans.manage", () => [{ type: "LoanSet", data: { ...loan, bookId: book } }]);
    return s.loans.get(loanId)!;
  }

  /** A floating-rate reset (or a renegotiated fixed rate), dated, with the lender's notice as the reason. */
  async resetRate(tenant: string, book: string, principal: string, r: { loanId: string; from: string; annual: string; reason: string }) {
    return this.run(tenant, book, principal, "loans.manage", (s) => {
      const l = s.loans.get(r.loanId);
      if (!l) throw new LoanError("no_loan", `no loan ${r.loanId}`, 404);
      if (r.from < l.sanctionDate) throw new LoanError("bad_reset", "a reset takes effect on or after the sanction date", 400);
      const accrued = s.movements.filter((m) => m.loanId === r.loanId && m.kind === "interest").reduce((t, m) => (m.through && m.through > t ? m.through : t), "");
      if (accrued && r.from <= accrued) throw new LoanError("accrued", `interest is already accrued through ${accrued}; a reset takes effect after it (reverse the accrual first)`);
      return [{ type: "LoanRateReset", data: { ...r, bookId: book } }];
    });
  }

  /** Close a breach action: cured (the covenant is met again, or the shortfall made good) or waived (the lender's letter). */
  async resolveAction(tenant: string, book: string, principal: string, a: { actionId: string; status: "cured" | "waived"; note: string }) {
    return this.run(tenant, book, principal, "loans.manage", (s) => {
      const x = s.actions.get(a.actionId);
      if (!x) throw new LoanError("no_action", `no covenant action ${a.actionId}`, 404);
      if (x.status !== "open") throw new LoanError("closed", `the action is already ${x.status}`);
      if (a.note.trim().length < 3) throw new LoanError("bad_note", "say how it was cured, or cite the lender's waiver", 400);
      const { by: _by, ...rest } = x;
      return [{ type: "CovenantActionSet", data: { ...rest, status: a.status, note: a.note } }];
    });
  }

  /** Ops extension: movements, covenant tests and the actions they open, in the same commit as their journal. */
  async record(tx: TransactionSql, ctx: { tenant: string; book: string; principal: string; planId: string }, kind: string, p: Record<string, unknown>) {
    await this.run(ctx.tenant, ctx.book, ctx.principal, "read", (st) => {
      if (kind === "movement") return st.movements.some((m) => m.movementId === p.movementId) ? [] : [{ type: "LoanMovementRecorded", data: { ...p, bookId: ctx.book, planId: ctx.planId } }];
      if (kind === "tests") {
        const out: { type: string; data: unknown }[] = [];
        for (const t of p.tests as (EventData<"CovenantTested"> & { action: Omit<EventData<"CovenantActionSet">, "bookId"> | null })[]) {
          if (st.tests.some((x) => x.testId === t.testId)) continue;
          const { action, ...test } = t;
          out.push({ type: "CovenantTested", data: { ...test, bookId: ctx.book } });
          if (action) out.push({ type: "CovenantActionSet", data: { ...action, bookId: ctx.book } });
        }
        return out;
      }
      throw new LoanError("bad_ext", `unknown loans action ${kind}`);
    }, tx);
    return kind === "movement" ? `Loan ${String(p.loanId)}: ${String(p.kind)} recorded` : `Covenant tests recorded`;
  }

  /** Every loan with its roll-forward for [from, to], its split, schedule, covenants, tests and actions. */
  async view(tenant: string, book: string, principal: string, from: string, to: string) {
    await this.d.guard.permit(tenant, principal, "read", { book });
    const [st, gl] = await Promise.all([this.state(tenant, book), this.d.gl.state(tenant, book)]);
    const loans = [...st.loans.values()].map((l) => {
      const resets = st.resets.get(l.loanId) ?? [];
      const rf = rollForward(gl, st, l.loanId, from, to);
      const rows = schedule(l, resets, BigInt(rf.closing), to);
      const lastAccrual = st.movements.filter((m) => m.loanId === l.loanId && m.kind === "interest").reduce((t, m) => (m.through && m.through > t ? m.through : t), "") || null;
      return { ...l, resets, rateNow: rateOn(l, resets, to), rollForward: rf, schedule: rows.slice(0, 24), scheduleCount: rows.length,
        dueWithinYear: currentPortion(rows, to).toString(), lastAccrual, undrawn: l.kind === "working_capital" ? (BigInt(l.limit) - BigInt(rf.closing)).toString() : null,
        testsDue: dueTests(st, l, to).map((x) => ({ covenantId: x.covenant.covenantId, name: x.covenant.name, testDate: x.testDate })),
        tests: st.tests.filter((t) => t.loanId === l.loanId).slice(-24).reverse() };
    });
    const sum = (k: keyof ReturnType<typeof rollForward>) => loans.reduce((t, l) => t + BigInt(l.rollForward[k] as string), 0n).toString();
    return { from, to, loans, actions: [...st.actions.values()].sort((a, b) => a.due.localeCompare(b.due)).map((a) => ({ ...a, overdue: a.status === "open" && a.due < to })),
      totals: { opening: sum("opening"), drawdowns: sum("drawdowns"), repayments: sum("repayments"), closing: sum("closing"), interestAccrued: sum("interestAccrued"), interestPaid: sum("interestPaid"),
        current: sum("current"), nonCurrent: sum("nonCurrent") }, metrics: METRICS };
  }
  kpi(tenant: string, book: string) { return this.d.kpi ? (id: string, from: string, to: string) => this.d.kpi!(tenant, book, id, from, to) : undefined; }
}
