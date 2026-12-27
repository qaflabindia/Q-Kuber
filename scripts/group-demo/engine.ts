/**
 * The engine of the Aster group demo seed. It owns the three workspaces and posts through the
 * platform's own services only: ledger journals, operation plans (each approved by a second,
 * synthetic member), the sales, stock, assets, loans and investments modules, and consolidation.
 *
 * Activities (holding.ts, bank.ts, airline.ts) schedule dated steps month by month; the engine
 * runs each month's steps in date order, then at every 31 March provides tax, certifies the three
 * trial balances, publishes the subsidiaries' packs, lets Kuber consolidate and certify the group,
 * and closes each company's year (closing voucher to retained earnings, period locked).
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { draftProfile, type Account, type Line } from "@kuber/contracts";
import { BILL_DIM, DOC_DIM, DUE_DIM, type BookState } from "@kuber/gl";
import { balancesFromState, type Plan } from "@kuber/ops";
import { ASSET_ACCOUNTS } from "@kuber/assets";
import { SALES_ACCOUNTS } from "@kuber/sales";
import type { Cell } from "../../apps/core/src/cell.ts";
import { configureCentre } from "../../apps/core/src/capabilities/centres.ts";
import {
  AIRLINE, AIRLINE_ACQUISITION, BANK, BANK_FORMATION, BOOK, CHECKER, CONTROLLER, COMMON_ACCOUNTS, FRAMEWORK, GROUP_BOOK, GROUP_ID, HOLDING, OWNER, PEOPLE,
  TDS_BP, TREASURER, addDays, addMonths, bp, cr, day, fyEnd, fyFrom, fyIndex, fyLabel, journalId, line, monthEnd, monthsBetween, random, rupees, show, taxRateBp,
  type Company, type LineOpts,
} from "./model.ts";

export type Key = "holding" | "bank" | "airline";
export const KEYS: Key[] = ["holding", "bank", "airline"];
export interface SeedOptions { from: string; to: string; seed: number; suffix: string; log?: (message: string) => void }
interface Step { date: string; order: number; seq: number; key: Key; label: string; run: () => Promise<void> }
export interface Activity { readonly key: Key; month(month: string): void; liquidity?(date: string, need: bigint): Promise<void> }
interface FdLot { id: string; principal: bigint; rateBp: number; start: string; maturity: string; accrued: bigint; accruedTo: string }

const BANKER = { id: "bk-coastal", name: "Coastal Commercial Bank Ltd" };
const GST_OUT = { cgst: "CGSTOUT", sgst: "SGSTOUT", igst: "IGSTOUT" } as const;

export class GroupSeed {
  readonly t: Record<Key, string>;
  readonly co: Record<Key, Company> = { holding: HOLDING, bank: BANK, airline: AIRLINE };
  readonly rng: ReturnType<typeof random>;
  readonly log: (message: string) => void;
  readonly stats = { journals: 0, plans: 0, skipped: [] as string[] };
  readonly activities = new Map<Key, Activity>();
  readonly links = new Map<Key, string>();
  readonly consolidated: { periodEnd: string; profit: string; owners: string; nci: string; check: string }[] = [];
  private agenda = new Map<string, Step[]>();
  private seq = 0;
  private fds: Record<Key, FdLot[]> = { holding: [], bank: [], airline: [] };
  /** TDS deducted by others from us, by company, fiscal year start and account|party: claimed in the return. */
  private tdsCredits = new Map<string, bigint>();
  private tax: Record<Key, { losses: bigint; provision: Map<number, bigint>; advance: Map<number, bigint>; pbt: Map<number, bigint> }> = {
    holding: { losses: 0n, provision: new Map(), advance: new Map(), pbt: new Map() },
    bank: { losses: 0n, provision: new Map(), advance: new Map(), pbt: new Map() },
    airline: { losses: 0n, provision: new Map(), advance: new Map(), pbt: new Map() },
  };

  constructor(readonly cell: Cell, readonly o: SeedOptions) {
    this.t = { holding: `demo-aster-${o.suffix}`, bank: `demo-aster-capital-${o.suffix}`, airline: `demo-aster-airways-${o.suffix}` };
    this.rng = random(o.seed);
    this.log = o.log ?? ((m) => console.error(m));
  }

  // ================================================================ scheduling
  /** Schedule a step: it runs with its month, in date order, then `order`, then the order scheduled. */
  at(key: Key, date: string, label: string, run: () => Promise<void>, order = 50) {
    if (date < this.o.from || date > this.o.to) return;
    const month = date.slice(0, 7);
    const list = this.agenda.get(month) ?? [];
    list.push({ date, order, seq: this.seq++, key, label, run });
    this.agenda.set(month, list);
  }
  inWindow = (date: string) => date >= this.o.from && date <= this.o.to;

  // ================================================================ reading
  state = (key: Key): Promise<BookState> => this.cell.gl.state(this.t[key], BOOK);
  async balance(key: Key, accountId: string, to = "9999-12-31") {
    return balancesFromState(await this.state(key), { to }).get(accountId) ?? 0n;
  }
  async balances(key: Key, from: string, to: string) { return balancesFromState(await this.state(key), { from, to }); }

  // ================================================================ writing
  /** Post a journal through the ledger. Idempotent: the id comes from the tenant and the reference. */
  async gl(key: Key, date: string, ref: string, narration: string, voucherType: string, lines: Line[]): Promise<string> {
    assert.ok(this.inWindow(date), `${ref}: ${date} is outside the seeded window`);
    const tenant = this.t[key], id = journalId(tenant, ref);
    const kept = lines.filter((l) => BigInt(l.amount) !== 0n);
    if ((await this.state(key)).journals.has(id)) return id;
    assert.equal(kept.reduce((t, l) => t + BigInt(l.amount), 0n), 0n, `${key} ${ref} does not balance`);
    await this.cell.gl.execute(tenant, BOOK, { kind: "PostJournal", journalId: id, txnDate: date, narration, voucherType, lines: kept }, { principal: CONTROLLER });
    for (const l of kept) if (["TDSREC", "TDSGRP", "TCSREC"].includes(l.accountId) && BigInt(l.amount) > 0n) {
      const k = `${key}|${fyIndex(date)}|${l.accountId}|${l.partyId ?? ""}`;
      this.tdsCredits.set(k, (this.tdsCredits.get(k) ?? 0n) + BigInt(l.amount));
    }
    this.stats.journals++;
    return id;
  }

  /** Plan an operation, as the preparer, and commit it as the synthetic reviewer (a second person). */
  async op(key: Key, op: string, input: unknown, o: { maker?: string; optional?: boolean; book?: string } = {}): Promise<Plan | null> {
    const tenant = this.t[key];
    const p = await this.cell.ops.plan(tenant, o.book ?? BOOK, o.maker ?? CONTROLLER, op, input);
    if (p.blocked) {
      const failing = p.checks.filter((c) => !c.ok && c.blocking).map((c) => `${c.label}${c.detail ? ` (${c.detail})` : ""}`);
      if (o.optional) { this.stats.skipped.push(`${key} ${op}: ${failing.join("; ")}`); return null; }
      throw new Error(`${key} ${op} ${JSON.stringify(input)}: ${failing.join("; ")}`);
    }
    const r = await this.cell.ops.commit(tenant, p.planId, CHECKER, p.hash);
    assert.equal(r.status, "committed", `${key} ${op}`);
    this.stats.plans++;
    return p;
  }

  async settle() { try { await this.cell.settle(); } catch { /* NATS: the relay projects on its own */ } }

  // ================================================================ common business entries
  gst(base: bigint, rateBp: number, interstate: boolean, o: LineOpts = {}): Line[] {
    const tax = bp(base, rateBp);
    if (!tax) return [];
    if (interstate) return [line(GST_OUT.igst, -tax, o)];
    const half = tax / 2n;
    return [line(GST_OUT.cgst, -half, o), line(GST_OUT.sgst, -(tax - half), o)];
  }

  /**
   * A supplier bill: expense (or asset) lines as debits, input GST, optional TCS charged by the
   * supplier, the payable with the supplier's document number and due date; paid later with TDS.
   */
  async bill(key: Key, b: { date: string; ref: string; vendor: string; narration: string; lines: Line[]; gstBp?: number; itc?: boolean; tcsBp?: number;
    payAfter?: number; tds?: string | null; voucherType?: string }) {
    const party = this.co[key].parties.find((p) => p.id === b.vendor);
    assert.ok(party, `${key}: no vendor ${b.vendor}`);
    const base = b.lines.reduce((t, l) => t + BigInt(l.amount), 0n);
    const gst = b.gstBp ? bp(base, b.gstBp) : 0n;
    const tcs = b.tcsBp ? bp(base + gst, b.tcsBp) : 0n;
    const total = base + gst + tcs;
    const due = addDays(b.date, party.creditDays);
    const lines = gst && b.itc === false ? b.lines.map((l, i) => i === 0 ? { ...l, amount: (BigInt(l.amount) + gst).toString() } : l) : [...b.lines, ...(gst ? [line("GSTIN", gst)] : [])];
    const billId = await this.gl(key, b.date, b.ref, b.narration, b.voucherType ?? "purchase", [
      ...lines, ...(tcs ? [line("TCSREC", tcs)] : []),
      line("CREDITORS", -total, { party: b.vendor, dims: { [DOC_DIM]: b.ref, [DUE_DIM]: due } }),
    ]);
    const section = b.tds === undefined ? party.tds : b.tds;
    const tds = section && section !== "194Q" ? bp(base, TDS_BP[section]!) : section === "194Q" && b.date >= "2021-07-01" ? bp(base, TDS_BP["194Q"]!) : 0n;
    const payOn = addDays(b.date, b.payAfter ?? party.creditDays);
    this.at(key, payOn, `pay ${b.ref}`, async () => {
      await this.gl(key, payOn, `${b.ref}-PAY`, `Payment to ${party.name} against ${b.ref}${tds ? `, TDS u/s ${section} deducted` : ""}`, "payment", [
        line("CREDITORS", total, { party: b.vendor, dims: { [BILL_DIM]: billId } }), ...(tds ? [line("TDSPAY", -tds)] : []), line("BANK", tds - total),
      ]);
    }, 30);
    return { billId, total, gst, tds };
  }

  /** An invoice posted in the ledger (services billed outside the sales module), collected later net of the customer's TDS. */
  async invoice(key: Key, v: { date: string; ref: string; customer: string; narration: string; revenue: Line[]; gstBp: number; interstate: boolean;
    collectAfter?: number; tdsBp?: number; o?: LineOpts; voucherType?: string }) {
    const party = this.co[key].parties.find((p) => p.id === v.customer);
    assert.ok(party, `${key}: no customer ${v.customer}`);
    const base = -v.revenue.reduce((t, l) => t + BigInt(l.amount), 0n);
    const taxLines = this.gst(base, v.gstBp, v.interstate);
    const gross = base - taxLines.reduce((t, l) => t + BigInt(l.amount), 0n);
    const due = addDays(v.date, party.creditDays);
    const invoiceId = await this.gl(key, v.date, v.ref, v.narration, v.voucherType ?? "sales", [
      line("DEBTORS", gross, { party: v.customer, dims: { [DOC_DIM]: v.ref, [DUE_DIM]: due } }), ...v.revenue, ...taxLines,
    ]);
    const tds = v.tdsBp ? bp(base, v.tdsBp) : 0n;
    if (v.collectAfter !== undefined) this.receipt(key, addDays(v.date, v.collectAfter), `${v.ref}-RCPT`, v.customer, invoiceId, gross, tds, `Receipt from ${party.name} against ${v.ref}`);
    return { invoiceId, gross, base };
  }

  /** Schedule a customer receipt against a bill, net of TDS the customer deducted. */
  receipt(key: Key, date: string, ref: string, customer: string, billId: string, gross: bigint, tds: bigint, narration: string) {
    this.at(key, date, ref, async () => {
      await this.gl(key, date, ref, `${narration}${tds ? " (TDS deducted by the customer)" : ""}`, "receipt", [
        line("BANK", gross - tds), ...(tds ? [line("TDSREC", tds, { party: customer })] : []),
        line("DEBTORS", -gross, { party: customer, dims: { [BILL_DIM]: billId } }),
      ]);
    }, 25);
  }

  /** Monthly payroll: gross by cost centre, employer's PF, salary TDS (s.192), net paid by bank. */
  async payroll(key: Key, date: string, ref: string, rows: { cc: string; pc?: string; amount: bigint }[], account = "SALARIES", tdsBp = TDS_BP["192"]!) {
    const gross = rows.reduce((t, r) => t + r.amount, 0n), pf = bp(gross, 520), tds = bp(gross, tdsBp);
    await this.gl(key, date, ref, `Payroll ${date.slice(0, 7)}: salaries, employer PF and TDS u/s 192`, "payment", [
      ...rows.map((r) => line(account, r.amount, { cc: r.cc, ...(r.pc ? { pc: r.pc } : {}) })),
      line("STAFFWELF", pf, { cc: rows.at(-1)!.cc }), line("TDSPAY", -tds), line("BANK", tds - gross - pf),
    ]);
  }

  /** Spread an amount over months as a deferred balance released to an account (prepaid expenses, deferred charges, deferred revenue). */
  release(key: Key, from: string, months: number, total: bigint, ref: string, narration: string, debit: (amount: bigint) => Line[], voucherType = "journal") {
    const per = total / BigInt(months);
    for (let i = 0; i < months; i++) {
      const m = addMonths(from.slice(0, 7), i), date = monthEnd(m);
      const amount = i === months - 1 ? total - per * BigInt(months - 1) : per;
      this.at(key, date, `${ref} ${m}`, async () => { await this.gl(key, date, `${ref}-${m}`, `${narration} (${m})`, voucherType, debit(amount)); }, 70);
    }
  }

  // ================================================================ statutory dues
  /** 7th: TDS and TCS for the previous month deposited. 20th: GST for the previous month set off and paid. */
  statutory(key: Key, month: string) {
    const prev = monthEnd(addMonths(month, -1));
    if (prev < this.o.from) return;
    const d7 = `${month}-07`, d20 = `${month}-20`;
    this.at(key, d7, "TDS/TCS deposit", async () => {
      for (const [acct, what] of [["TDSPAY", "TDS deposited (challan ITNS 281)"], ["TCSPAY", "TCS deposited (challan ITNS 281)"]] as const) {
        const owed = -(await this.balance(key, acct, prev));
        if (owed > 0n) await this.gl(key, d7, `${acct}-${month}`, `${what} for ${prev.slice(0, 7)}`, "payment", [line(acct, owed), line("BANK", -owed)]);
      }
    }, 20);
    this.at(key, d20, "GST", async () => {
      const b = balancesFromState(await this.state(key), { to: prev });
      const outs = [GST_OUT.cgst, GST_OUT.sgst, GST_OUT.igst].map((a) => [a, -(b.get(a) ?? 0n)] as const).filter(([, v]) => v > 0n);
      const output = outs.reduce((t, [, v]) => t + v, 0n), itc = b.get("GSTIN") ?? 0n;
      if (!output) return;
      const used = itc > 0n ? (itc < output ? itc : output) : 0n;
      await this.gl(key, d20, `GST-${month}`, `GSTR-3B ${prev.slice(0, 7)}: output tax set off against input credit, balance paid in cash`, "payment", [
        ...outs.map(([a, v]) => line(a, v)), ...(used ? [line("GSTIN", -used)] : []), ...(output - used ? [line("BANK", -(output - used))] : []),
      ]);
    }, 20);
  }

  /** Advance tax instalments (15 June, September, December, March) on last year's tax plus 10%. */
  advanceTax(key: Key, month: string) {
    const share: Record<string, number> = { "06": 15, "09": 30, "12": 30, "03": 25 };
    const pct = share[month.slice(5, 7)];
    if (!pct) return;
    const date = `${month}-15`, fy = fyIndex(date);
    this.at(key, date, "advance tax", async () => {
      const last = this.tax[key].provision.get(fy - 1) ?? 0n;
      const amount = (bp(last * 110n / 100n, pct * 100) / 100_000n) * 100_000n;
      if (amount <= 0n) return;
      this.tax[key].advance.set(fy, (this.tax[key].advance.get(fy) ?? 0n) + amount);
      await this.gl(key, date, `ADVTAX-${month}`, `Advance income tax instalment (${pct}%) for ${fyLabel(date)}`, "payment", [line("ADVTAX", amount), line("BANK", -amount)]);
    }, 40);
  }

  /** 31 March: current tax on the year's profit after brought-forward losses. */
  async provideTax(key: Key, date: string) {
    const fy = fyIndex(date), b = await this.balances(key, fyFrom(date), date), s = await this.state(key);
    let pbt = 0n;
    for (const [id, v] of b) { const n = s.accounts.get(id)?.nature; if ((n === "income" || n === "expense") && id !== "CURTAX") pbt -= v; }
    const t = this.tax[key];
    t.pbt.set(fy, pbt);
    let taxable = pbt;
    if (pbt <= 0n) { t.losses += -pbt; taxable = 0n; }
    else { const used = t.losses < pbt ? t.losses : pbt; t.losses -= used; taxable = pbt - used; }
    const tax = (bp(taxable, taxRateBp(fy)) / 100n) * 100n;
    t.provision.set(fy, tax);
    if (tax > 0n) await this.gl(key, date, `TAX-${fyLabel(date)}`, `Provision for current tax ${fyLabel(date)} at ${(taxRateBp(fy) / 100).toFixed(2)}% on taxable profit ${show(taxable)}`, "journal",
      [line("CURTAX", tax), line("TAXPROV", -tax)]);
  }

  /** Return filed for the previous year (25 October): provision set off against advance tax and TDS; balance paid or refunded. */
  taxReturn(key: Key, month: string) {
    if (month.slice(5, 7) !== "10") return;
    const date = `${month}-25`, fy = fyIndex(date) - 1;
    if (fy < 0) return;
    this.at(key, date, "tax return", async () => {
      const t = this.tax[key], provision = t.provision.get(fy) ?? 0n, advance = t.advance.get(fy) ?? 0n;
      const credits = [...this.tdsCredits].filter(([k]) => k.startsWith(`${key}|${fy}|`)).map(([k, v]) => ({ account: k.split("|")[2]!, party: k.split("|")[3]!, v }));
      const tds = credits.reduce((s, c) => s + c.v, 0n);
      if (!provision && !advance && !tds) return;
      const net = provision - advance - tds;   // positive: tax to pay; negative: refund
      const label = `FY${2016 + fy}-${String((2017 + fy) % 100).padStart(2, "0")}`;
      await this.gl(key, date, `ITR-${label}`, `Income-tax return ${label}: provision set off against advance tax and TDS credits; ${net >= 0n ? "self-assessment tax paid" : "refund receivable credited on processing"}`, "journal", [
        ...(provision ? [line("TAXPROV", provision)] : []), ...(advance ? [line("ADVTAX", -advance)] : []),
        ...credits.map((c) => line(c.account, -c.v, c.account === "TDSREC" ? { party: c.party } : {})), ...(net ? [line("BANK", -net)] : []),
      ]);
    }, 40);
  }

  // ================================================================ deposits
  async placeFd(key: Key, date: string, amount: bigint, months: number, rateBp: number) {
    const id = `FD-${key.toUpperCase()}-${date.replaceAll("-", "")}-${this.fds[key].length + 1}`;
    const lot: FdLot = { id, principal: amount, rateBp, start: date, maturity: day(addMonths(date.slice(0, 7), months), Number(date.slice(8))), accrued: 0n, accruedTo: date };
    this.fds[key].push(lot);
    await this.gl(key, date, id, `Fixed deposit ${id} with ${BANKER.name}, ${months} months at ${(rateBp / 100).toFixed(2)}%`, "contra", [line("FD", amount), line("BANK", -amount)]);
    this.at(key, lot.maturity, `mature ${id}`, async () => { if (this.fds[key].includes(lot)) await this.closeFd(key, lot, lot.maturity, false); }, 10);
  }
  private interest(lot: FdLot, to: string) {
    const days = BigInt(Math.round((Date.parse(to) - Date.parse(lot.start)) / 86_400_000));
    return (lot.principal * BigInt(lot.rateBp) * days) / (10_000n * 365n);
  }
  async closeFd(key: Key, lot: FdLot, date: string, premature: boolean) {
    const rate = premature ? lot.rateBp - 100 : lot.rateBp;
    const total = (lot.principal * BigInt(rate) * BigInt(Math.round((Date.parse(date) - Date.parse(lot.start)) / 86_400_000))) / (10_000n * 365n);
    const tds = bp(total, 1000), income = total - lot.accrued;
    this.fds[key] = this.fds[key].filter((x) => x !== lot);
    await this.gl(key, date, `${lot.id}-CLOSE`, `${premature ? "Premature closure" : "Maturity"} of ${lot.id}: principal and interest credited, TDS u/s 194A by the bank`, "receipt", [
      line("BANK", lot.principal + total - tds), ...(tds ? [line("TDSREC", tds, { party: BANKER.id })] : []), line("FD", -lot.principal),
      ...(lot.accrued ? [line("INTACCR", -lot.accrued)] : []), line("FDINT", -income),
    ]);
  }
  async accrueFds(key: Key, date: string) {
    const rows: Line[] = [];
    let total = 0n;
    for (const lot of this.fds[key]) {
      const due = this.interest(lot, date) - lot.accrued;
      if (due > 0n) { lot.accrued += due; lot.accruedTo = date; total += due; }
    }
    if (total) { rows.push(line("INTACCR", total), line("FDINT", -total)); await this.gl(key, date, `FDACCR-${date}`, "Interest accrued on fixed deposits to the year end", "journal", rows); }
  }
  /** Break deposits, newest first, until `need` is covered; returns what was raised. */
  async breakFds(key: Key, date: string, need: bigint) {
    let raised = 0n;
    for (const lot of [...this.fds[key]].reverse()) {
      if (raised >= need) break;
      if (lot.start >= date) continue;
      await this.closeFd(key, lot, date, true);
      raised += lot.principal;
    }
    return raised;
  }
  /** Profit before tax of a fiscal year (index from FY2016-17), once provided. */
  pbt = (key: Key, fy: number) => this.tax[key].pbt.get(fy) ?? 0n;
  fdTotal = (key: Key) => this.fds[key].reduce((t, l) => t + l.principal, 0n);

  /** Make sure the bank account can pay `need` on `date`: the company's own liquidity first (deposits, funds, facilities). */
  async ensureCash(key: Key, date: string, need: bigint, floor = cr(25)) {
    const bank = await this.balance(key, "BANK");
    if (bank - need >= floor) return;
    const short = need + floor - bank;
    const raised = await this.breakFds(key, date, short);
    if (raised < short) await this.activities.get(key)?.liquidity?.(date, short - raised);
  }

  // ================================================================ fixed assets
  async buyAsset(key: Key, a: { date: string; ref: string; name: string; assetClass: string; cost: bigint; gstBp?: number; vendor?: string; life: number;
    location: string; evidence: string; availableOn?: string; custodian?: string }) {
    const tenant = this.t[key];
    const asset = await this.cell.assets.register(tenant, BOOK, CONTROLLER, { name: a.name, assetClass: a.assetClass, parentId: null, custodian: a.custodian ?? null,
      location: a.location, capexRef: a.ref, costAccount: "PPE", method: "slm", usefulLifeMonths: a.life, residualValue: "0", wdvRateBp: null });
    const dims = { asset: asset.assetId };
    if (a.vendor) await this.bill(key, { date: a.date, ref: a.ref, vendor: a.vendor, narration: `Capital purchase: ${a.name}`, lines: [line("PPE", a.cost, { dims })], gstBp: a.gstBp ?? 0 });
    else {
      const gst = a.gstBp ? bp(a.cost, a.gstBp) : 0n;
      await this.ensureCash(key, a.date, a.cost + gst);
      await this.gl(key, a.date, a.ref, `Capital purchase: ${a.name}${gst ? " (IGST paid on import, input credit taken)" : ""}`, "payment", [
        line("PPE", a.cost, { dims }), ...(gst ? [line("GSTIN", gst)] : []), line("BANK", -a.cost - gst)]);
    }
    await this.op(key, "capitalise_asset", { assetId: asset.assetId, availableOn: a.availableOn ?? a.date, evidence: a.evidence });
    return asset.assetId;
  }
  /** Opening asset (books begin): registered, brought in at carrying amount, available for use from the opening date. */
  async openingAsset(key: Key, a: { name: string; assetClass: string; life: number; location: string }) {
    return (await this.cell.assets.register(this.t[key], BOOK, CONTROLLER, { name: a.name, assetClass: a.assetClass, parentId: null, custodian: null,
      location: a.location, capexRef: "Opening balance", costAccount: "PPE", method: "slm", usefulLifeMonths: a.life, residualValue: "0", wdvRateBp: null })).assetId;
  }

  // ================================================================ setup
  async setup() {
    for (const key of KEYS) await this.openCompany(key);
    this.log(`Opened ${Object.values(this.t).join(", ")}`);
  }

  private async openCompany(key: Key) {
    const c = this.co[key], tenant = this.t[key];
    for (const [principal, displayName] of PEOPLE) await this.cell.identity.addMember(tenant, "operator:demo-seed", { principal, displayName });
    const profile = draftProfile(c.orgType, "IN", c.legalName);
    await this.cell.identity.setOrganisation(tenant, OWNER, {
      ...profile,
      identity: { legalName: c.legalName, orgType: c.orgType, legalForm: "public_limited", industry: c.industry, incorporatedOn: c.incorporatedOn },
      registration: { companyNumber: c.cin, taxId: c.pan, tan: c.tan, gstins: [{ state: c.city, gstin: c.gstin }], gstScheme: "regular", nonprofit: {} },
      contact: { registeredAddress: { city: c.city, country: "IN" } as never, businessAddress: {} as never, people: [] },
      reporting: { ...profile.reporting, framework: FRAMEWORK, fiscalYearStartMonth: 4, booksBeginOn: this.o.from, sizeClass: "large", audit: "statutory_and_tax" },
      modules: c.modules as never,
    }, 0);
    await this.cell.gl.openBook(tenant, BOOK, c.entityId, "company", OWNER, { legalEntityId: c.entityId, framework: FRAMEWORK, fiscalYearStartMonth: 4 });
    const s = await this.state(key);
    const add: Account[] = [...COMMON_ACCOUNTS, ...c.accounts, ASSET_ACCOUNTS.PPE!, ASSET_ACCOUNTS.CWIP!,
      SALES_ACCOUNTS[GST_OUT.cgst]!, SALES_ACCOUNTS[GST_OUT.sgst]!, SALES_ACCOUNTS[GST_OUT.igst]!];
    for (const account of add) if (!s.accounts.has(account.accountId)) await this.cell.gl.execute(tenant, BOOK, { kind: "AddAccount", account }, { principal: OWNER });
    for (const p of [...c.parties, { id: BANKER.id, name: BANKER.name, kind: "both" as const, creditDays: 0, state: c.state }]) {
      await this.cell.parties.register(tenant, CONTROLLER, { entityId: c.entityId, partyId: p.id, name: p.name, kind: p.kind, effectiveFrom: this.o.from,
        terms: { creditDays: p.creditDays }, taxStatus: { gstRegistered: false, ...("pan" in p && p.pan ? { pan: p.pan } : {}), ...("tds" in p && p.tds ? { tdsSection: p.tds } : {}) } });
    }
    for (const centre of c.centres) await configureCentre(this.cell, tenant, OWNER, BOOK, {
      kind: centre.kind, code: centre.code, name: centre.name, parent: null, owner: centre.owner, activeFrom: this.o.from, activeTo: null, revision: 0,
      reason: `${centre.kind === "cost" ? "Cost" : "Profit"} centre of ${c.shortName}, set up with the books`, commandId: randomUUID(),
    });
    if (key !== "holding") await this.cell.sales.setSettings(tenant, BOOK, CONTROLLER, {
      legalName: c.legalName, stateCode: c.state, gstin: c.gstin, invoicePrefix: c.invoicePrefix, creditNotePrefix: "CN", einvoice: false,
      receivableAccount: "DEBTORS", revenueAccount: key === "bank" ? "ADVFEE" : "CARGO", roundOff: false, hsnDigits: 4,
    });
  }

  /** The group: Kuber's consolidation book in the holding company, the two subsidiaries linked as their own workspaces. */
  async defineGroup() {
    const h = this.t.holding;
    await this.cell.consolidation.defineGroup(h, OWNER, { groupId: GROUP_ID, name: "Aster Group", bookId: GROUP_BOOK, parentEntityId: HOLDING.entityId });
    const g = { book: GROUP_BOOK };
    await this.op("holding", "group_structure", { entities: [
      { entityId: HOLDING.entityId, name: HOLDING.legalName, bookId: BOOK, linkedTenant: null, functionalCurrency: "INR" },
      { entityId: BANK.entityId, name: BANK.legalName, bookId: null, linkedTenant: this.t.bank, functionalCurrency: "INR" },
      { entityId: AIRLINE.entityId, name: AIRLINE.legalName, bookId: null, linkedTenant: this.t.airline, functionalCurrency: "INR" },
    ] }, g);
    await this.op("holding", "group_ownership", { parentEntityId: HOLDING.entityId, childEntityId: BANK.entityId, effectiveFrom: BANK_FORMATION.date,
      ownershipBp: 10_000, votingBp: 10_000, control: "control", method: "full",
      acquisition: { date: BANK_FORMATION.date, costPaise: BANK_FORMATION.costPaise.toString(), investmentAccount: "INVSUBIB",
        equity: [{ accountId: "CAPITAL", amountPaise: BANK_FORMATION.capital.toString() }] } }, g);
    await this.op("holding", "group_ownership", { parentEntityId: HOLDING.entityId, childEntityId: AIRLINE.entityId, effectiveFrom: AIRLINE_ACQUISITION.date,
      ownershipBp: AIRLINE_ACQUISITION.ownershipBp, votingBp: AIRLINE_ACQUISITION.ownershipBp, control: "control", method: "full",
      acquisition: { date: AIRLINE_ACQUISITION.date, costPaise: AIRLINE_ACQUISITION.costPaise.toString(), investmentAccount: "INVSUBAIR",
        equity: [{ accountId: "CAPITAL", amountPaise: AIRLINE_ACQUISITION.capital.toString() }, { accountId: "RETAINED", amountPaise: AIRLINE_ACQUISITION.retained.toString() }] } }, g);
    for (const [partyId, entityId] of [["ic-capital", BANK.entityId], ["ic-airways", AIRLINE.entityId]] as const)
      await this.op("holding", "group_ic_link", { entityId: HOLDING.entityId, partyId, counterpartyEntityId: entityId }, g);
    for (const key of ["bank", "airline"] as const) {
      const { linkId } = await this.cell.consolidation.links.request(h, OWNER, { subsidiaryTenant: this.t[key], groupId: GROUP_ID, entityId: this.co[key].entityId });
      await this.cell.consolidation.links.accept(this.t[key], OWNER, linkId);
      this.links.set(key, linkId);
    }
  }

  // ================================================================ year end and consolidation
  private async certify(date: string) {
    await this.settle();
    for (const key of KEYS) {
      const snap = await this.cell.reporting.certify(this.t[key], BOOK, "trial-balance", { asOf: date }, OWNER, { freshness: "wait", timeoutMs: 300_000 });
      assert.equal([...snap.statement.rows].reduce((t, r) => t + BigInt(r.amount) * (r.section === "Dr" ? 1n : -1n), 0n), 0n, `${key} trial balance ${date}`);
    }
  }

  /** Publish the subsidiaries' certified packs and let Kuber consolidate and certify the group at `date`. */
  async consolidate(date: string) {
    const ic: Record<"bank" | "airline", Record<string, string>> = {
      bank: { "ic-holdings": HOLDING.entityId, "ic-airways": AIRLINE.entityId },
      airline: { "ic-holdings": HOLDING.entityId, "ic-capital": BANK.entityId },
    };
    for (const key of ["bank", "airline"] as const)
      await this.cell.consolidation.links.publish(this.t[key], OWNER, this.links.get(key)!, { bookId: BOOK, periodEnd: date, icParties: ic[key] });
    const g = { book: GROUP_BOOK };
    await this.op("holding", "consolidate", { periodEnd: date }, g);
    await this.op("holding", "certify_group", { periodEnd: date }, g);
    const read = async (op: string) => (await this.cell.ops.plan(this.t.holding, GROUP_BOOK, AUDITOR_READER, op, { periodEnd: date })).data as Record<string, string>;
    const pnl = await read("group_pnl"), bs = await read("group_balance_sheet");
    this.consolidated.push({ periodEnd: date, profit: pnl.profit!, owners: pnl.owners!, nci: pnl.nci!, check: bs.check! });
    assert.equal(bs.check, "0", `group balance sheet ${date} does not balance`);
    this.log(`${date}: group consolidated and certified – profit ${show(BigInt(pnl.profit!))}, owners ${show(BigInt(pnl.owners!))}, NCI ${show(BigInt(pnl.nci!))}`);
  }

  async yearEnd(date: string) {
    await this.certify(date);
    await this.consolidate(date);
    for (const key of KEYS) {
      await this.op(key, "close", { periodEnd: date });
      await this.op(key, "carry_forward", { yearEnd: date });
    }
    this.log(`${fyLabel(date)} closed in all three companies`);
  }

  // ================================================================ run
  async run(activities: Activity[]) {
    for (const a of activities) this.activities.set(a.key, a);
    for (const month of monthsBetween(this.o.from, this.o.to)) {
      for (const key of KEYS) { this.statutory(key, month); this.advanceTax(key, month); this.taxReturn(key, month); }
      for (const a of activities) a.month(month);
      const last = monthEnd(month) <= this.o.to ? monthEnd(month) : this.o.to;
      for (const key of KEYS) {
        this.at(key, last, "depreciation", async () => { await this.op(key, "run_depreciation", { period: month }, { optional: true }); }, 85);
        this.at(key, last, "loan interest", async () => { await this.op(key, "accrue_loan_interest", { through: last }, { maker: TREASURER, optional: true }); }, 86);
        if (last === fyEnd(last)) {
          this.at(key, last, "deposit interest", () => this.accrueFds(key, last), 87);
          this.at(key, last, "current maturities", async () => { await this.op(key, "reclassify_current_maturities", { asOf: last }, { maker: TREASURER, optional: true }); }, 88);
          this.at(key, last, "tax", () => this.provideTax(key, last), 95);
        }
      }
      const steps = (this.agenda.get(month) ?? []).sort((a, b) => a.date.localeCompare(b.date) || a.order - b.order || a.seq - b.seq);
      this.agenda.delete(month);
      for (let i = 0; i < steps.length; i++) {
        const step = steps[i]!;
        try { await step.run(); }
        catch (e) { throw new Error(`${step.date} ${step.key} ${step.label}: ${e instanceof Error ? e.message : String(e)}`, { cause: e }); }
        // Steps scheduled during the month for the same month run in order too.
        const added = this.agenda.get(month);
        if (added?.length) {
          this.agenda.delete(month);
          const rest = [...steps.slice(i + 1), ...added].sort((a, b) => a.date.localeCompare(b.date) || a.order - b.order || a.seq - b.seq);
          steps.splice(i + 1, steps.length, ...rest);
        }
      }
      if (last === fyEnd(last) && last.endsWith("-03-31") && last === monthEnd(month)) await this.yearEnd(last);
      else if (last === `${month}-30` && month.endsWith("-09") && month >= "2026-09") { await this.certify(last); await this.consolidate(last); }
      this.log(`${month}: ${this.stats.journals} journals and ${this.stats.plans} approved plans so far`);
    }
  }

  async enrolmentCodes() {
    const out: { tenant: string; principal: string; token: string; expiresAt?: string }[] = [];
    for (const key of KEYS) for (const principal of [OWNER, CONTROLLER, "auditor:isha"]) {
      const r = await this.cell.identity.recover(this.t[key], "operator:demo-seed", principal, {
        reason: "Initial passkey enrolment for the synthetic Aster group demonstration", ttlHours: 72, revokeExisting: false,
      });
      out.push({ tenant: this.t[key], principal, token: r.token, ...(r as { expiresAt?: string }).expiresAt ? { expiresAt: (r as { expiresAt?: string }).expiresAt } : {} });
    }
    return out;
  }
}

/** Read-only group reports are planned as the auditor (never committed). */
const AUDITOR_READER = "auditor:isha";
export { cr, rupees };
