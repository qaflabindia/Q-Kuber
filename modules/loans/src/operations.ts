/**
 * Borrowing operations (FIN-CASH-06), registered with the ops service by the cell. Each is approved by a person other
 * than its preparer and records itself in the loans stream in the same commit as its journal.
 *
 *   draw_loan                     money received from the lender: Dr bank, Cr the loan's principal; never above the limit
 *   accrue_loan_interest          interest on each day's principal at the rate in force, by the day count, since the last
 *                                 accrual (Dr finance charges, Cr interest accrued); upfront fees amortised over the life
 *   repay_loan                    an instalment or prepayment: principal (current maturities first), interest accrued (any
 *                                 excess over the accrual is a cost of the day), Cr bank; defaults from the schedule
 *   pay_loan_fee                  an upfront fee (processing, documentation): Dr unamortised borrowing costs, Cr bank
 *   reclassify_current_maturities principal falling due within twelve months moved to current maturities (or back)
 *   test_covenants                every due covenant test on its contractual metric; a breach opens an owned action
 */
import { z } from "zod";
import { Id, IsoDate, parseAmount, stableId, type Line } from "@kuber/contracts";
import { validateJournal, type BookState } from "@kuber/gl";
import { OpsError, type Action, type Check, type Draft, type ExtensionHandler, type OpContext, type OpDef } from "@kuber/ops";
import { accrue, addDays, currentPortion, daysBetween, schedule, unamortisedFees, type Flow, type Loan } from "./schedule.ts";
import { ACCRUED, COST, CURRENT, FEES, LOAN_ACCOUNTS, LOAN_DIM, LoanError, TERM, WORKING, dueTests, judge, metricValue, principalMoves, principalOf, type LoansService, type LoansState } from "./service.ts";

export const LOANS_EXT = "loans";
const rs = (v: bigint) => { const n = v < 0n ? -v : v; return `${v < 0n ? "-" : ""}₹${(n / 100n).toLocaleString("en-IN")}.${String(n % 100n).padStart(2, "0")}`; };
const Rupees = z.union([z.string(), z.number()]).transform((v, c) => {
  try { const p = parseAmount(String(v)); if (p < 0n) throw new Error(); return p; } catch { c.addIssue({ code: "custom", message: `not an amount: ${v}` }); return z.NEVER; }
});
const jid = (ctx: OpContext, seed: string) => stableId("ops-journal", `${ctx.tenant}/${ctx.book}/${ctx.state.seq}/${seed}`);
const postJ = (journalId: string, txnDate: string, narration: string, lines: Line[]): Action =>
  ({ type: "gl", command: { kind: "PostJournal", journalId, txnDate, narration, voucherType: "journal", lines, autonomy: "human", entry: "manual" } });
function withAccounts(s: BookState, ids: string[]) {
  const add = [...new Set(ids)].filter((id) => !s.accounts.has(id) && LOAN_ACCOUNTS[id]);
  if (!add.length) return { state: s, actions: [] as Action[] };
  const accounts = new Map(s.accounts);
  for (const id of add) accounts.set(id, LOAN_ACCOUNTS[id]!);
  return { state: { ...s, accounts }, actions: add.map((id) => ({ type: "gl", command: { kind: "AddAccount", account: LOAN_ACCOUNTS[id]! } }) as Action) };
}
function validates(s: BookState, date: string, lines: Line[], checks: Check[]) {
  try { validateJournal(s, date, lines, "owner:approver"); checks.push({ label: "Ledger rules satisfied", ok: true, blocking: true }); }
  catch (e) { checks.push({ label: "Ledger rules satisfied", ok: false, blocking: true, detail: e instanceof Error ? e.message : String(e) }); }
}
const blocked = (c: Check[]) => c.some((x) => x.blocking && !x.ok);
const links: [string, string][] = [["Borrowings", "/loans"]];
const L = (accountId: string, amount: bigint, loanId: string): Line => ({ accountId, amount: amount.toString(), dimensions: { [LOAN_DIM]: loanId } });
const bank = (accountId: string, amount: bigint): Line => ({ accountId, amount: amount.toString(), dimensions: {} });
const lastAccrual = (st: LoansState, loanId: string) => st.movements.filter((m) => m.loanId === loanId && m.kind === "interest").reduce<string | null>((t, m) => (m.through && (!t || m.through > t) ? m.through : t), null);
const bal = (gl: BookState, accountId: string, loanId: string, asOf: string) => principalOf(gl, loanId, asOf, [accountId]);

async function loanOf(svc: LoansService, ctx: OpContext, loanId: string) {
  const st = await svc.state(ctx.tenant, ctx.book);
  const l = st.loans.get(loanId);
  if (!l) throw new OpsError("no_loan", `no loan ${loanId}`, 404);
  return { st, l, resets: st.resets.get(loanId) ?? [] };
}
function bankCheck(s: BookState, id: string, checks: Check[]) {
  const a = s.accounts.get(id);
  checks.push({ label: "Paid through a bank or cash account", ok: !!a && a.nature === "asset" && !!a.isCashLike, blocking: true, detail: a ? a.name : `no account ${id}` });
}

export function loanOperations(svc: LoansService): OpDef<any>[] {
  const DrawInput = z.object({ loanId: Id, amount: Rupees, date: IsoDate.optional(), bankAccountId: Id.describe("the bank account the money arrived in") });
  const draw: OpDef<z.infer<typeof DrawInput>> = {
    name: "draw_loan", title: "Record a loan drawdown", kind: "write", gate: "policy",
    personChecker: "a drawdown is approved by a person other than its preparer",
    description: "Record money received from a lender under a sanctioned loan: Dr the bank account, Cr the loan's principal (term loans, or working capital loans). A term loan is never drawn beyond its sanctioned limit in total; a working capital loan never beyond its limit outstanding. Approved by a person other than the preparer.",
    input: DrawInput,
    async plan(ctx, i): Promise<Draft> {
      const { st: _s, l } = await loanOf(svc, ctx, i.loanId), checks: Check[] = [], date = i.date ?? ctx.today;
      const moves = principalMoves(ctx.state, l.loanId), out = principalOf(ctx.state, l.loanId, date);
      const used = l.kind === "term_loan" ? moves.filter((m) => m.amount > 0n).reduce((t, m) => t + m.amount, 0n) : out;
      checks.push({ label: "A positive amount", ok: i.amount > 0n, blocking: true });
      checks.push({ label: "Within the sanctioned limit", ok: used + i.amount <= BigInt(l.limit), blocking: true, detail: `${rs(used)} ${l.kind === "term_loan" ? "drawn so far" : "outstanding"} of ${rs(BigInt(l.limit))}` });
      checks.push({ label: "Within the loan's life and open", ok: date >= l.sanctionDate && date <= l.maturityDate && !l.closedOn, blocking: true, detail: `${l.sanctionDate} to ${l.maturityDate}` });
      bankCheck(ctx.state, i.bankAccountId, checks);
      const principal = l.kind === "term_loan" ? TERM : WORKING, journalId = jid(ctx, `draw/${l.loanId}/${i.amount}`);
      const lines = [bank(i.bankAccountId, i.amount), L(principal, -i.amount, l.loanId)];
      const { state, actions } = withAccounts(ctx.state, [principal]);
      validates(state, date, lines, checks);
      return { title: `Draw ${rs(i.amount)} from ${l.lender}`, summary: `${l.reference ?? l.loanId}: ${rs(out)} outstanding before, ${rs(out + i.amount)} after`, checks, amountPaise: i.amount,
        actions: blocked(checks) ? [] : [...actions, postJ(journalId, date, `Loan drawdown: ${l.lender}${l.reference ? ` ${l.reference}` : ""}`, lines),
          { type: "ext", module: LOANS_EXT, kind: "movement", payload: { movementId: journalId, journalId, loanId: l.loanId, kind: "drawdown", date, principal: i.amount.toString(), interest: "0", fee: "0", through: null } }],
        data: { journalId, outstanding: (out + i.amount).toString() }, links };
    },
  };

  const AccrueInput = z.object({ loanId: Id.optional().describe("one loan; every open loan when omitted"), through: IsoDate.optional().describe("accrue up to and including this date (default today)") });
  const accrueOp: OpDef<z.infer<typeof AccrueInput>> = {
    name: "accrue_loan_interest", title: "Accrue interest on borrowings", kind: "write", gate: "policy",
    personChecker: "an interest accrual is approved by a person other than its preparer",
    description: "Accrue interest on each loan since its last accrual: each day's closing principal at the rate in force that day (resets included), by the contract's day count; and amortise upfront fees (a term loan by the effective interest method, a working-capital facility straight-line over its period). Dr interest and finance charges, Cr interest accrued (and unamortised borrowing costs). Approved by a person other than the preparer.",
    input: AccrueInput,
    async plan(ctx, i): Promise<Draft> {
      const st = await svc.state(ctx.tenant, ctx.book), through = i.through ?? ctx.today, checks: Check[] = [];
      const loans = [...st.loans.values()].filter((l) => (i.loanId ? l.loanId === i.loanId : !l.closedOn));
      if (i.loanId && !loans.length) throw new OpsError("no_loan", `no loan ${i.loanId}`, 404);
      const journalId = jid(ctx, `accrue/${i.loanId ?? "all"}/${through}`), lines: Line[] = [], ext: Action[] = [], rows: string[][] = [];
      let total = 0n;
      for (const l of loans) {
        const moves = principalMoves(ctx.state, l.loanId);
        if (!moves.length) continue;
        const from = lastAccrual(st, l.loanId) ?? addDays(moves[0]!.date, -1);
        if (through <= from) { rows.push([l.lender, `accrued through ${from}`, "", ""]); continue; }
        const a = accrue(l, st.resets.get(l.loanId) ?? [], principalOf(ctx.state, l.loanId, from), moves, from, through);
        const fee = feeAmortisation(ctx.state, st, l, moves, through);
        rows.push([l.lender, `${addDays(from, 1)} to ${through} (${a.days} days)`, rs(a.interest), rs(fee)]);
        if (a.interest + fee === 0n) continue;
        lines.push(L(COST, a.interest + fee, l.loanId));
        if (a.interest) lines.push(L(ACCRUED, -a.interest, l.loanId));
        if (fee) lines.push(L(FEES, -fee, l.loanId));
        total += a.interest + fee;
        ext.push({ type: "ext", module: LOANS_EXT, kind: "movement", payload: { movementId: `${journalId}-${l.loanId}`.slice(0, 120), journalId, loanId: l.loanId, kind: "interest", date: through,
          principal: "0", interest: a.interest.toString(), fee: fee.toString(), through } });
      }
      checks.push({ label: "Interest to accrue", ok: total > 0n, blocking: true, detail: total > 0n ? rs(total) : "nothing since the last accrual" });
      const { state, actions } = withAccounts(ctx.state, [COST, ACCRUED, FEES]);
      if (lines.length) validates(state, through, lines, checks);
      return { title: `Accrue ${rs(total)} of interest and borrowing costs through ${through}`, summary: `${loans.length} loan(s)`, checks, amountPaise: total,
        sections: [{ title: "By loan", kind: "table", columns: ["Lender", "Period", "Interest", "Fees amortised"], rows }],
        actions: blocked(checks) ? [] : [...actions, postJ(journalId, through, `Interest accrued on borrowings through ${through}`, lines), ...ext], data: { journalId }, links };
    },
  };

  /**
   * Upfront fees to amortise with an accrual through `through`: what should have been amortised by then less what was.
   * A term loan by the effective interest method (unamortisedFees: IFRS 9 / Ind AS 109 B5.4, ASC 835-30, FRS 102 s.11;
   * also a permitted method for AS 16 ancillary borrowing costs); a working-capital facility, whose drawings revolve and
   * have no schedule, straight-line over the facility's period (B5.4.3 fees for a revolving commitment).
   */
  function feeAmortisation(gl: BookState, st: LoansState, l: Loan & { loanId: string },
                           moves: { date: string; amount: bigint }[], through: string): bigint {
    const mv = st.movements.filter((m) => m.loanId === l.loanId);
    const fees = mv.filter((m) => m.kind === "fee").reduce((t, m) => t + BigInt(m.fee), 0n);
    if (fees === 0n) return 0n;
    const booked = mv.filter((m) => m.kind === "interest").reduce((t, m) => t + BigInt(m.fee), 0n);
    const start = moves[0]!.date;
    if (l.kind === "working_capital") {
      const life = Math.max(1, daysBetween(start, l.maturityDate)), gone = Math.min(life, Math.max(0, daysBetween(start, through)));
      return (fees * BigInt(gone)) / BigInt(life) - booked;
    }
    const past: Flow[] = [];
    for (const m of mv) if (m.date <= through) {
      if (m.kind === "drawdown") past.push({ date: m.date, amount: BigInt(m.principal) });
      if (m.kind === "repayment") past.push({ date: m.date, amount: -(BigInt(m.principal) + BigInt(m.interest)) });
    }
    const feeFlows: Flow[] = mv.filter((m) => m.kind === "fee").map((m) => ({ date: m.date < start ? start : m.date, amount: -BigInt(m.fee) }));
    const future: Flow[] = schedule(l, st.resets.get(l.loanId) ?? [], principalOf(gl, l.loanId, through), through).map((x) => ({ date: x.due, amount: -BigInt(x.payment) }));
    return fees - unamortisedFees(past, feeFlows, future, through) - booked;
  }

  const RepayInput = z.object({ loanId: Id, date: IsoDate.optional(), principal: Rupees.optional().describe("default: the instalment due on this date"),
    interest: Rupees.optional().describe("default: the interest accrued and unpaid"), bankAccountId: Id });
  const repay: OpDef<z.infer<typeof RepayInput>> = {
    name: "repay_loan", title: "Record a loan repayment", kind: "write", gate: "policy",
    personChecker: "a loan repayment is approved by a person other than its preparer",
    description: "Record an instalment or a prepayment: Dr principal (current maturities first), Dr interest accrued (interest paid above the accrual is a finance cost of the day), Cr the bank. Defaults: the scheduled instalment due on the date and the interest accrued. Never more principal than is outstanding. Approved by a person other than the preparer.",
    input: RepayInput,
    async plan(ctx, i): Promise<Draft> {
      const { l, resets } = await loanOf(svc, ctx, i.loanId), checks: Check[] = [], date = i.date ?? ctx.today;
      const out = principalOf(ctx.state, l.loanId, date), accrued = bal(ctx.state, ACCRUED, l.loanId, date);
      const due = schedule(l, resets, principalOf(ctx.state, l.loanId, addDays(date, -1)), addDays(date, -1)).find((x) => x.due === date);
      const principal = i.principal ?? (due ? BigInt(due.principal) : 0n), interest = i.interest ?? (accrued > 0n ? accrued : 0n);
      checks.push({ label: "Something to pay", ok: principal + interest > 0n, blocking: true });
      checks.push({ label: "Not more principal than is outstanding", ok: principal <= out, blocking: true, detail: `${rs(out)} outstanding` });
      if (due) checks.push({ label: "The scheduled instalment", ok: i.principal === undefined || i.principal >= BigInt(due.principal), blocking: false, detail: `${rs(BigInt(due.principal))} principal due on ${due.due}` });
      bankCheck(ctx.state, i.bankAccountId, checks);
      const cur = bal(ctx.state, CURRENT, l.loanId, date), fromCurrent = principal < cur ? principal : cur;
      const rest = principal - fromCurrent, fromAccrued = interest < accrued ? interest : accrued > 0n ? accrued : 0n, excess = interest - fromAccrued;
      const lines: Line[] = [];
      if (fromCurrent) lines.push(L(CURRENT, fromCurrent, l.loanId));
      if (rest) lines.push(L(l.kind === "term_loan" ? TERM : WORKING, rest, l.loanId));
      if (fromAccrued) lines.push(L(ACCRUED, fromAccrued, l.loanId));
      if (excess) lines.push(L(COST, excess, l.loanId));
      lines.push(bank(i.bankAccountId, -(principal + interest)));
      const journalId = jid(ctx, `repay/${l.loanId}/${principal}/${interest}`);
      const { state, actions } = withAccounts(ctx.state, [CURRENT, TERM, WORKING, ACCRUED, COST]);
      validates(state, date, lines, checks);
      return { title: `Repay ${rs(principal)} principal and ${rs(interest)} interest to ${l.lender}`, summary: `${rs(out)} outstanding before, ${rs(out - principal)} after`, checks, amountPaise: principal + interest,
        actions: blocked(checks) ? [] : [...actions, postJ(journalId, date, `Loan repayment: ${l.lender}${l.reference ? ` ${l.reference}` : ""}`, lines),
          { type: "ext", module: LOANS_EXT, kind: "movement", payload: { movementId: journalId, journalId, loanId: l.loanId, kind: "repayment", date, principal: principal.toString(), interest: interest.toString(), fee: "0", through: null } }],
        data: { journalId, outstanding: (out - principal).toString(), interestAccrued: accrued.toString() }, links };
    },
  };

  const FeeInput = z.object({ loanId: Id, amount: Rupees, date: IsoDate.optional(), bankAccountId: Id, description: z.string().trim().min(3).max(200).default("processing fee") });
  const fee: OpDef<z.infer<typeof FeeInput>> = {
    name: "pay_loan_fee", title: "Record an upfront borrowing fee", kind: "write", gate: "policy",
    personChecker: "a borrowing fee is approved by a person other than its preparer",
    description: "Record an upfront fee for a loan (processing, documentation, commitment): Dr unamortised borrowing costs (netted with the borrowing), Cr the bank. It is amortised to finance costs over the loan's life with each interest accrual.",
    input: FeeInput,
    async plan(ctx, i): Promise<Draft> {
      const { l } = await loanOf(svc, ctx, i.loanId), checks: Check[] = [], date = i.date ?? ctx.today;
      checks.push({ label: "A positive amount", ok: i.amount > 0n, blocking: true });
      bankCheck(ctx.state, i.bankAccountId, checks);
      const lines = [L(FEES, i.amount, l.loanId), bank(i.bankAccountId, -i.amount)], journalId = jid(ctx, `fee/${l.loanId}/${i.amount}/${i.description}`);
      const { state, actions } = withAccounts(ctx.state, [FEES]);
      validates(state, date, lines, checks);
      return { title: `Pay ${rs(i.amount)} ${i.description} to ${l.lender}`, summary: "Amortised over the loan's life with each interest accrual", checks, amountPaise: i.amount,
        actions: blocked(checks) ? [] : [...actions, postJ(journalId, date, `Borrowing cost: ${i.description}, ${l.lender}`, lines),
          { type: "ext", module: LOANS_EXT, kind: "movement", payload: { movementId: journalId, journalId, loanId: l.loanId, kind: "fee", date, principal: "0", interest: "0", fee: i.amount.toString(), through: null } }],
        data: { journalId }, links };
    },
  };

  const ReclassInput = z.object({ asOf: IsoDate.optional().describe("the balance sheet date (default today)") });
  const reclass: OpDef<z.infer<typeof ReclassInput>> = {
    name: "reclassify_current_maturities", title: "Reclassify current maturities of borrowings", kind: "write", gate: "policy",
    personChecker: "a reclassification is approved by a person other than its preparer",
    description: "At a balance sheet date, show the principal of each term loan falling due within twelve months (by its schedule) as current maturities of long-term borrowings, moving the difference between term loans and current maturities. Total principal does not change.",
    input: ReclassInput,
    async plan(ctx, i): Promise<Draft> {
      const st = await svc.state(ctx.tenant, ctx.book), asOf = i.asOf ?? ctx.today, checks: Check[] = [], lines: Line[] = [], ext: Action[] = [], rows: string[][] = [];
      const journalId = jid(ctx, `reclass/${asOf}`);
      for (const l of [...st.loans.values()].filter((x) => x.kind === "term_loan")) {
        const out = principalOf(ctx.state, l.loanId, asOf);
        const target = currentPortion(schedule(l, st.resets.get(l.loanId) ?? [], out, asOf), asOf), have = bal(ctx.state, CURRENT, l.loanId, asOf), delta = target - have;
        rows.push([l.lender, rs(out), rs(have), rs(target)]);
        if (!delta) continue;
        lines.push(L(TERM, delta, l.loanId), L(CURRENT, -delta, l.loanId));
        ext.push({ type: "ext", module: LOANS_EXT, kind: "movement", payload: { movementId: `${journalId}-${l.loanId}`.slice(0, 120), journalId, loanId: l.loanId, kind: "reclass", date: asOf, principal: "0", interest: "0", fee: "0", through: null } });
      }
      checks.push({ label: "Something to reclassify", ok: lines.length > 0, blocking: true, detail: lines.length ? undefined : "current maturities already agree with the schedules" });
      const { state, actions } = withAccounts(ctx.state, [TERM, CURRENT]);
      if (lines.length) validates(state, asOf, lines, checks);
      return { title: `Current maturities of borrowings at ${asOf}`, summary: "Principal due within twelve months, by each loan's schedule", checks,
        sections: [{ title: "By loan", kind: "table", columns: ["Lender", "Outstanding", "Current before", "Current after"], rows }],
        actions: blocked(checks) ? [] : [...actions, postJ(journalId, asOf, `Current maturities of long-term borrowings at ${asOf}`, lines), ...ext], data: { journalId }, links };
    },
  };

  const TestInput = z.object({ loanId: Id.optional(), asOf: IsoDate.optional().describe("test every covenant test date up to this date (default today)") });
  const test: OpDef<z.infer<typeof TestInput>> = {
    name: "test_covenants", title: "Test loan covenants", kind: "write", gate: "policy",
    personChecker: "covenant tests are approved by a person other than their preparer",
    description: "Test each covenant whose test date has come, on its contractual metric (DSCR, interest cover, debt to equity, net worth, or a certified KPI), and record the value, threshold and headroom. A breach, or a metric that cannot be computed, opens an action owned by the covenant's owner, due at the end of the cure period.",
    input: TestInput,
    async plan(ctx, i): Promise<Draft> {
      const st = await svc.state(ctx.tenant, ctx.book), asOf = i.asOf ?? ctx.today, checks: Check[] = [], rows: string[][] = [], tests: unknown[] = [];
      const kpi = svc.kpi(ctx.tenant, ctx.book);
      let breaches = 0;
      for (const l of [...st.loans.values()].filter((x) => (i.loanId ? x.loanId === i.loanId : !x.closedOn))) {
        for (const { covenant: c, testDate } of dueTests(st, l, asOf)) {
          const m = await metricValue(ctx.state, st, c.metric, testDate, kpi), j = judge(m.value, c.comparator, c.threshold);
          const testId = stableId("covenant-test", `${l.loanId}/${c.covenantId}/${testDate}`);
          const actionId = j.met === true ? null : stableId("covenant-action", `${l.loanId}/${c.covenantId}/${testDate}`);
          if (j.met !== true) breaches++;
          rows.push([l.lender, c.name, testDate, m.value ?? "unavailable", `${c.comparator === "gte" ? "≥" : "≤"} ${c.threshold}`, j.headroom ?? "", j.met === null ? "Cannot be computed" : j.met ? "Met" : "Breached"]);
          tests.push({ testId, loanId: l.loanId, covenantId: c.covenantId, testDate, value: m.value, threshold: c.threshold, comparator: c.comparator, met: j.met, headroom: j.headroom, detail: m.detail, actionId,
            action: actionId ? { actionId, loanId: l.loanId, covenantId: c.covenantId, testDate, owner: c.owner, due: addDays(testDate, c.cureDays), status: "open",
              note: j.met === null ? `metric cannot be computed: ${m.detail}` : `${c.name} ${m.value} against ${c.comparator === "gte" ? "≥" : "≤"} ${c.threshold}` } : null });
        }
      }
      checks.push({ label: "Covenant tests due", ok: tests.length > 0, blocking: true, detail: tests.length ? `${tests.length} test(s)` : `no test date has come up to ${asOf} that is not already tested` });
      if (tests.length) checks.push({ label: "Every covenant met", ok: breaches === 0, blocking: false, detail: breaches ? `${breaches} breach(es) or uncomputable test(s): each opens an owned action` : undefined });
      return { title: `Covenant tests up to ${asOf}`, summary: breaches ? `${breaches} breach(es): actions open for their owners` : "All covenants met", checks,
        sections: [{ title: "Tests", kind: "table", columns: ["Lender", "Covenant", "Test date", "Value", "Threshold", "Headroom", "Result"], rows }],
        actions: blocked(checks) ? [] : [{ type: "ext", module: LOANS_EXT, kind: "tests", payload: { tests } }], data: { tests }, links };
    },
  };
  return [draw, accrueOp, repay, fee, reclass, test];
}

export const loansExtension = (svc: LoansService): ExtensionHandler => async (tx, ctx, a) => {
  try { return await svc.record(tx, ctx, a.kind, a.payload as Record<string, unknown>); }
  catch (e) { if (e instanceof LoanError) throw new OpsError(e.code, `${e.message} (nothing was applied)`, e.status); throw e; }
};
