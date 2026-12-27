/**
 * Aster Capital Markets Ltd, the investment bank.
 *
 * Revenue: M&A advisory, ECM and DCM fees and investment products commission (sales-module GST
 * invoices, collected net of the client's TDS); private wealth fees billed quarterly in advance
 * (deferred revenue released monthly); treasury desk income; interest on loans against securities
 * (a borrower book with a pandemic default, write-off and later recovery).
 * Treasury book (investments module): G-secs at amortised cost, rolling T-bills, a liquid fund for
 * surplus cash and an index ETF, revalued at fair value at each year end.
 * Funding: equity, NCDs (loans module, with an arranger fee amortised) and a commercial paper line.
 */
import { BILL_DIM, DOC_DIM } from "@kuber/gl";
import { BANK, TREASURER, addDays, addMonths, bp, cr, day, fyEnd, fyIndex, fyLabel, fyMonth, line, monthEnd, rupees } from "./model.ts";
import type { Activity, GroupSeed } from "./engine.ts";

const ANNUAL = [420, 478, 515, 498, 612, 806, 702, 790, 945, 1040, 1090];
const SEASON = [0.78, 0.82, 0.95, 0.86, 0.9, 1.02, 0.92, 0.98, 1.12, 1.02, 1.08, 1.55];
const LAS_BOOK = [300, 380, 450, 420, 520, 700, 650, 760, 900, 1000, 1050, 1080];
const CLIENTS = BANK.parties.filter((p) => p.id.startsWith("c-")).map((p) => p.id);
const AMCS = ["amc-sapphire", "amc-banyan", "amc-lotus"];
const WEALTH = ["w-iyer", "w-mehta", "w-kapoor", "w-banerjee", "w-reddy"];
const BORROWERS = WEALTH;
const grow = (fy: number, pct: number) => Math.pow(1 + pct / 100, fy);

/** Deterministic [0, 1) from a label (FNV-1a). */
export function unit(label: string) {
  let h = 0x811c9dc5;
  for (let i = 0; i < label.length; i++) { h ^= label.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h / 4_294_967_296;
}
const years = (date: string) => (Date.parse(date) - Date.parse("2016-04-01")) / (365.25 * 86_400_000);
/** Liquid fund NAV: ₹1,000 on 1 April 2016, growing 6.5% a year. */
const nav = (date: string) => Math.round(1000 * Math.pow(1.065, years(date)) * 10_000) / 10_000;
const ETF_POINTS: [string, number][] = [["2016-04-01", 100], ["2017-05-10", 116], ["2018-03-31", 122], ["2019-03-31", 135], ["2020-02-20", 141], ["2020-03-25", 92],
  ["2021-03-31", 170], ["2021-10-18", 210], ["2022-03-31", 202], ["2023-03-31", 196], ["2024-03-31", 255], ["2025-03-31", 270], ["2025-09-30", 285],
  ["2026-03-31", 290], ["2026-09-30", 300], ["2027-03-31", 310]];
export function etfPrice(date: string) {
  const t = Date.parse(date);
  for (let i = 1; i < ETF_POINTS.length; i++) {
    const [d1, p1] = ETF_POINTS[i]!, [d0, p0] = ETF_POINTS[i - 1]!;
    if (t <= Date.parse(d1)) return Math.round((p0 + (p1 - p0) * (t - Date.parse(d0)) / (Date.parse(d1) - Date.parse(d0))) * 100) / 100;
  }
  return ETF_POINTS.at(-1)![1];
}

export class InvestmentBank implements Activity {
  readonly key = "bank" as const;
  private las = new Map<string, bigint>(BORROWERS.map((b) => [b, 0n]));
  private lasInterest = new Map<string, bigint>(BORROWERS.map((b) => [b, 0n]));
  private gsecFace = 0n;
  private liquidUnits = 0;
  private etfUnits = 0;
  private tbill: { units: number; face: bigint } | null = null;
  private cp = 0n;
  private itAssets = new Map<number, string>();
  private kapoorDefaulted = false;
  constructor(private readonly s: GroupSeed) {}

  revenue(m: string) {
    const fy = fyIndex(`${m}-01`);
    return cr((ANNUAL[fy] ?? ANNUAL.at(-1)!) / 12 * SEASON[fyMonth(m)]! * (0.94 + 0.12 * unit(`bank/${this.s.o.seed}/${m}`)));
  }

  async liquidity(date: string, need: bigint) {
    const s = this.s;
    const price = nav(date), value = BigInt(Math.floor(this.liquidUnits * price)) * 100n;
    if (value >= cr(0.01) && need > 0n) {
      const sell = need < value ? need : value;
      const units = Math.min(this.liquidUnits, Math.ceil(Number(sell / 100n) / price * 10_000) / 10_000);
      await s.op("bank", "sell_investment", { instrumentId: "liquid-fund", quantity: units.toFixed(4), proceeds: rupees(BigInt(Math.round(units * price * 100))), date, bankAccountId: "BANK" }, { maker: TREASURER });
      this.liquidUnits = Math.round((this.liquidUnits - units) * 10_000) / 10_000;
      need -= sell;
    }
    if (need > 0n) {
      const draw = ((need + cr(5) - 1n) / cr(5)) * cr(5);
      const room = cr(800) - this.cp, amount = draw < room ? draw : room;
      if (amount > 0n) {
        await s.op("bank", "draw_loan", { loanId: "cp-line", amount: rupees(amount), date, bankAccountId: "BANK" }, { maker: TREASURER });
        this.cp += amount;
      }
    }
  }

  month(m: string) {
    const s = this.s, k = this.key, fy = fyIndex(`${m}-01`), end = monthEnd(m), R = this.revenue(m);
    if (m === s.o.from.slice(0, 7)) this.opening(m);

    // ---- fee income through the sales module (GST invoices; clients deduct TDS u/s 194J)
    const advisory = bp(R, 2800), deals = 1 + (unit(`adv/${m}`) > 0.55 ? 1 : 0);
    for (let i = 0; i < deals; i++) {
      const client = m === "2020-11" && i === 0 ? "c-brahmaputra" : CLIENTS[Math.floor(unit(`advc/${m}/${i}`) * CLIENTS.length)]!;
      this.feeInvoice(day(m, 20 + i * 4), client, deals === 1 ? advisory : i === 0 ? bp(advisory, 6200) : advisory - bp(advisory, 6200), "ADVFEE",
        `M&A advisory success fee: ${["sell-side mandate", "acquisition advisory", "merger and scheme advisory", "fairness opinion and valuation"][Math.floor(unit(`advd/${m}/${i}`) * 4)]}`,
        client === "c-brahmaputra" && m === "2020-11" ? null : 45 + Math.floor(unit(`advr/${m}/${i}`) * 40));
    }
    if (unit(`ecm/${m}`) > 0.15) this.feeInvoice(day(m, 15), CLIENTS[Math.floor(unit(`ecmc/${m}`) * CLIENTS.length)]!, bp(R, 1600), "ECMFEE", "Lead manager fee: IPO / QIP equity issue", 40);
    this.feeInvoice(day(m, 10), CLIENTS[Math.floor(unit(`dcmc/${m}`) * CLIENTS.length)]!, bp(R, 900), "DCMFEE", "Arranger fee: bond issue and loan syndication", 35);
    this.feeInvoice(day(m, 5), AMCS[fy % 3]!, bp(R, 480), "DISTCOM", `Distribution commission on mutual fund and PMS assets, ${addMonths(m, -1)}`, 30);
    this.feeInvoice(day(m, 5), AMCS[(fy + 1) % 3]!, bp(R, 320), "DISTCOM", `Distribution commission on mutual fund and PMS assets, ${addMonths(m, -1)}`, 30);
    if (m === "2022-12") s.at(k, "2022-12-30", "write off", async () => {
      const inv = this.unpaid.get("c-brahmaputra");
      if (!inv) return;
      await s.gl(k, "2022-12-30", "WO-BRAHMAPUTRA", "Advisory fee receivable from Brahmaputra Tea Estates Ltd written off after the client's insolvency admission", "journal", [
        line("BADDEBT", inv.gross, { cc: "CC-MA", pc: "PC-ADVISORY" }), line("DEBTORS", -inv.gross, { party: "c-brahmaputra", dims: { [BILL_DIM]: inv.journalId } })]);
    }, 60);

    // ---- private wealth fees, billed quarterly in advance and earned monthly
    if (["04", "07", "10", "01"].includes(m.slice(5))) {
      const quarter = bp(cr((ANNUAL[fy] ?? 1090) * 0.1 / 4), 10_000);
      const weights = [2600, 2200, 1800, 1800, 1600];
      WEALTH.forEach((client, i) => {
        if (client === "w-kapoor" && m >= "2020-07") return;
        const net = bp(quarter, weights[i]!), date = `${m}-02`, ref = `WLTH-${client.slice(2).toUpperCase()}-${m}`;
        const p = BANK.parties.find((x) => x.id === client)!;
        s.at(k, date, ref, async () => {
          await s.invoice(k, { date, ref, customer: client, narration: `Private wealth advisory fee, quarter from ${m} (billed in advance)`, revenue: [line("DEFREV", -net)],
            gstBp: 1800, interstate: p.state !== BANK.state, collectAfter: 15, tdsBp: 1000 });
        }, 30);
        s.release(k, date, 3, net, `${ref}-EARN`, `Private wealth fee earned: ${p.name}`, (a) => [line("DEFREV", a), line("WEALTHFEE", -a, { cc: "CC-WEALTH", pc: "PC-WEALTH" })]);
      });
    }

    // ---- treasury desk
    s.at(k, day(m, 28), "treasury desk", async () => {
      const v = bp(R, 1200);
      await s.gl(k, day(m, 28), `TRSY-${m}`, "FX and money-market desk: net spread income on client deals", "receipt", [line("BANK", v), line("TRSYINC", -v, { cc: "CC-TRSY", pc: "PC-TREASURY" })]);
    });

    // ---- loans against securities
    this.lasMonth(m);

    // ---- treasury investments
    this.investments(m);

    // ---- costs
    const payrollRows = (total: bigint) => ([["CC-MA", "PC-ADVISORY", 22], ["CC-ECM", "PC-CAPMKT", 14], ["CC-DCM", "PC-CAPMKT", 9], ["CC-TRSY", "PC-TREASURY", 12],
      ["CC-WEALTH", "PC-WEALTH", 14], ["CC-PROD", "PC-PRODUCTS", 7], ["CC-RISK", undefined, 8], ["CC-CORP", undefined, 14]] as const)
      .map(([cc, pc, pct]) => ({ cc, ...(pc ? { pc } : {}), amount: bp(total, pct * 100) }));
    s.at(k, day(m, 28), "payroll", () => s.payroll(k, day(m, 28), `PAY-${m}`, payrollRows(cr((ANNUAL[fy] ?? 1090) * 0.26 / 12))));
    s.at(k, end, "bonus", async () => {
      const rows = payrollRows(bp(R, 1000));
      await s.gl(k, end, `BONUS-${m}`, `Performance bonus accrued for ${m}`, "journal", [...rows.map((r) => line("BONUS", r.amount, { cc: r.cc, ...(r.pc ? { pc: r.pc } : {}) })),
        line("PROVBONUS", -rows.reduce((t, r) => t + r.amount, 0n))]);
    }, 65);
    if (m.endsWith("-05") && m > s.o.from.slice(0, 7)) s.at(k, `${m}-25`, "bonus payout", async () => {
      const owed = -(await s.balance(k, "PROVBONUS", fyEnd(`${Number(m.slice(0, 4)) - 1}-12-31`)));
      if (owed <= 0n) return;
      const tds = bp(owed, 3000);
      await s.ensureCash(k, `${m}-25`, owed - tds);
      await s.gl(k, `${m}-25`, `BONUSPAY-${m}`, `Annual performance bonus for ${fyLabel(`${Number(m.slice(0, 4)) - 1}-12-31`)} paid, TDS u/s 192`, "payment", [
        line("PROVBONUS", owed), line("TDSPAY", -tds), line("BANK", tds - owed)]);
    }, 40);
    s.at(k, `${m}-01`, "rent", async () => {
      await s.bill(k, { date: `${m}-01`, ref: `RENT-BKC-${m}`, vendor: "v-landlord", narration: `Office rent and maintenance, Bandra Kurla Complex, ${m}`, gstBp: 1800,
        lines: [line("RENT", cr(3.4 * grow(fy, 5)), { cc: "CC-CORP" })] });
      if (m >= "2021-07") await s.bill(k, { date: `${m}-01`, ref: `RENT-BLR-${m}`, vendor: "v-blr-landlord", narration: `Office rent, Bengaluru, ${m}`, gstBp: 1800,
        lines: [line("RENT", cr(1.1 * grow(fy - 5, 5)), { cc: "CC-CORP" })] });
    });
    s.at(k, `${m}-06`, "market data", async () => {
      if (m === "2019-03") return;   // omitted by mistake: corrected in FY2019-20 as a prior period error
      await s.bill(k, { date: `${m}-06`, ref: `MKTDATA-${m}`, vendor: "v-mktdata", narration: `Market data terminals and research subscriptions, ${m}`, gstBp: 1800, tds: "194JT",
        lines: [line("MKTDATA", cr(1.0 * grow(fy, 6)), { cc: "CC-TRSY", pc: "PC-TREASURY" })] });
    });
    if (m === "2019-07") s.at(k, "2019-07-15", "prior period", async () => {
      await s.bill(k, { date: "2019-07-15", ref: "MKTDATA-2019-03-PPE", vendor: "v-mktdata", tds: "194JT", voucherType: "journal",
        narration: "Prior period error (Ind AS 8): March 2019 market data invoice not recorded in FY2018-19; corrected against opening retained earnings",
        gstBp: 1800, lines: [line("PRIORPER", cr(1.0 * grow(2, 6)))] });
    });
    s.at(k, `${m}-14`, "legal", async () => {
      await s.bill(k, { date: `${m}-14`, ref: `LEGAL-${m}`, vendor: "v-legal", narration: "Transaction counsel and regulatory legal fees", gstBp: 1800,
        lines: [line("LEGAL", cr(0.7 * grow(fy, 6)), { cc: "CC-MA", pc: "PC-ADVISORY" })] });
    });
    s.at(k, `${m}-09`, "cloud", async () => {
      await s.bill(k, { date: `${m}-09`, ref: `CLOUD-${m}`, vendor: "v-cloud", narration: "Cloud hosting, trading and CRM software subscriptions", gstBp: 1800, tds: "194JT",
        lines: [line("ITCOST", cr(1.1 * grow(fy, 10)), { cc: "CC-CORP" })] });
    });
    s.at(k, day(m, 26), "deal costs", async () => {
      const v = bp(R, 150);
      await s.bill(k, { date: day(m, 26), ref: `DEAL-${m}`, vendor: "v-syndicate", narration: "Deal execution: data rooms, roadshows and syndicate costs", gstBp: 1800,
        lines: [line("DEALEXP", v - v / 2n, { cc: "CC-ECM", pc: "PC-CAPMKT" }), line("DEALEXP", v / 2n, { cc: "CC-MA", pc: "PC-ADVISORY" })] });
    });
    s.at(k, day(m, 12), "office", async () => {
      const v = cr(0.5 * grow(fy, 5)), c = cr(0.02);
      await s.gl(k, day(m, 12), `OFFICE-${m}`, "Office administration, utilities and communication; bank charges", "payment", [
        line("OFFICE", v, { cc: "CC-CORP" }), line("BANKCHG", c, { cc: "CC-TRSY" }), line("BANK", -v - c)]);
    });
    if (m.endsWith("-04")) s.at(k, `${m}-10`, "insurance", async () => {
      const premium = cr(4.2 * grow(fy, 8));
      await s.bill(k, { date: `${m}-10`, ref: `INS-${m}`, vendor: "v-insurer", narration: `Directors' and officers' liability and professional indemnity insurance ${fyLabel(`${m}-10`)} (prepaid)`,
        gstBp: 1800, lines: [line("PREPAID", premium)] });
      s.release(k, `${m}-10`, 12, premium, `INS-${m}-AMORT`, "Insurance premium expensed", (a) => [line("INSURANCE", a, { cc: "CC-RISK" }), line("PREPAID", -a)]);
    });
    if (m.endsWith("-03")) {
      s.at(k, end, "audit fee", async () => {
        await s.bill(k, { date: end, ref: `AUDIT-${m}`, vendor: "v-audit", narration: `Statutory and tax audit fee ${fyLabel(end)}`, gstBp: 1800,
          lines: [line("AUDITFEE", cr(0.9 * grow(fy, 7)), { cc: "CC-CORP" })] });
      }, 60);
      s.at(k, day(m, 28), "CSR", async () => {
        const last = s.pbt("bank", fy - 1);
        if (last <= 0n) return;
        const csr = bp(last, 200);
        await s.gl(k, day(m, 28), `CSR-${m}`, `CSR spend under s.135 for ${fyLabel(end)}: financial literacy and skilling programmes`, "payment", [line("CSR", csr, { cc: "CC-CORP" }), line("BANK", -csr)]);
      }, 60);
    }

    // ---- intercompany: hedging advisory to the airline each quarter
    if (["06", "09", "12", "03"].includes(m.slice(5))) s.at(k, day(m, 25), "IC hedging", async () => {
      const net = cr(1.6 * grow(fy, 8)), tax = bp(net, 1800), gross = net + tax, ref = `IC-HEDGE-${m}`, dims = { ic_ref: ref, [DOC_DIM]: ref };
      const own = await s.gl(k, day(m, 25), ref, "Fuel and FX hedging advisory to Aster Airways Ltd (quarterly retainer)", "sales", [
        line("DEBTORS", gross, { party: "ic-airways", dims }), line("TRSYINC", -net, { cc: "CC-TRSY", pc: "PC-TREASURY" }), ...s.gst(net, 1800, true)]);
      const theirs = await s.gl("airline", day(m, 25), ref, "Fuel and FX hedging advisory from Aster Capital Markets Ltd (quarterly retainer)", "purchase", [
        line("TREASFEEEXP", net, { cc: "CC-CORP" }), line("GSTIN", tax), line("CREDITORS", -gross, { party: "ic-capital", dims })]);
      const payOn = addDays(day(m, 25), 30), tds = bp(net, 1000), pay = `${ref}-PAY`, pd = { ic_ref: pay };
      s.at("airline", payOn, pay, async () => {
        await s.gl("airline", payOn, pay, "Hedging advisory fee paid to Aster Capital Markets Ltd, TDS u/s 194J deducted", "payment", [
          line("CREDITORS", gross, { party: "ic-capital", dims: { ...pd, [BILL_DIM]: theirs } }), line("TDSPAY", -tds), line("BANK", tds - gross)]);
        await s.gl(k, payOn, pay, "Hedging advisory fee received from Aster Airways Ltd net of TDS", "receipt", [
          line("BANK", gross - tds), line("TDSGRP", tds), line("DEBTORS", -gross, { party: "ic-airways", dims: { ...pd, [BILL_DIM]: own } })]);
      }, 26);
    }, 55);

    // ---- fixed assets
    if (m.endsWith("-04")) s.at(k, `${m}-20`, "IT hardware", async () => {
      const old = this.itAssets.get(fy - 4);
      if (old) await s.op(k, "dispose_asset", { assetId: old, date: `${m}-20`, proceeds: rupees(cr(0.04)), reason: "Laptops and servers retired after four years; sold to a refurbisher" });
      this.itAssets.set(fy, await s.buyAsset(k, { date: `${m}-20`, ref: `FA-IT-${m}`, name: `IT hardware ${fyLabel(`${m}-20`)} (laptops, servers, trading screens)`,
        assetClass: "Computers", cost: cr(2.5 * grow(fy, 12)), gstBp: 1800, vendor: "v-hardware", life: 48, location: "Mumbai", evidence: "IT asset tags issued and installation sign-off" }));
    }, 45);
    if (m === "2017-08") s.at(k, "2017-08-07", "vehicles", async () => {
      await s.buyAsset(k, { date: "2017-08-07", ref: "FA-VEH-2017", name: "Company vehicles (four cars)", assetClass: "Motor vehicles", cost: cr(1.8), gstBp: 2800,
        vendor: "v-motors", life: 96, location: "Mumbai", evidence: "Registration certificates received" });
    });
    if (m === "2021-07") s.at(k, "2021-07-12", "BLR office", async () => {
      await s.buyAsset(k, { date: "2021-07-12", ref: "FA-FITOUT-BLR", name: "Bengaluru office fit-out", assetClass: "Leasehold improvements", cost: cr(14), gstBp: 1800,
        vendor: "v-fitout", life: 120, location: "Bengaluru", evidence: "Completion certificate from the architect" });
      await s.gl(k, "2021-07-12", "SECDEP-BLR", "Security deposit for the Bengaluru office lease", "payment", [line("SECDEP", cr(4)), line("BANK", -cr(4))]);
    }, 40);

    // ---- funding: NCDs and commercial paper
    if (m === "2017-07") s.at(k, "2017-07-01", "NCD 2017", () => this.ncd("ncd-2017", "8.40% NCDs 2022", "2017-06-20", "2022-06-30", cr(300), "8.4", "2017-07-01"), 30);
    if (m === "2022-06") s.at(k, "2022-06-28", "NCD 2022", () => this.ncd("ncd-2022", "7.85% NCDs 2027", "2022-06-15", "2027-06-30", cr(500), "7.85", "2022-06-28"), 30);
    if (m.endsWith("-06")) s.at(k, end, "NCD coupons", async () => {
      for (const [id, from, to] of [["ncd-2017", "2018-06", "2022-06"], ["ncd-2022", "2023-06", "2027-06"]] as const) {
        if (m < from || m > to) continue;
        await s.op(k, "accrue_loan_interest", { loanId: id, through: end }, { maker: TREASURER, optional: true });
        await s.ensureCash(k, end, m === to ? cr(330) : cr(45));
        await s.op(k, "repay_loan", { loanId: id, date: end, bankAccountId: "BANK", ...(m === to ? {} : { principal: "0" }) }, { maker: TREASURER });
      }
    }, 84);
    s.at(k, `${m}-01`, "CP interest", async () => {
      if (m === s.o.from.slice(0, 7)) return;
      await s.op(k, "repay_loan", { loanId: "cp-line", date: `${m}-01`, principal: "0", bankAccountId: "BANK" }, { maker: TREASURER, optional: true });
    }, 15);
    s.at(k, end, "cash", () => this.cash(end), 80);
  }

  private unpaid = new Map<string, { journalId: string; gross: bigint }>();
  private feeInvoice(date: string, client: string, net: bigint, account: string, description: string, collectAfter: number | null) {
    const s = this.s, k = this.key, p = BANK.parties.find((x) => x.id === client)!;
    const price = (net + 50n) / 100n;
    if (price <= 0n) return;
    s.at(k, date, `invoice ${client}`, async () => {
      const plan = await s.op(k, "issue_sales_invoice", { partyId: client, date, placeOfSupply: p.state,
        lines: [{ description, hsn: "9971", qty: "1", price: price.toString(), gstRate: "18", revenueAccount: account }] });
      const inv = plan!.data as { journalId: string; total: string; number: string };
      if (collectAfter === null) { this.unpaid.set(client, { journalId: inv.journalId, gross: BigInt(inv.total) }); return; }
      s.receipt(k, addDays(date, collectAfter), `RCPT-${inv.number.replaceAll("/", "-")}`, client, inv.journalId, BigInt(inv.total), bp(price * 100n, 1000), `Receipt against invoice ${inv.number}`);
    }, 35);
  }

  private lasMonth(m: string) {
    const s = this.s, k = this.key, fy = fyIndex(`${m}-01`), end = monthEnd(m);
    const target = cr((LAS_BOOK[fy]! + (LAS_BOOK[fy + 1]! - LAS_BOOK[fy]!) * fyMonth(m) / 12));
    // Interest for the last month collected on the 5th, net of the borrower's TDS u/s 194A.
    s.at(k, `${m}-05`, "LAS interest", async () => {
      for (const b of BORROWERS) {
        const due = this.lasInterest.get(b)!;
        if (!due || (b === "w-kapoor" && this.kapoorDefaulted)) continue;
        if (b === "w-kapoor" && m >= "2020-08") { this.kapoorDefaulted = true; continue; }
        const tds = bp(due, 1000);
        await s.gl(k, `${m}-05`, `LASINT-RCPT-${b}-${m}`, `Interest received on loan against securities, net of TDS u/s 194A`, "receipt", [
          line("BANK", due - tds), line("TDSREC", tds, { party: b }), line("LAS", -due, { party: b })]);
        this.lasInterest.set(b, 0n);
      }
    }, 20);
    s.at(k, `${m}-15`, "LAS book", async () => {
      const live = BORROWERS.filter((b) => !(b === "w-kapoor" && (this.kapoorDefaulted || m >= "2020-07")));
      const book = [...this.las.values()].reduce((t, v) => t + v, 0n);
      const delta = ((target - book) / cr(1)) * cr(1);
      if (delta > 0n) {
        await s.ensureCash(k, `${m}-15`, delta);
        const b = live[Math.floor(unit(`lasd/${m}`) * live.length)]!;
        await s.gl(k, `${m}-15`, `LAS-DISB-${m}`, `Loan against listed shares and mutual fund units disbursed (drawing power within 50% LTV)`, "payment", [
          line("LAS", delta, { party: b }), line("BANK", -delta)]);
        this.las.set(b, this.las.get(b)! + delta);
      } else if (delta < 0n) {
        let left = -delta;
        for (const b of [...live].sort((x, y) => Number(this.las.get(y)! - this.las.get(x)!))) {
          if (!left) break;
          const pay = this.las.get(b)! < left ? this.las.get(b)! : left;
          if (!pay) continue;
          await s.gl(k, `${m}-15`, `LAS-REPAY-${b}-${m}`, `Loan against securities repaid by the borrower`, "receipt", [line("BANK", pay), line("LAS", -pay, { party: b })]);
          this.las.set(b, this.las.get(b)! - pay);
          left -= pay;
        }
      }
    }, 50);
    s.at(k, end, "LAS accrual", async () => {
      const lines = [];
      let total = 0n;
      for (const b of BORROWERS) {
        if (b === "w-kapoor" && m >= "2020-10") continue;   // stage 3: interest no longer recognised
        const i = bp(this.las.get(b)! + this.lasInterest.get(b)!, 1075) / 12n;
        if (!i) continue;
        lines.push(line("LAS", i, { party: b }));
        this.lasInterest.set(b, this.lasInterest.get(b)! + i);
        total += i;
      }
      if (total) await s.gl(k, end, `LASINT-${m}`, `Interest accrued on loans against securities for ${m} at 10.75% p.a.`, "journal", [...lines,
        line("LASINT", -total, { cc: "CC-WEALTH", pc: "PC-WEALTH" })]);
    }, 70);
    if (m === "2021-01") s.at(k, "2021-01-20", "Kapoor recovery", async () => {
      const owed = this.las.get("w-kapoor")! + this.lasInterest.get("w-kapoor")!, got = bp(owed, 7000);
      await s.gl(k, "2021-01-20", "LAS-KAPOOR-INVOKE", "Pledge invoked: securities of Kapoor Holdings Pvt Ltd sold on the exchange, proceeds applied to the loan", "receipt", [
        line("BANK", got), line("LAS", -got, { party: "w-kapoor" })]);
      this.las.set("w-kapoor", owed - got); this.lasInterest.set("w-kapoor", 0n);
    });
    if (m === "2021-03") s.at(k, "2021-03-25", "Kapoor write-off", async () => {
      const rest = this.las.get("w-kapoor")!;
      if (rest <= 0n) return;
      await s.gl(k, "2021-03-25", "LAS-KAPOOR-WO", "Shortfall on the Kapoor Holdings loan written off after the pledge was invoked (board approval)", "journal", [
        line("BADDEBT", rest, { cc: "CC-WEALTH", pc: "PC-WEALTH" }), line("LAS", -rest, { party: "w-kapoor" })]);
      this.las.set("w-kapoor", 0n);
    });
    if (m === "2023-07") s.at(k, "2023-07-14", "recovery", async () => {
      await s.gl(k, "2023-07-14", "LAS-KAPOOR-RECOVERY", "Recovery of the written-off Kapoor Holdings loan under a settlement agreement", "receipt", [
        line("BANK", cr(4)), line("OTHINC", -cr(4), { cc: "CC-WEALTH", pc: "PC-WEALTH" })]);
    });
    if (m.endsWith("-03")) s.at(k, end, "ECL", async () => {
      const book = [...this.las.values()].reduce((t, v) => t + v, 0n) + [...this.lasInterest.values()].reduce((t, v) => t + v, 0n);
      const want = bp(book, fy === 4 ? 90 : 50), have = -(await s.balance(k, "ECLPROV")), diff = want - have;
      if (diff) await s.gl(k, end, `ECL-${m}`, `Expected credit loss allowance on loans against securities (${fy === 4 ? "0.90" : "0.50"}% of the book)`, "journal", [
        line("ECLEXP", diff, { cc: "CC-RISK", pc: "PC-WEALTH" }), line("ECLPROV", -diff)]);
    }, 89);
  }

  private investments(m: string) {
    const s = this.s, k = this.key, fy = fyIndex(`${m}-01`), end = monthEnd(m);
    const buy = (instrumentId: string, quantity: string, amount: bigint, date: string) =>
      s.op(k, "buy_investment", { instrumentId, quantity, amount: rupees(amount), date, bankAccountId: "BANK" }, { maker: TREASURER });
    const sell = (instrumentId: string, quantity: string, amount: bigint, date: string) =>
      s.op(k, "sell_investment", { instrumentId, quantity, proceeds: rupees(amount), date, bankAccountId: "BANK" }, { maker: TREASURER });
    if (m.endsWith("-06") && fy <= 9) s.at(k, `${m}-15`, "G-sec", async () => {
      const face = cr(fy === 0 ? 150 : 50);
      await s.ensureCash(k, `${m}-15`, face);
      await buy("gsec-2028", (face / 10_000n).toString(), face, `${m}-15`);
      this.gsecFace += face;
    }, 45);
    if ((m.endsWith("-01") || m.endsWith("-07")) && this.gsecFace > 0n) s.at(k, `${m}-08`, "G-sec coupon", async () => {
      await s.op(k, "record_investment_income", { instrumentId: "gsec-2028", kind: "interest", amount: rupees(bp(this.gsecFace, 717) / 2n), date: `${m}-08`, bankAccountId: "BANK" }, { maker: TREASURER });
    }, 45);
    if (["04", "07", "10", "01"].includes(m.slice(5))) s.at(k, `${m}-03`, "T-bills", async () => {
      const face = cr(Math.round(80 * grow(fy, 6))), units = Number(face / 10_000n);
      await s.ensureCash(k, `${m}-03`, bp(face, 9840));
      await buy("tbill-91d", String(units), bp(face, 9840), `${m}-03`);
      this.tbill = { units, face };
      const due = addDays(`${m}-03`, 91);
      const bill = this.tbill;
      s.at(k, due, "T-bill maturity", async () => { await sell("tbill-91d", String(bill.units), bill.face, due); this.tbill = null; }, 12);
    }, 60);
    if (m === "2017-05") s.at(k, "2017-05-10", "ETF", async () => { await this.buyEtf(cr(40), "2017-05-10"); });
    if (m === "2020-03") s.at(k, "2020-03-25", "ETF", async () => { await this.buyEtf(cr(30), "2020-03-25"); });
    if (m === "2021-10") s.at(k, "2021-10-18", "ETF sale", async () => {
      const units = Math.floor(this.etfUnits * 0.4);
      await sell("nifty-etf", String(units), BigInt(Math.round(units * etfPrice("2021-10-18") * 100)), "2021-10-18");
      this.etfUnits -= units;
    });
    if (m.endsWith("-08") && this.etfUnits > 0) s.at(k, `${m}-12`, "ETF dividend", async () => {
      await s.op(k, "record_investment_income", { instrumentId: "nifty-etf", kind: "dividend", amount: rupees(BigInt(Math.round(this.etfUnits * etfPrice(`${m}-12`) * 1.1))), date: `${m}-12`, bankAccountId: "BANK" }, { maker: TREASURER });
    });
    if (end === fyEnd(end) || m === "2026-09") s.at(k, end, "fair value", async () => {
      const prices = [{ instrumentId: "liquid-fund", date: end, price: nav(end).toFixed(4), source: "AMFI NAV (synthetic)" },
        { instrumentId: "nifty-etf", date: end, price: etfPrice(end).toFixed(2), source: "Exchange closing price (synthetic)" },
        { instrumentId: "tbill-91d", date: end, price: "99.4500", source: "FBIL T-bill valuation (synthetic)" }];
      await s.cell.investments.recordPrices(s.t[k], "company", TREASURER, prices);
      for (const id of ["liquid-fund", "nifty-etf", "tbill-91d"]) await s.op(k, "revalue_investments", { asOf: end, instrumentId: id }, { maker: TREASURER, optional: true });
    }, 88);
  }

  private async buyEtf(amount: bigint, date: string) {
    const price = etfPrice(date), units = Math.floor(Number(amount / 100n) / price);
    await this.s.ensureCash("bank", date, amount);
    await this.s.op("bank", "buy_investment", { instrumentId: "nifty-etf", quantity: String(units), amount: rupees(BigInt(Math.round(units * price * 100))), date, bankAccountId: "BANK" }, { maker: TREASURER });
    this.etfUnits += units;
  }

  private async cash(date: string) {
    const s = this.s, bank = await s.balance("bank", "BANK");
    if (bank < cr(60)) { await this.liquidity(date, cr(150) - bank); return; }
    if (bank <= cr(250)) return;
    let surplus = bank - cr(150);
    if (this.cp > 0n) {
      const repay = ((surplus < this.cp ? surplus : this.cp) / cr(5)) * cr(5);
      if (repay > 0n) {
        await s.op("bank", "repay_loan", { loanId: "cp-line", date, principal: rupees(repay), bankAccountId: "BANK" }, { maker: TREASURER });
        this.cp -= repay; surplus -= repay;
      }
    }
    if (surplus > cr(10)) {
      const price = nav(date), units = Math.floor(Number(surplus / 100n) / price * 10_000) / 10_000;
      await s.op("bank", "buy_investment", { instrumentId: "liquid-fund", quantity: units.toFixed(4), amount: rupees(BigInt(Math.round(units * price * 100))), date, bankAccountId: "BANK" }, { maker: TREASURER });
      this.liquidUnits = Math.round((this.liquidUnits + units) * 10_000) / 10_000;
    }
  }

  private async ncd(loanId: string, reference: string, sanction: string, maturity: string, limit: bigint, annual: string, drawOn: string) {
    const s = this.s;
    await s.cell.loans.setLoan(s.t.bank, "company", TREASURER, { loanId, lender: "NCD holders (through Seaview Debenture Trustee Ltd)", partyId: null, kind: "term_loan", reference,
      sanctionDate: sanction, maturityDate: maturity, limit: limit.toString(), rate: { type: "fixed", annual, benchmark: null, spread: null }, dayCount: "ACT/365",
      repayment: { method: "bullet", instalments: 1, everyMonths: 12, firstDue: maturity }, security: "Unsecured, rated AA (synthetic)", covenants: [] });
    await s.op("bank", "draw_loan", { loanId, amount: rupees(limit), date: drawOn, bankAccountId: "BANK" }, { maker: TREASURER });
    await s.op("bank", "pay_loan_fee", { loanId, amount: rupees(bp(limit, 20)), date: drawOn, bankAccountId: "BANK" }, { maker: TREASURER });
  }

  private opening(m: string) {
    const s = this.s, k = this.key, d = `${m}-01`;
    s.at(k, d, "opening", async () => {
      await s.gl(k, d, "OPEN-CAPITAL", "Equity share capital: 50 crore shares of ₹10 issued to Aster Holdings Ltd at formation", "opening", [line("BANK", cr(500)), line("CAPITAL", -cr(500))]);
      const t = s.t.bank, inst = (instrumentId: string, name: string, kind: string, classification: string, term: string, priceSource: string | null, maxPriceAgeDays: number) =>
        s.cell.investments.setInstrument(t, "company", TREASURER, { instrumentId, name, isin: null, kind: kind as never, classification: classification as never, term: term as never,
          holder: BANK.legalName, custodian: "Synthetic Custodial Services Ltd", account: "SCSL-ACM-001", priceSource, maxPriceAgeDays });
      await inst("gsec-2028", "7.17% Government of India Stock 2028 (synthetic)", "bond", "amortised_cost", "non_current", null, 400);
      await inst("tbill-91d", "91-day Treasury Bills (rolling, synthetic)", "bond", "fvtpl", "current", "FBIL T-bill valuation (synthetic)", 10);
      await inst("liquid-fund", "Lotus Liquid Fund – Direct Growth (synthetic)", "mutual_fund", "fvtpl", "current", "AMFI NAV (synthetic)", 10);
      await inst("nifty-etf", "Synthetic Nifty 50 index ETF", "equity", "fvtpl", "current", "Exchange closing price (synthetic)", 10);
      await s.cell.loans.setLoan(t, "company", TREASURER, { loanId: "cp-line", lender: "Commercial paper programme (364-day, synthetic)", partyId: null, kind: "working_capital",
        reference: "CP programme rated A1+", sanctionDate: "2016-03-30", maturityDate: "2027-03-31", limit: cr(800).toString(),
        rate: { type: "floating", annual: "7.4", benchmark: "91-day T-bill", spread: "1.1" }, dayCount: "ACT/365",
        repayment: { method: "bullet", instalments: 1, everyMonths: 12, firstDue: "2027-03-31" }, security: null, covenants: [] });
    }, 1);
    s.at(k, "2016-05-02", "security deposit", async () => {
      await s.gl(k, "2016-05-02", "SECDEP-BKC", "Security deposit for the Bandra Kurla Complex office lease (nine years)", "payment", [line("SECDEP", cr(12)), line("BANK", -cr(12))]);
    }, 30);
    s.at(k, "2016-05-10", "fit-out", async () => {
      await s.buyAsset(k, { date: "2016-05-10", ref: "FA-FITOUT-BKC", name: "Bandra Kurla Complex office fit-out", assetClass: "Leasehold improvements", cost: cr(42), gstBp: 1800,
        vendor: "v-fitout", life: 120, location: "Mumbai", evidence: "Completion certificate from the architect" });
      await s.buyAsset(k, { date: "2016-05-10", ref: "FA-FURN-BKC", name: "Office furniture, Bandra Kurla Complex", assetClass: "Furniture and fixtures", cost: cr(6), gstBp: 1800,
        vendor: "v-fitout", life: 120, location: "Mumbai", evidence: "Delivery and installation note" });
    }, 40);
  }
}
