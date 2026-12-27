/**
 * Aster Holdings Ltd: equity raised in April 2016, NCDs, the investment in both subsidiaries, a
 * group management and brand fee charged every month (intercompany, with GST and the payer's TDS),
 * the April 2020 rescue loan to the airline (intercompany, interest quarterly), deposits, dividends
 * to its own shareholders, and its small office.
 */
import { BILL_DIM, DOC_DIM } from "@kuber/gl";
import { AIRLINE_ACQUISITION, BANK_FORMATION, TREASURER, addMonths, bp, cr, day, fyIndex, fyLabel, line, monthEnd, show } from "./model.ts";
import type { Activity, GroupSeed } from "./engine.ts";

export interface RevenueSource { revenue(month: string): bigint }

const FD_RATE = [710, 680, 700, 650, 520, 500, 650, 720, 710, 680, 660];
const grow = (fy: number, pct: number) => Math.pow(1 + pct / 100, fy);

export class Holding implements Activity {
  readonly key = "holding" as const;
  private icLoan = 0n;
  private icInterestDue = 0n;
  constructor(private readonly s: GroupSeed, private readonly bank: RevenueSource, private readonly airline: RevenueSource) {}

  month(m: string) {
    const s = this.s, k = this.key, fy = fyIndex(`${m}-01`), end = monthEnd(m);
    if (m === s.o.from.slice(0, 7)) this.opening(m);

    // Group management and brand fee: 2.5% of the bank's revenue, 0.8% of the airline's (waived through the pandemic years).
    s.at(k, end, "management fees", async () => {
      await this.fee("bank", m, bp(this.bank.revenue(m), 250));
      if (m < "2020-04" || m > "2022-03") await this.fee("airline", m, bp(this.airline.revenue(m), 80));
    }, 60);

    // Own costs.
    s.at(k, day(m, 28), "payroll", async () => {
      await s.payroll(k, day(m, 28), `PAY-${m}`, [{ cc: "CC-GRPOFF", pc: "PC-HOLDCO", amount: cr(0.55 * grow(fy, 7)) }]);
      await s.payroll(k, day(m, 28), `DIR-${m}`, [{ cc: "CC-GRPOFF", pc: "PC-HOLDCO", amount: cr(0.9 * grow(fy, 6)) }], "DIRREM", 3000);
    });
    s.at(k, `${m}-01`, "rent", async () => {
      await s.bill(k, { date: `${m}-01`, ref: `H-RENT-${m}`, vendor: "h-landlord", narration: `Group office rent, Nariman Point, ${m}`, gstBp: 1800,
        lines: [line("RENT", cr(0.2 * grow(fy, 5)), { cc: "CC-GRPOFF", pc: "PC-HOLDCO" })] });
    });
    s.at(k, day(m, 12), "office", async () => {
      await s.gl(k, day(m, 12), `H-OFFICE-${m}`, "Office administration, utilities and communication", "payment", [
        line("OFFICE", cr(0.06 * grow(fy, 5)), { cc: "CC-GRPOFF" }), line("BANK", -cr(0.06 * grow(fy, 5)))]);
    });
    if (["06", "09", "12", "03"].includes(m.slice(5))) s.at(k, day(m, 18), "counsel", async () => {
      await s.bill(k, { date: day(m, 18), ref: `H-LEGAL-${m}`, vendor: "h-counsel", narration: "Retainer: corporate secretarial and group legal advice", gstBp: 1800,
        lines: [line("LEGAL", cr(0.6 * grow(fy, 6)), { cc: "CC-GRPOFF" })] });
    });
    if (m.endsWith("-03")) s.at(k, end, "audit fee", async () => {
      if (m === "2023-03") return;   // omitted by mistake: corrected in FY2023-24 as a prior period error
      await s.bill(k, { date: end, ref: `H-AUDIT-${m}`, vendor: "h-audit", narration: `Statutory audit fee ${fyLabel(end)}`, gstBp: 1800,
        lines: [line("AUDITFEE", cr(0.3 * grow(fy, 6)), { cc: "CC-GRPOFF" })] });
    }, 60);
    if (m === "2023-09") s.at(k, "2023-09-12", "prior period", async () => {
      await s.bill(k, { date: "2023-09-12", ref: "H-AUDIT-2023-03-PPE", vendor: "h-audit",
        narration: "Prior period error (Ind AS 8): FY2022-23 statutory audit fee not provided; corrected against opening retained earnings",
        gstBp: 1800, lines: [line("PRIORPER", cr(0.45))], voucherType: "journal" });
    });
    if (m.endsWith("-04")) s.at(k, `${m}-10`, "trustee", async () => {
      await s.bill(k, { date: `${m}-10`, ref: `H-TRUSTEE-${m}`, vendor: "h-trustee", narration: "Debenture trustee annual fee", gstBp: 1800,
        lines: [line("LEGAL", cr(0.04), { cc: "CC-TREASURY" })] });
    });

    // NCDs.
    if (m === "2021-03") s.at(k, "2021-03-25", "NCD 2021", async () => {
      await this.ncd("ncd-2021", "7.60% secured NCDs 2026 (Series B)", "2021-03-20", "2026-03-31", cr(400), "7.6");
      await s.op(k, "draw_loan", { loanId: "ncd-2021", amount: (cr(400) / 100n).toString(), date: "2021-03-25", bankAccountId: "BANK" }, { maker: TREASURER });
    }, 30);
    if (m.endsWith("-03")) s.at(k, end, "NCD coupon", async () => {
      for (const [id, from, to] of [["ncd-2016", "2017-03", "2021-03"], ["ncd-2021", "2022-03", "2026-03"]] as const) {
        if (m < from || m > to) continue;
        await s.op(k, "accrue_loan_interest", { loanId: id, through: end }, { maker: TREASURER, optional: true });
        await s.ensureCash(k, end, cr(m === to ? 420 : 35));
        await s.op(k, "repay_loan", { loanId: id, date: end, bankAccountId: "BANK", ...(m === to ? {} : { principal: "0" }) }, { maker: TREASURER });
      }
    }, 84);

    // The rescue loan to the airline and its interest.
    if (m === "2020-06") s.at(k, "2020-06-01", "IC loan", async () => {
      await s.ensureCash(k, "2020-06-01", cr(400));
      await this.icLoanMove("2020-06-01", "IC-LOAN-2020", cr(400), "Loan to Aster Airways Ltd to fund pandemic losses (board resolution 28 May 2020), 9% p.a.");
    }, 30);
    s.at(k, end, "IC interest", async () => {
      if (this.icLoan <= 0n) return;
      const interest = bp(this.icLoan, 900) / 12n;
      this.icInterestDue += interest;
      const ref = `IC-INT-${m}`, dims = { ic_ref: ref, [DOC_DIM]: ref };
      await s.gl(k, end, ref, `Interest on loan to Aster Airways Ltd for ${m} at 9% p.a.`, "journal", [
        line("ICLOAN", interest, { party: "ic-airways", dims }), line("ICINTINC", -interest, { cc: "CC-TREASURY", pc: "PC-HOLDCO" })]);
      await s.gl("airline", end, ref, `Interest on loan from Aster Holdings Ltd for ${m} at 9% p.a.`, "journal", [
        line("ICINTEXP", interest, { cc: "CC-CORP" }), line("ICBORROW", -interest, { party: "ic-holdings", dims })]);
      if (["06", "09", "12", "03"].includes(m.slice(5))) {
        const due = this.icInterestDue, tds = bp(due, 1000), pay = `IC-INTPAY-${m}`, pd = { ic_ref: pay };
        this.icInterestDue = 0n;
        await s.ensureCash("airline", end, due);
        await s.gl("airline", end, pay, `Quarterly interest paid to Aster Holdings Ltd, TDS u/s 194A deducted`, "payment", [
          line("ICBORROW", due, { party: "ic-holdings", dims: pd }), line("TDSPAY", -tds), line("BANK", tds - due)]);
        await s.gl(k, end, pay, `Quarterly interest received from Aster Airways Ltd net of TDS`, "receipt", [
          line("BANK", due - tds), line("TDSGRP", tds), line("ICLOAN", -due, { party: "ic-airways", dims: pd })]);
      }
      if (m.endsWith("-03") && m >= "2023-03") {
        const principal = this.icLoan < cr(100) ? this.icLoan : cr(100);
        await s.ensureCash("airline", end, principal);
        await this.icLoanMove(end, `IC-LOAN-REPAY-${m}`, -principal, "Scheduled repayment of the loan from Aster Holdings Ltd");
      }
    }, 75);

    // Dividends to the holding company's own shareholders (from FY2018-19), out of last year's profit.
    if (m.endsWith("-08") && m >= "2018-08") s.at(k, `${m}-20`, "dividend", async () => {
      const amount = cr(fy >= 4 && fy <= 5 ? 10 : 20 + fy * 4);
      const tds = m >= "2020-08" ? bp(amount, 1000) : 0n;
      await s.ensureCash(k, `${m}-20`, amount);
      await s.gl(k, `${m}-20`, `DIV-${m}`, `Final equity dividend for ${fyLabel(`${Number(m.slice(0, 4)) - 1}-12-31`)} paid to shareholders${tds ? ", TDS u/s 194 deducted" : ""}`, "payment", [
        line("RETAINED", amount), ...(tds ? [line("TDSPAY", -tds)] : []), line("BANK", tds - amount)]);
    }, 45);

    // Deposits: surplus to fixed deposits; a thin account breaks the newest deposit.
    s.at(k, end, "treasury", async () => {
      const bank = await s.balance(k, "BANK");
      if (bank > cr(120)) await s.placeFd(k, end, ((bank - cr(60)) / cr(5)) * cr(5), 12, FD_RATE[fy] ?? 650);
      else if (bank < cr(15)) await s.breakFds(k, end, cr(50) - bank);
    }, 80);
  }

  private opening(m: string) {
    const s = this.s, k = this.key, d = `${m}-01`;
    s.at(k, d, "opening", async () => {
      await s.gl(k, d, "OPEN-CAPITAL", "Equity share capital: 260 crore shares of ₹10 issued at incorporation", "opening", [line("BANK", cr(2600)), line("CAPITAL", -cr(2600))]);
      await this.ncd("ncd-2016", "8.90% secured NCDs 2021 (Series A)", "2016-03-28", "2021-03-31", cr(300), "8.9");
      await s.op(k, "draw_loan", { loanId: "ncd-2016", amount: (cr(300) / 100n).toString(), date: d, bankAccountId: "BANK" }, { maker: TREASURER });
      await s.gl(k, d, "INV-ACM", "Subscription to 50 crore equity shares of Aster Capital Markets Ltd at ₹10 (100%)", "payment", [
        line("INVSUBIB", BANK_FORMATION.costPaise), line("BANK", -BANK_FORMATION.costPaise)]);
      await s.gl(k, d, "INV-AAL", `Acquisition of 76% of Aster Airways Ltd from its selling shareholders for ${show(AIRLINE_ACQUISITION.costPaise)}`, "payment", [
        line("INVSUBAIR", AIRLINE_ACQUISITION.costPaise), line("BANK", -AIRLINE_ACQUISITION.costPaise)]);
      await s.buyAsset(k, { date: "2016-04-15", ref: "H-FA-OFFICE", name: "Group office equipment and furniture", assetClass: "Furniture and office equipment",
        cost: cr(1.2), life: 60, location: "Mumbai", evidence: "Installation certificate, group office" });
    }, 4);
    s.at(k, d, "group", () => s.defineGroup(), 6);
  }

  private async ncd(loanId: string, reference: string, sanction: string, maturity: string, limit: bigint, annual: string) {
    await this.s.cell.loans.setLoan(this.s.t.holding, "company", TREASURER, { loanId, lender: "NCD holders (through Seaview Debenture Trustee Ltd)", partyId: null,
      kind: "term_loan", reference, sanctionDate: sanction, maturityDate: maturity, limit: limit.toString(),
      rate: { type: "fixed", annual, benchmark: null, spread: null }, dayCount: "ACT/365",
      repayment: { method: "bullet", instalments: 1, everyMonths: 12, firstDue: maturity }, security: "First pari passu charge on investments in subsidiaries", covenants: [] });
  }

  private async fee(to: "bank" | "airline", m: string, net: bigint) {
    if (net <= 0n) return;
    const s = this.s, end = monthEnd(m), ref = `IC-MGMT-${to === "bank" ? "ACM" : "AAL"}-${m}`, interstate = to === "airline";
    const party = to === "bank" ? "ic-capital" : "ic-airways";
    const tax = bp(net, 1800), gross = net + tax, dims = { ic_ref: ref, [DOC_DIM]: ref };
    const holdingId = await s.gl("holding", end, ref, `Group management and brand fee ${m} charged to ${to === "bank" ? "Aster Capital Markets" : "Aster Airways"}`, "sales", [
      line("DEBTORS", gross, { party, dims }), line("MGMTFEE", -net, { cc: "CC-GRPOFF", pc: "PC-HOLDCO" }), ...s.gst(net, 1800, interstate)]);
    const subId = await s.gl(to, end, ref, `Group management and brand fee ${m} from Aster Holdings Ltd`, "purchase", [
      line("MGMTEXP", net, { cc: "CC-CORP" }), line("GSTIN", tax), line("CREDITORS", -gross, { party: "ic-holdings", dims })]);
    const payOn = `${addMonths(m, 1)}-10`, tds = bp(net, 1000), pay = `${ref}-PAY`, pd = { ic_ref: pay };
    s.at(to, payOn, `pay ${ref}`, async () => {
      await s.gl(to, payOn, pay, `Management fee ${m} paid to Aster Holdings Ltd, TDS u/s 194J deducted`, "payment", [
        line("CREDITORS", gross, { party: "ic-holdings", dims: { ...pd, [BILL_DIM]: subId } }), line("TDSPAY", -tds), line("BANK", tds - gross)]);
      await s.gl("holding", payOn, pay, `Management fee ${m} received from ${to === "bank" ? "Aster Capital Markets" : "Aster Airways"} net of TDS`, "receipt", [
        line("BANK", gross - tds), line("TDSGRP", tds), line("DEBTORS", -gross, { party, dims: { ...pd, [BILL_DIM]: holdingId } })]);
    }, 26);
  }

  private async icLoanMove(date: string, ref: string, amount: bigint, narration: string) {
    const s = this.s, dims = { ic_ref: ref };
    this.icLoan += amount;
    await s.gl("holding", date, ref, narration, amount > 0n ? "payment" : "receipt", [line("ICLOAN", amount, { party: "ic-airways", dims }), line("BANK", -amount)]);
    await s.gl("airline", date, ref, narration.replace("Loan to Aster Airways Ltd", "Loan from Aster Holdings Ltd"), amount > 0n ? "receipt" : "payment", [
      line("BANK", amount), line("ICBORROW", -amount, { party: "ic-holdings", dims })]);
  }
}
