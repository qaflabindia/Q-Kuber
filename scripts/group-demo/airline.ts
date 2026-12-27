/**
 * Aster Airways Ltd, the airline (76% owned).
 *
 * Revenue: tickets sold through agency settlement (BSP) and a payment gateway are held as forward
 * sales (unearned transportation revenue) and recognised when flown; 2% of passenger revenue is
 * deferred as loyalty points and released on redemption and breakage; cargo through sales-module
 * GST invoices to forwarders (collected net of TDS u/s 194C); holiday packages with TCS on overseas
 * tours from October 2020.
 * Costs: fuel (outside GST; suppliers' TCS until June 2021, then the airline's TDS u/s 194Q),
 * airport and navigation charges, maintenance, catering, distribution, payroll by cost centre,
 * insurance (prepaid), deferred heavy maintenance and pilot training, spares and amenity stock.
 * Fleet: six owned aircraft and ground equipment at the opening; purchases financed 80% by term
 * loans; two aircraft sold in December 2023; leased aircraft as operating leases until March 2019
 * and under Ind AS 116 (right-of-use asset and lease liability) from April 2019.
 * Funding: an opening term loan, a working capital facility, the pandemic emergency credit line and
 * the holding company's loan (in holding.ts).
 */
import { BILL_DIM, DOC_DIM, DUE_DIM } from "@kuber/gl";
import { AIRLINE, TREASURER, addDays, addMonths, bp, cr, day, fyIndex, fyLabel, fyMonth, line, monthEnd, rupees } from "./model.ts";
import type { Activity, GroupSeed } from "./engine.ts";
import { unit } from "./bank.ts";

const ANNUAL = [4800, 5420, 6050, 6380, 2350, 4350, 7600, 8950, 9700, 10450, 10900];
const SEASON = [1.02, 1.12, 1.0, 0.88, 0.86, 0.9, 1.0, 1.08, 1.08, 1.02, 0.98, 1.06];
const SHAPE: Record<number, number[]> = {
  4: [0.05, 0.25, 0.45, 0.55, 0.65, 0.8, 1.05, 1.3, 1.5, 1.55, 1.45, 0.9],
  5: [0.9, 0.4, 0.6, 0.85, 0.95, 1.0, 1.1, 1.2, 1.25, 0.85, 1.05, 1.15],
};
const FUEL = [0.36, 0.38, 0.42, 0.4, 0.3, 0.38, 0.46, 0.42, 0.4, 0.38, 0.37];
const PAYROLL = [520, 580, 640, 700, 560, 610, 760, 880, 960, 1040, 1100];
const FD_RATE = [710, 680, 700, 650, 520, 500, 650, 720, 710, 680, 660];
const MIX = { dom: 0.6, intl: 0.19, cargo: 0.08, ancil: 0.07, holidays: 0.04 };
const FORWARDERS = ["f-globe", "f-swift", "f-himalaya"];
const grow = (fy: number, pct: number) => Math.pow(1 + pct / 100, Math.max(fy, 0));
const OPENING_FLEET = ["VT-ASA", "VT-ASB", "VT-ASC", "VT-ASD", "VT-ASE", "VT-ASF"];
const PURCHASES: [string, number, number, string][] = [
  ["2017-09-18", 2, 420, "State Mercantile Bank Ltd"], ["2018-11-12", 2, 435, "Coastal Commercial Bank Ltd"], ["2019-08-20", 1, 450, "State Mercantile Bank Ltd"],
  ["2022-10-17", 2, 480, "Export credit facility (ECA-backed, synthetic)"], ["2023-06-12", 2, 495, "Coastal Commercial Bank Ltd"], ["2024-01-22", 1, 495, "State Mercantile Bank Ltd"],
  ["2024-09-16", 2, 505, "Export credit facility (ECA-backed, synthetic)"], ["2025-08-11", 2, 515, "Coastal Commercial Bank Ltd"],
];
interface Lease { id: string; payment: bigint; months: number; rate: number; start: string; liability: bigint; rou: bigint; paid: number }
interface Stock { itemId: string; name: string; unit: string; cost: number; pct: number; vendor: string; account: string; issuePct: number; onHand: number; received: number; location: string }

/** A due date `n` months after `iso`, the day kept and clamped to the month end (as the loans module does). */
const shift = (iso: string, n: number) => day(addMonths(iso.slice(0, 7), n), Number(iso.slice(8)));
const pv = (payment: bigint, annualPct: number, months: number) => {
  const r = annualPct / 1200;
  return BigInt(Math.round(Number(payment) * (1 - Math.pow(1 + r, -months)) / r));
};

export class Airline implements Activity {
  readonly key = "airline" as const;
  private wc = 0n;
  private loyaltyAdded = 0n;
  private leases: Lease[] = [];
  private fleet = new Map<string, string>();
  private bought = 0;
  private loans: { loanId: string; firstDue: string; everyMonths: number; instalments: number; estimate: bigint; moratorium?: string }[] = [];
  private stock: Stock[] = [
    { itemId: "spares-kit", name: "Rotable and expendable spares kits", unit: "kit", cost: 500_000, pct: 0.018, vendor: "v-spares", account: "SPARESCONS", issuePct: 0.95, onHand: 0, received: 0, location: "DEL-STORES" },
    { itemId: "amenity-box", name: "In-flight amenity and dry catering stores", unit: "box", cost: 40_000, pct: 0.004, vendor: "v-catering", account: "CATERING", issuePct: 0.97, onHand: 0, received: 0, location: "DEL-STORES" },
  ];
  constructor(private readonly s: GroupSeed) {}

  revenue(m: string) {
    const fy = fyIndex(`${m}-01`), annual = ANNUAL[fy] ?? ANNUAL.at(-1)!, shape = SHAPE[fy], i = fyMonth(m);
    const weight = shape ? shape[i]! * 12 / shape.reduce((t, x) => t + x, 0) : SEASON[i]!;
    return cr(annual / 12 * weight * (m === "2020-03" ? 0.6 : 1) * (0.97 + 0.06 * unit(`air/${this.s.o.seed}/${m}`)));
  }
  /** Passenger and ancillary revenue of the flights in a month, by stream. */
  private flown(m: string) {
    const R = this.revenue(m);
    return { dom: bp(R, MIX.dom * 10_000), intl: bp(R, MIX.intl * 10_000), ancil: bp(R, MIX.ancil * 10_000) };
  }

  async liquidity(date: string, need: bigint) {
    const draw = ((need + cr(25) - 1n) / cr(25)) * cr(25), room = cr(1800) - this.wc, amount = draw < room ? draw : room;
    if (amount <= 0n) return;
    await this.s.op("airline", "draw_loan", { loanId: "wc-facility", amount: rupees(amount), date, bankAccountId: "BANK" }, { maker: TREASURER });
    this.wc += amount;
  }

  month(m: string) {
    const s = this.s, k = this.key, fy = fyIndex(`${m}-01`), end = monthEnd(m), R = this.revenue(m);
    if (m === s.o.from.slice(0, 7)) this.opening(m);

    // ---- tickets: sold ahead (forward sales), recognised when flown
    s.at(k, day(m, 27), "ticket sales", async () => {
      const now = this.flown(m), next = this.flown(addMonths(m, 1));
      const sold = { dom: bp(now.dom, 4500) + bp(next.dom, 5500), intl: bp(now.intl, 4500) + bp(next.intl, 5500), ancil: bp(now.ancil, 4500) + bp(next.ancil, 5500) };
      for (const [party, share, days] of [["bsp", 5500, 15], ["gateway", 4500, 3]] as const) {
        const dom = bp(sold.dom, share), intl = bp(sold.intl, share), ancil = bp(sold.ancil, share), net = dom + intl + ancil;
        const tax = [...s.gst(dom + intl, 500, false), ...s.gst(ancil, 1800, false)];
        const gross = net - tax.reduce((t, l) => t + BigInt(l.amount), 0n), ref = `TKT-${party.toUpperCase()}-${m}`, date = day(m, 27);
        const id = await s.gl(k, date, ref, `Tickets sold in ${m} through ${party === "bsp" ? "agency settlement (BSP)" : "the website and app (payment gateway)"}: held as forward sales until flown`, "sales", [
          line("DEBTORS", gross, { party, dims: { [DOC_DIM]: ref, [DUE_DIM]: addDays(date, days) } }), line("FWDSALES", -net), ...tax]);
        this.settle(addDays(date, days), `${ref}-STL`, party, id, gross, party === "gateway" ? 120 : 0, `Settlement of ${ref}`);
      }
    }, 40);
    s.at(k, end, "flown revenue", async () => {
      const f = this.flown(m), loyalty = bp(f.dom, 200) + bp(f.intl, 200);
      this.loyaltyAdded = loyalty;
      await s.gl(k, end, `FLOWN-${m}`, `Revenue recognised for flights operated in ${m}; 2% of passenger revenue allocated to Aster Miles points`, "journal", [
        line("FWDSALES", f.dom + f.intl + f.ancil), line("PAXDOM", -(f.dom - bp(f.dom, 200)), { cc: "CC-COMM", pc: "PC-DOM" }),
        line("PAXINTL", -(f.intl - bp(f.intl, 200)), { cc: "CC-COMM", pc: "PC-INTL" }), line("ANCIL", -f.ancil, { cc: "CC-COMM", pc: "PC-DOM" }), line("LOYALTYLIAB", -loyalty)]);
    }, 62);
    s.at(k, end, "loyalty", async () => {
      const redeemed = m.endsWith("-03") ? bp(-(await s.balance(k, "LOYALTYLIAB")), 1800) : bp(this.loyaltyAdded, 7500);
      if (redeemed > 0n) await s.gl(k, end, `MILES-${m}`, m.endsWith("-03") ? `Aster Miles: redemptions for ${m} and expected breakage on points outstanding at the year end` : `Aster Miles points redeemed on flights in ${m}`, "journal", [
        line("LOYALTYLIAB", redeemed), line("LOYALTYREV", -redeemed, { cc: "CC-COMM", pc: "PC-LOYALTY" })]);
    }, 63);

    // ---- cargo: GST invoices through the sales module, forwarders deduct TDS u/s 194C
    const cargo = bp(R, MIX.cargo * 10_000);
    FORWARDERS.forEach((f, i) => {
      const date = day(m, 10 + i * 7), p = AIRLINE.parties.find((x) => x.id === f)!, net = bp(cargo, [4500, 3500, 2000][i]!), price = (net + 50n) / 100n;
      s.at(k, date, `cargo ${f}`, async () => {
        const plan = await s.op(k, "issue_sales_invoice", { partyId: f, date, placeOfSupply: p.state,
          lines: [{ description: `Air freight and cargo handling, consolidated airway bills for ${m}`, hsn: "9965", qty: "1", price: price.toString(), gstRate: "18", revenueAccount: "CARGO" }] });
        const inv = plan!.data as { journalId: string; total: string; number: string };
        s.receipt(k, addDays(date, 30), `RCPT-${inv.number.replaceAll("/", "-")}`, f, inv.journalId, BigInt(inv.total), bp(price * 100n, 200), `Receipt against invoice ${inv.number}`);
      }, 35);
    });

    // ---- Aster Holidays: packages through the gateway; TCS u/s 206C(1G) on overseas tours from October 2020
    s.at(k, day(m, 24), "holidays", async () => {
      const net = bp(R, MIX.holidays * 10_000), date = day(m, 24), ref = `HOL-${m}`;
      const tax = s.gst(net, 500, false), gst = -tax.reduce((t, l) => t + BigInt(l.amount), 0n);
      const tcs = date >= "2020-10-01" ? bp(bp(net + gst, 4000), 500) : 0n, gross = net + gst + tcs;
      const id = await s.gl(k, date, ref, `Holiday packages sold in ${m}${tcs ? "; TCS collected on overseas tour packages" : ""}`, "sales", [
        line("DEBTORS", gross, { party: "gateway", dims: { [DOC_DIM]: ref, [DUE_DIM]: addDays(date, 3) } }), line("HOLIDAYS", -net, { cc: "CC-COMM", pc: "PC-HOLIDAYS" }), ...tax,
        ...(tcs ? [line("TCSPAY", -tcs)] : [])]);
      this.settle(addDays(date, 3), `${ref}-STL`, "gateway", id, gross, 120, `Settlement of ${ref}`);
      await s.bill(k, { date, ref: `HOLCOST-${m}`, vendor: "v-dmc", narration: `Hotels, transfers and ground arrangements for holiday packages, ${m}`, gstBp: 500, itc: false,
        lines: [line("HOLCOST", bp(net, 8200), { cc: "CC-COMM", pc: "PC-HOLIDAYS" })] });
    }, 45);

    // ---- operating costs
    const split = (account: string, amount: bigint, cc: string) => [line(account, amount - bp(amount, 2400), { cc, pc: "PC-DOM" }), line(account, bp(amount, 2400), { cc, pc: "PC-INTL" })];
    for (const [i, vendor] of (["v-fuel-bharat", "v-fuel-western"] as const).entries()) {
      const date = day(m, 5 + i * 15);
      s.at(k, date, "fuel", async () => {
        const tcs = date >= "2020-10-01" && date < "2021-07-01" ? 10 : 0;
        await s.bill(k, { date, ref: `FUEL-${vendor.slice(7).toUpperCase()}-${m}`, vendor, narration: `Aviation turbine fuel uplifted, ${i ? "second" : "first"} half of ${m} (outside GST; VAT included)${tcs ? "; TCS u/s 206C(1H) charged by the supplier" : ""}`,
          ...(tcs ? { tcsBp: tcs } : {}), lines: split("FUEL", bp(R, Math.round((FUEL[fy] ?? 0.37) * 5000)), "CC-FLTOPS") });
      }, 50);
    }
    s.at(k, day(m, 8), "airport", async () => {
      await s.bill(k, { date: day(m, 8), ref: `AIRPORT-${m}`, vendor: "v-airports", narration: `Landing, parking and passenger service charges, ${addMonths(m, -1)}`, gstBp: 1800,
        lines: split("AIRPORT", bp(R, 1000), "CC-GROUND") });
      if (m === "2022-03") return;   // March 2022 navigation charges missed: corrected in August 2022 as a prior period error
      await s.bill(k, { date: day(m, 8), ref: `NAV-${m}`, vendor: "v-nav", narration: `Route navigation and terminal navigation charges, ${addMonths(m, -1)}`, gstBp: 1800,
        lines: split("AIRPORT", bp(R, 150), "CC-FLTOPS") });
    });
    if (m === "2022-08") s.at(k, "2022-08-10", "prior period", async () => {
      await s.bill(k, { date: "2022-08-10", ref: "NAV-2022-03-PPE", vendor: "v-nav", voucherType: "journal", gstBp: 1800,
        narration: "Prior period error (Ind AS 8): navigation charges for February 2022 not accrued in FY2021-22; corrected against opening retained earnings",
        lines: [line("PRIORPER", bp(this.revenue("2022-03"), 150))] });
    });
    s.at(k, day(m, 16), "maintenance", async () => {
      await s.bill(k, { date: day(m, 16), ref: `MRO-${m}`, vendor: "v-mro", narration: `Line maintenance, component repairs and engine shop visits, ${m}`, gstBp: 1800,
        lines: [line("MRO", bp(R, 600), { cc: "CC-ENGG" })] });
    });
    s.at(k, day(m, 18), "catering", async () => {
      await s.bill(k, { date: day(m, 18), ref: `CATER-${m}`, vendor: "v-catering", narration: `In-flight meals and buy-on-board supplies, ${m}`, gstBp: 500,
        lines: [line("CATERING", bp(R, 220), { cc: "CC-INFLT", pc: "PC-DOM" })] });
    });
    s.at(k, day(m, 11), "distribution", async () => {
      await s.bill(k, { date: day(m, 11), ref: `GDS-${m}`, vendor: "v-gds", narration: `GDS segment fees and agency incentives, ${addMonths(m, -1)}`, gstBp: 1800,
        lines: [line("DISTRIB", bp(R, 120), { cc: "CC-COMM" })] });
      await s.bill(k, { date: day(m, 11), ref: `ADS-${m}`, vendor: "v-ads", narration: `Advertising and sales promotion, ${m}`, gstBp: 1800,
        lines: [line("MKTG", bp(R, 100), { cc: "CC-COMM" })] });
    });
    s.at(k, `${m}-01`, "hangar and IT", async () => {
      await s.bill(k, { date: `${m}-01`, ref: `HANGAR-${m}`, vendor: "v-hangar", narration: `Hangar and engineering stores rent, Delhi, ${m}`, gstBp: 1800,
        lines: [line("RENT", cr(1.8 * grow(fy, 5)), { cc: "CC-ENGG" })] });
      await s.bill(k, { date: `${m}-01`, ref: `IT-${m}`, vendor: "v-it", narration: `Reservation system hosting, crew rostering and cloud services, ${m}`, gstBp: 1800, tds: "194JT",
        lines: [line("ITCOST", cr(2.2 * grow(fy, 9)), { cc: "CC-CORP" })] });
    });
    const payroll = (total: bigint) => ([["CC-FLTOPS", "PC-DOM", 38], ["CC-ENGG", undefined, 16], ["CC-INFLT", "PC-DOM", 18], ["CC-GROUND", "PC-DOM", 14],
      ["CC-COMM", undefined, 6], ["CC-CARGO", "PC-CARGO", 3], ["CC-CORP", undefined, 5]] as const).map(([cc, pc, pct]) => ({ cc, ...(pc ? { pc } : {}), amount: bp(total, pct * 100) }));
    s.at(k, day(m, 28), "payroll", () => s.payroll(k, day(m, 28), `PAY-${m}`, payroll(cr((PAYROLL[fy] ?? 1100) / 12))));
    s.at(k, day(m, 12), "office", async () => {
      const v = cr(1.2 * grow(fy, 5)), c = cr(0.08);
      await s.gl(k, day(m, 12), `OFFICE-${m}`, "Crew hotels and travel, office administration, utilities; bank charges", "payment", [
        line("TRAVEL", v - v / 3n, { cc: "CC-FLTOPS" }), line("OFFICE", v / 3n, { cc: "CC-CORP" }), line("BANKCHG", c, { cc: "CC-CORP" }), line("BANK", -v - c)]);
    });
    if (m.endsWith("-04")) s.at(k, `${m}-05`, "insurance", async () => {
      const premium = cr(55 * grow(fy, 6));
      await s.bill(k, { date: `${m}-05`, ref: `INS-${m}`, vendor: "v-insurer", narration: `Aviation hull, spares and passenger liability insurance ${fyLabel(`${m}-05`)} (prepaid)`, gstBp: 1800,
        lines: [line("PREPAID", premium)] });
      s.release(k, `${m}-05`, 12, premium, `INS-${m}-AMORT`, "Aviation insurance expensed", (a) => [line("INSURANCE", a, { cc: "CC-FLTOPS" }), line("PREPAID", -a)]);
    }, 30);
    if (m.endsWith("-03")) {
      s.at(k, end, "audit fee", async () => {
        await s.bill(k, { date: end, ref: `AUDIT-${m}`, vendor: "v-audit", narration: `Statutory and tax audit fee ${fyLabel(end)}`, gstBp: 1800,
          lines: [line("AUDITFEE", cr(1.5 * grow(fy, 6)), { cc: "CC-CORP" })] });
      }, 60);
      s.at(k, day(m, 26), "CSR", async () => {
        const last = s.pbt("airline", fy - 1);
        if (last <= 0n) return;
        const csr = bp(last, 200);
        await s.gl(k, day(m, 26), `CSR-${m}`, `CSR spend under s.135 for ${fyLabel(end)}: aviation skilling scholarships`, "payment", [line("CSR", csr, { cc: "CC-CORP" }), line("BANK", -csr)]);
      }, 60);
    }

    // ---- deferred revenue expenditure: pilot type-rating batches and heavy maintenance (C-checks)
    if (m.endsWith("-10")) s.at(k, `${m}-14`, "training", async () => {
      const cost = cr(16 * grow(fy, 5));
      await s.bill(k, { date: `${m}-14`, ref: `TRAIN-${m}`, vendor: "v-training", narration: `Type-rating and simulator training for a pilot batch, ${m} (deferred over the three-year bond)`, gstBp: 1800,
        lines: [line("DEFTRAIN", cost)] });
      s.release(k, `${m}-14`, 36, cost, `TRAIN-${m}-AMORT`, "Deferred pilot training amortised", (a) => [line("DEFAMORT", a, { cc: "CC-FLTOPS" }), line("DEFTRAIN", -a)]);
    });
    if (m.endsWith("-02") && m >= "2017-02") s.at(k, `${m}-21`, "C-check", async () => {
      const cost = cr(38 * grow(fy, 5)), reimb = bp(cost, 6000), held = await s.balance(k, "MRESERVE"), back = held < reimb ? held : reimb;
      await s.bill(k, { date: `${m}-21`, ref: `CCHECK-${m}`, vendor: "v-mro", narration: `Heavy maintenance (C-check) on two aircraft, ${m}: deferred over the five-year check interval`, gstBp: 1800,
        lines: [line("DEFMAINT", cost)] });
      s.release(k, `${m}-21`, 60, cost, `CCHECK-${m}-AMORT`, "Deferred heavy maintenance amortised", (a) => [line("DEFAMORT", a, { cc: "CC-ENGG" }), line("DEFMAINT", -a)]);
      if (back > 0n) await s.gl(k, `${m}-21`, `MRES-REIMB-${m}`, "Maintenance reserve reimbursed by the lessor against the C-check on leased aircraft", "receipt", [line("BANK", back), line("MRESERVE", -back)]);
    });

    // ---- stock: spares and amenity stores received (goods received, then the supplier's bill) and issued
    for (const st of this.stock) {
      const date = day(m, 9), issueOn = day(m, 25);
      s.at(k, date, `receive ${st.itemId}`, async () => {
        const cost = Math.round(st.cost * grow(fy, 4)), qty = Math.max(1, Math.floor(Number(bp(R, st.pct * 10_000) / 100n) / cost)), value = BigInt(qty * cost) * 100n, ref = `GRN-${st.itemId.toUpperCase()}-${m}`;
        await s.op(k, "receive_stock", { itemId: st.itemId, qty: String(qty), location: st.location, date, value: rupees(value), reference: ref });
        st.onHand += qty; st.received = qty;
        await s.bill(k, { date, ref: `${ref}-BILL`, vendor: st.vendor, narration: `${st.name}: supplier's invoice matched to ${ref}`, gstBp: 1800, lines: [line("GRNI", value)] });
      }, 45);
      s.at(k, issueOn, `issue ${st.itemId}`, async () => {
        const qty = Math.min(st.onHand - 1, Math.round(st.received * st.issuePct + st.onHand * 0.002));
        if (qty <= 0) return;
        await s.op(k, "issue_stock", { itemId: st.itemId, qty: String(qty), location: st.location, date: issueOn, debitAccount: st.account, reference: `Issued to the line and hangars, ${m}` });
        st.onHand -= qty;
      }, 50);
    }

    // ---- leases: operating lease rentals until March 2019, Ind AS 116 from April 2019
    if (m < "2019-04") s.at(k, `${m}-01`, "lease rentals", async () => {
      await s.bill(k, { date: `${m}-01`, ref: `LEASE-${m}`, vendor: "v-lessor", narration: `Aircraft operating lease rentals, eight aircraft, ${m} (TDS u/s 195)`,
        lines: split("LEASERENT", cr(2.6 * 8), "CC-FLTOPS") });
    });
    if (m === "2019-04") s.at(k, "2019-04-01", "Ind AS 116", () => this.newLease("LEASE-A", "2019-04-01", cr(21.6), 96, 8.5,
      "Ind AS 116 transition (modified retrospective): right-of-use asset equal to the lease liability for eight leased aircraft"), 5);
    if (m === "2023-04") s.at(k, "2023-04-01", "new leases", () => this.newLease("LEASE-B", "2023-04-01", cr(12.8), 144, 9,
      "Four aircraft inducted on twelve-year leases: right-of-use asset and lease liability at the present value of the rentals"), 5);
    s.at(k, end, "lease accounting", async () => {
      for (const l of this.leases) {
        if (l.paid >= l.months) continue;
        const interest = BigInt(Math.round(Number(l.liability) * l.rate / 1200)), principal = l.payment - interest, tds = bp(l.payment, 1000);
        await s.ensureCash(k, end, l.payment);
        await s.gl(k, end, `${l.id}-PAY-${m}`, `Lease rental for ${m} paid to Emerald Aviation Leasing DAC: interest on the lease liability and repayment; TDS u/s 195`, "payment", [
          line("LEASEINT", interest, { cc: "CC-FLTOPS" }), line("LEASELIAB", principal), line("TDSPAY", -tds), line("BANK", tds - l.payment)]);
        const dep = l.rou / BigInt(l.months);
        await s.gl(k, end, `${l.id}-DEP-${m}`, `Depreciation of the right-of-use asset ${l.id}, ${m}`, "journal", [line("ROUDEPEXP", dep, { cc: "CC-FLTOPS" }), line("ROUDEP", -dep)]);
        l.liability -= principal; l.paid++;
      }
      const leased = m >= "2023-04" ? 12 : 8, reserve = cr(0.35 * leased);
      await s.gl(k, end, `MRES-${m}`, `Maintenance reserve contributions to the lessor, ${leased} aircraft, ${m}`, "payment", [line("MRESERVE", reserve), line("BANK", -reserve)]);
    }, 72);

    // ---- fleet: aircraft purchases on term loans; ground equipment yearly; two aircraft sold
    for (const [date, count, each, lender] of PURCHASES) if (date.slice(0, 7) === m) s.at(k, date, "aircraft", async () => {
      for (let i = 0; i < count; i++) {
        const reg = `VT-AS${"GHIJKLMNOPQRSTUVWXYZ"[this.bought++]}`;
        await this.termLoan(`tl-${reg.toLowerCase()}`, lender, `Aircraft term loan, ${reg}`, date, bp(cr(each), 8000), "emi", 40, 3, (8.4 + fyIndex(date) * 0.05).toFixed(2));
        const id = await s.buyAsset(k, { date, ref: `FA-${reg}`, name: `Aircraft ${reg} (narrow-body, delivered ${date})`, assetClass: "Aircraft", cost: cr(each), gstBp: 500,
          life: 240, location: "Delhi", evidence: "Certificate of airworthiness and DGCA registration" });
        this.fleet.set(reg, id);
      }
    }, 30);
    if (m.endsWith("-07")) s.at(k, `${m}-15`, "GSE", async () => {
      await s.buyAsset(k, { date: `${m}-15`, ref: `FA-GSE-${m}`, name: `Ground support equipment ${fyLabel(`${m}-15`)} (tugs, ground power units, loaders)`, assetClass: "Ground support equipment",
        cost: cr(18 * grow(fy, 6)), gstBp: 1800, vendor: "v-gse", life: 96, location: "Delhi", evidence: "Delivery and commissioning report" });
    }, 45);
    if (m === "2023-12") s.at(k, "2023-12-15", "aircraft sale", async () => {
      for (const reg of OPENING_FLEET.slice(0, 2)) {
        await s.op(k, "dispose_asset", { assetId: this.fleet.get(reg)!, date: "2023-12-15", proceeds: rupees(cr(135)),
          reason: `Aircraft ${reg} sold to a secondary-market operator under a sale agreement (fleet renewal)` });
        this.fleet.delete(reg);
      }
    }, 40);

    // ---- borrowings: scheduled instalments; facility interest monthly
    for (const l of this.loans) {
      for (let n = 0; n < l.instalments; n++) {
        const due = shift(l.firstDue, n * l.everyMonths);
        if (due.slice(0, 7) !== m) continue;
        s.at(k, due, `instalment ${l.loanId}`, async () => {
          await s.ensureCash(k, due, l.estimate);
          await s.op(k, "repay_loan", { loanId: l.loanId, date: due, bankAccountId: "BANK" }, { maker: TREASURER });
        }, 90);
      }
      if (l.moratorium && m < l.firstDue.slice(0, 7) && ["03", "06", "09", "12"].includes(m.slice(5))) s.at(k, end, `interest ${l.loanId}`, async () => {
        await s.op(k, "repay_loan", { loanId: l.loanId, date: end, principal: "0", bankAccountId: "BANK" }, { maker: TREASURER, optional: true });
      }, 90);
    }
    s.at(k, `${m}-01`, "facility interest", async () => {
      if (m === s.o.from.slice(0, 7)) return;
      await s.op(k, "repay_loan", { loanId: "wc-facility", date: `${m}-01`, principal: "0", bankAccountId: "BANK" }, { maker: TREASURER, optional: true });
    }, 15);
    if (m === "2020-11") s.at(k, "2020-11-16", "ECLGS", async () => {
      await this.termLoan("eclgs-2020", "State Mercantile Bank Ltd", "Emergency credit line (government guaranteed), two-year moratorium", "2020-11-16", cr(600), "equal_principal", 12, 3, "7.95", "2022-12-31");
    }, 30);

    // ---- intercompany: staff travel sold to Aster Capital Markets
    if (!(m >= "2020-04" && m <= "2020-09")) s.at(k, day(m, 22), "IC travel", async () => {
      const net = cr(0.35 * grow(fy, 8)), tax = bp(net, 500), gross = net + tax, ref = `IC-TRAVEL-${m}`, dims = { ic_ref: ref, [DOC_DIM]: ref }, date = day(m, 22);
      const own = await s.gl(k, date, ref, "Corporate air travel for Aster Capital Markets Ltd staff (monthly statement)", "sales", [
        line("DEBTORS", gross, { party: "ic-capital", dims }), line("PAXDOM", -net, { cc: "CC-COMM", pc: "PC-DOM" }), ...s.gst(net, 500, true)]);
      const theirs = await s.gl("bank", date, ref, "Staff air travel on Aster Airways Ltd (monthly statement)", "purchase", [
        line("TRAVEL", net, { cc: "CC-CORP" }), line("GSTIN", tax), line("CREDITORS", -gross, { party: "ic-airways", dims })]);
      const payOn = addDays(date, 25), pay = `${ref}-PAY`, pd = { ic_ref: pay };
      s.at("bank", payOn, pay, async () => {
        await s.gl("bank", payOn, pay, "Air travel statement paid to Aster Airways Ltd", "payment", [
          line("CREDITORS", gross, { party: "ic-airways", dims: { ...pd, [BILL_DIM]: theirs } }), line("BANK", -gross)]);
        await s.gl(k, payOn, pay, "Air travel statement settled by Aster Capital Markets Ltd", "receipt", [
          line("BANK", gross), line("DEBTORS", -gross, { party: "ic-capital", dims: { ...pd, [BILL_DIM]: own } })]);
      }, 26);
    }, 55);

    // ---- cash: repay the facility from surplus, then deposits; draw when thin
    s.at(k, end, "cash", async () => {
      const bank = await s.balance(k, "BANK");
      if (bank < cr(150)) { const raised = await s.breakFds(k, end, cr(300) - bank); if (raised < cr(300) - bank) await this.liquidity(end, cr(300) - bank - raised); return; }
      let surplus = bank - cr(400);
      if (surplus <= cr(300)) return;
      if (this.wc > 0n) {
        const repay = ((surplus < this.wc ? surplus : this.wc) / cr(25)) * cr(25);
        if (repay > 0n) {
          await s.op(k, "repay_loan", { loanId: "wc-facility", date: end, principal: rupees(repay), interest: "0", bankAccountId: "BANK" }, { maker: TREASURER });
          this.wc -= repay; surplus -= repay;
        }
      }
      if (surplus > cr(300)) await s.placeFd(k, end, (surplus / cr(25)) * cr(25), 12, FD_RATE[fy] ?? 650);
    }, 80);
  }

  /** Settlement of a sale through BSP or the gateway; the gateway keeps its fee (MDR, in basis points). */
  private settle(date: string, ref: string, party: string, billId: string, gross: bigint, mdrBp: number, narration: string) {
    const s = this.s;
    s.at("airline", date, ref, async () => {
      const fee = bp(gross, mdrBp), gst = bp(fee, 1800);
      await s.gl("airline", date, ref, `${narration}${fee ? "; payment gateway fee and GST on it deducted" : ""}`, "receipt", [
        line("BANK", gross - fee - gst), ...(fee ? [line("DISTRIB", fee, { cc: "CC-COMM" }), line("GSTIN", gst)] : []),
        line("DEBTORS", -gross, { party, dims: { [BILL_DIM]: billId } })]);
    }, 25);
  }

  private async newLease(id: string, date: string, payment: bigint, months: number, rate: number, narration: string) {
    const liability = pv(payment, rate, months);
    this.leases.push({ id, payment, months, rate, start: date, liability, rou: liability, paid: 0 });
    await this.s.gl("airline", date, id, narration, "journal", [line("ROU", liability), line("LEASELIAB", -liability)]);
  }

  private async termLoan(loanId: string, lender: string, reference: string, date: string, amount: bigint, method: "emi" | "equal_principal", instalments: number, everyMonths: number,
    annual: string, firstDue?: string) {
    const s = this.s, first = firstDue ?? monthEnd(addMonths(date.slice(0, 7), everyMonths));
    const maturity = shift(first, (instalments - 1) * everyMonths);
    await s.cell.loans.setLoan(s.t.airline, "company", TREASURER, { loanId, lender, partyId: null, kind: "term_loan", reference, sanctionDate: addDays(date, -10), maturityDate: maturity,
      limit: amount.toString(), rate: { type: "floating", annual, benchmark: "1-year MCLR", spread: "0.65" }, dayCount: "ACT/365",
      repayment: { method, instalments, everyMonths, firstDue: first }, security: loanId.startsWith("eclgs") ? "Government guarantee (NCGTC), second charge on current assets" : "Hypothecation of the aircraft",
      covenants: [] });
    await s.op("airline", "draw_loan", { loanId, amount: rupees(amount), date, bankAccountId: "BANK" }, { maker: TREASURER });
    this.loans.push({ loanId, firstDue: first, everyMonths, instalments, estimate: amount / BigInt(instalments) * 2n, ...(firstDue ? { moratorium: first } : {}) });
    // Instalments already in this month's agenda window are scheduled from the next month() call on.
  }

  private opening(m: string) {
    const s = this.s, k = this.key, d = `${m}-01`, t = s.t.airline;
    s.at(k, d, "stock setup", async () => {
      await s.cell.stock.setLocation(t, "company", "controller:arjun", { locationId: "DEL-STORES", name: "Delhi engineering and in-flight stores", active: true });
      for (const st of this.stock) {
        await s.cell.stock.setItem(t, "company", "controller:arjun", { itemId: st.itemId, name: st.name, baseUnit: st.unit, units: [], method: "fifo",
          inventoryAccount: "INVENTORY", cogsAccount: st.account, batchTracked: false, category: "stores", active: true });
        const qty = st.itemId === "spares-kit" ? 1200 : 500;
        await s.op(k, "receive_stock", { itemId: st.itemId, qty: String(qty), location: st.location, date: d, value: rupees(BigInt(qty * st.cost) * 100n), reference: "Opening stock at the start of the books" });
        st.onHand = qty;
      }
    }, 1);
    s.at(k, d, "opening", async () => {
      const ids: [string, bigint][] = [];
      for (const reg of OPENING_FLEET) {
        const id = await s.openingAsset(k, { name: `Aircraft ${reg} (narrow-body, owned)`, assetClass: "Aircraft", life: 180, location: "Delhi" });
        this.fleet.set(reg, id); ids.push([id, cr(300)]);
      }
      ids.push([await s.openingAsset(k, { name: "Ground support equipment (opening)", assetClass: "Ground support equipment", life: 96, location: "Delhi" }), cr(150)]);
      const ppe = ids.reduce((x, [, v]) => x + v, 0n), stock = BigInt(1200 * 500_000 + 500 * 40_000) * 100n;
      const f = this.flown(m), forward = bp(f.dom, 5500) + bp(f.intl, 5500) + bp(f.ancil, 5500), loyalty = cr(45), deposits = cr(60);
      const equity = cr(2000) + cr(460), bank = equity + forward + loyalty - ppe - stock - deposits;
      await s.gl(k, d, "OPENING", "Opening balances at the start of the books (Aster Holdings acquired 76% on this date)", "opening", [
        ...ids.map(([asset, v]) => line("PPE", v, { dims: { asset } })), line("GRNI", stock), line("SECDEP", deposits), line("BANK", bank),
        line("CAPITAL", -cr(2000)), line("RETAINED", -cr(460)), line("FWDSALES", -forward), line("LOYALTYLIAB", -loyalty)]);
      for (const [asset] of ids) await s.op(k, "capitalise_asset", { assetId: asset, availableOn: d, evidence: "In service at the opening of the books; carrying amount brought forward" });
      await s.cell.loans.setLoan(t, "company", TREASURER, { loanId: "wc-facility", lender: "Consortium of banks (lead: State Mercantile Bank Ltd)", partyId: null, kind: "working_capital",
        reference: "Fund-based working capital limit", sanctionDate: "2016-03-15", maturityDate: "2027-03-31", limit: cr(1800).toString(),
        rate: { type: "floating", annual: "9.25", benchmark: "1-year MCLR", spread: "1.10" }, dayCount: "ACT/365",
        repayment: { method: "bullet", instalments: 1, everyMonths: 12, firstDue: "2027-03-31" }, security: "First charge on current assets", covenants: [] });
      await this.termLoan("tl-2014", "Coastal Commercial Bank Ltd", "Term loan for the opening fleet (sanctioned 2014; balance taken over at the opening)", d, cr(900), "emi", 28, 3, "9.10");
    }, 3);
  }
}

