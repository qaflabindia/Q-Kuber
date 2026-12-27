/**
 * Finance requirements for the cash position and forecast (CFO gate G3). Each test is named by the requirement it proves:
 *   FIN-CASH-04  ledger cash, latest bank balance and its time, restricted cash, uncleared items, approved outflows,
 *                facilities and usable liquidity shown separately; a restricted deposit is excluded from usable cash;
 *                a stale bank balance visibly limits payment decisions; an interbank transfer does not inflate cash
 *   FIN-CASH-05  weekly opening + receipts − disbursements = closing; each line has its source, probability, timing,
 *                owner and confidence; moving a receipt two weeks later shows the lowest week and the shortfall week;
 *                a settled invoice is no longer a forecast receipt, and an actual replaces its assumption once
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { uuid, type Line } from "@kuber/contracts";
import type { Cell } from "@kuber/core";
import { enrol, startCell } from "./helpers.ts";

const T = "cashpos";
const SU = "superuser:ravi", CTRL = "controller:asha", TREAS = "treasurer:meena", STAFF = "staff:pia", VERIFIER = "treasurer:tara", AUD = "auditor:ana";
const clock = { value: "2026-10-31" };
let cell: Cell, stop: () => Promise<void>;
const ASOF = "2026-10-31";

const L = (accountId: string, amount: bigint, extra: Partial<Line> = {}): Line => ({ accountId, amount: amount.toString(), dimensions: {}, ...extra });
const R = (rupees: number) => BigInt(Math.round(rupees * 100));
async function journal(book: string, txnDate: string, narration: string, lines: Line[], voucherType = "journal") {
  const journalId = uuid();
  await cell.gl.execute(T, book, { kind: "PostJournal", journalId, txnDate, narration, voucherType, lines }, { principal: SU });
  return journalId;
}
function csv(opening: number, rows: [string, string, string, number][]) {
  let bal = R(opening);
  const out = ["Date,Narration,Ref,Withdrawal,Deposit,Balance"];
  for (const [d, n, ref, amt] of rows) {
    bal += R(amt);
    out.push(`${d},${n},${ref},${amt < 0 ? (-amt).toFixed(2) : ""},${amt > 0 ? amt.toFixed(2) : ""},${(Number(bal) / 100).toFixed(2)}`);
  }
  return out.join("\n");
}
const NUMBERS: Record<string, string> = { "HDFC-1": "50100011110001", "HDFC-2": "50100011110002", "HDFC-F": "50100011110003" };
async function openBook(book: string, banks: [string, string, number][], staleDays = 3) {
  await cell.gl.openBook(T, book, T, "company", SU, { framework: "Ind AS" });
  if (banks.some(([, gl]) => gl === "BANK2"))
    await cell.gl.execute(T, book, { kind: "AddAccount", account: { accountId: "BANK2", name: "Second bank", nature: "asset", taxonomyTag: "BS.cash", isGroupAccount: false, isContra: false, isControl: false, isCashLike: true, requiredDims: [] } }, { principal: SU });
  for (const [, gl, rupees] of banks) await journal(book, "2026-08-31", "Opening balance", [L(gl, R(rupees)), L("OPENING", -R(rupees))], "opening");
  for (const [id, gl] of banks) await cell.bank.registerAccount(T, book, TREAS, { bankAccountId: id, glAccountId: gl, bankName: "HDFC Bank", accountNumber: NUMBERS[id]!, ifsc: "HDFC0001234", openingDate: "2026-09-01", staleDays });
  await cell.settle();
}
async function statement(book: string, account: string, opening: number, rows: [string, string, string, number][], periodTo: string) {
  await cell.bank.importStatement(T, book, STAFF, { bankAccountId: account, csv: csv(opening, rows), statementAccount: { accountNumber: NUMBERS[account], ifsc: "HDFC0001234" }, periodFrom: "2026-09-01", periodTo });
  await cell.settle();
}
async function party(id: string, kind: "vendor" | "customer", creditDays: number, bankNo?: string) {
  await cell.parties.register(T, STAFF, { partyId: id, entityId: T, kind, name: `Party ${id}`, effectiveFrom: "2026-04-01", terms: { creditDays } });
  if (bankNo) {
    const ch = await cell.parties.requestBankChange(T, STAFF, id, { bank: { accountNumber: bankNo, ifsc: "ICIC0001234", holderName: `Holder ${id}` }, effectiveFrom: "2026-04-01" });
    await cell.parties.verifyBankChange(T, VERIFIER, id, ch.changeId, { method: "call_back", reference: "number on file" });
    await cell.parties.releaseBankChange(T, CTRL, id, ch.changeId);
  }
}
const bill = (book: string, partyId: string, date: string, doc: string, total: number) =>
  journal(book, date, `Bill ${doc}`, [L("BIZEXP", R(total)), L("CREDITORS", -R(total), { partyId, dimensions: { doc } })], "purchase");
const invoice = (book: string, partyId: string, date: string, doc: string, total: number) =>
  journal(book, date, `Invoice ${doc}`, [L("DEBTORS", R(total), { partyId, dimensions: { doc } }), L("FEES", -R(total))], "sales");

beforeAll(async () => {
  const f = await startCell(clock);
  cell = f.cell; stop = f.stop;
  await enrol(cell, T, [SU, CTRL, TREAS, STAFF, VERIFIER, AUD]);
  await party("V-ONE", "vendor", 30, "11112222333344");
  await party("C-ONE", "customer", 30);
  await party("V-TWO", "vendor", 30);
  await cell.settle();
}, 120_000);
afterAll(async () => { await stop?.(); });

// ====================================================================== FIN-CASH-04
describe("FIN-CASH-04 the cash position", () => {
  const B = "cp1";
  beforeAll(async () => {
    await openBook(B, [["HDFC-1", "BANK", 500_000], ["HDFC-2", "BANK2", 100_000]]);
    await journal(B, "2026-09-01", "Petty cash float", [L("CASH", R(5_000)), L("OPENING", -R(5_000))], "opening");
    // Statement lines not yet recorded in the books (they become entries from the statement): the bank balance is the evidence.
    await statement(B, "HDFC-1", 500_000, [["2026-10-05", "NEFT CR CUSTOMER", "R1", 50_000]], "2026-10-30");
    await statement(B, "HDFC-2", 100_000, [["2026-10-10", "INT CR", "I1", 1_000]], "2026-10-20");   // eleven days old by 31 October
  });

  it("FIN-CASH-04 ledger, bank balance and its date, staleness and usable cash are shown separately, by account", async () => {
    const p = await cell.cash.position(T, B, AUD, ASOF);
    const bank = p.accounts.find((a) => a.glAccountId === "BANK")!, b2 = p.accounts.find((a) => a.glAccountId === "BANK2")!, cash = p.accounts.find((a) => a.glAccountId === "CASH")!;
    expect(bank).toMatchObject({ ledger: R(500_000).toString(), bankBalance: R(550_000).toString(), bankAsOf: "2026-10-30", ageDays: 1, stale: false, usable: R(550_000).toString() });
    expect(b2).toMatchObject({ bankBalance: R(101_000).toString(), bankAsOf: "2026-10-20", ageDays: 11, stale: true });
    expect(b2.problems.join()).toMatch(/11 days old/);
    expect(cash).toMatchObject({ bankAccountId: null, ledger: R(5_000).toString(), usable: R(5_000).toString() });   // cash in hand: the ledger
    expect(p.stale).toEqual(["BANK2"]);
    expect(p.totals.usableCash).toBe(R(656_000).toString());
  });

  it("FIN-CASH-04 a restricted deposit is excluded from usable cash until released", async () => {
    await expect(cell.cash.restrict(T, B, STAFF, { glAccountId: "BANK", amount: R(100_000).toString(), reason: "lien for bank guarantee BG-77", from: "2026-10-01", until: null })).rejects.toThrow();
    await expect(cell.cash.restrict(T, B, TREAS, { glAccountId: "BIZEXP", amount: "100", reason: "not cash", from: "2026-10-01", until: null })).rejects.toThrow(/not a bank or cash account/);
    const r = await cell.cash.restrict(T, B, TREAS, { glAccountId: "BANK", amount: R(100_000).toString(), reason: "lien for bank guarantee BG-77", from: "2026-10-01", until: null });
    const p = await cell.cash.position(T, B, CTRL, ASOF);
    expect(p.accounts.find((a) => a.glAccountId === "BANK")).toMatchObject({ restricted: R(100_000).toString(), usable: R(450_000).toString(), ledger: R(500_000).toString() });
    expect(p.totals).toMatchObject({ restricted: R(100_000).toString(), usableCash: R(556_000).toString() });
    // Released after the date: still restricted on the date.
    await cell.cash.release(T, B, TREAS, r.restrictionId, "2026-11-15", "guarantee returned");
    expect((await cell.cash.position(T, B, CTRL, ASOF)).totals.restricted).toBe(R(100_000).toString());
    expect((await cell.cash.position(T, B, CTRL, "2026-11-16")).totals.restricted).toBe("0");
  });

  it("FIN-CASH-04 a transfer between own accounts does not inflate cash", async () => {
    const before = BigInt((await cell.cash.position(T, B, CTRL, ASOF)).totals.usableCash);
    await journal(B, "2026-10-31", "Transfer to second bank", [L("BANK2", R(200_000)), L("BANK", -R(200_000))], "contra");
    await cell.settle();
    const p = await cell.cash.position(T, B, CTRL, ASOF);
    expect(BigInt(p.totals.usableCash)).toBeLessThanOrEqual(before);
    expect(BigInt(p.totals.ledger)).toBe(R(605_000));   // the ledger total is unchanged by a transfer
    expect(p.accounts.find((a) => a.glAccountId === "BANK")).toMatchObject({ outstandingPayments: R(200_000).toString() });
    expect(p.accounts.find((a) => a.glAccountId === "BANK2")).toMatchObject({ depositsInTransit: R(200_000).toString(), internalTransfersInTransit: R(200_000).toString() });
    // The forecast brings the receiving side back as a week-1 receipt: the transfer nets to nil.
    const f = await cell.cash.forecast(T, B, CTRL, ASOF, 4);
    expect(BigInt(f.weeks[0]!.closing) - BigInt(f.weeks[0]!.disbursements)).toBe(before);
  });

  it("FIN-CASH-04 undrawn committed facilities are liquidity; uncommitted ones are shown but not counted", async () => {
    await cell.cash.setFacility(T, B, TREAS, { lender: "HDFC Bank", limit: R(1_000_000).toString(), loanAccountId: "LOANS", committed: true, expiresOn: "2027-03-31" });
    await cell.cash.setFacility(T, B, TREAS, { lender: "Axis Bank", limit: R(500_000).toString(), loanAccountId: "LOANS", committed: false, expiresOn: null });
    await expect(cell.cash.setFacility(T, B, TREAS, { lender: "X", limit: "100", loanAccountId: "BANK", committed: true, expiresOn: null })).rejects.toThrow(/not a borrowing/);
    await journal(B, "2026-10-15", "Drawdown", [L("BIZEXP", R(300_000)), L("LOANS", -R(300_000))]);
    await cell.settle();
    const p = await cell.cash.position(T, B, CTRL, ASOF);
    const hdfc = p.facilities.find((f) => f.lender === "HDFC Bank")!;
    expect(hdfc).toMatchObject({ drawn: R(300_000).toString(), undrawn: R(700_000).toString(), counts: true });
    expect(p.facilities.find((f) => f.lender === "Axis Bank")).toMatchObject({ counts: false });
    expect(BigInt(p.totals.usableLiquidity)).toBe(BigInt(p.totals.usableCash) + BigInt(p.totals.undrawnFacilities));
  });

  it("FIN-CASH-04 a stale bank balance visibly limits a payment proposal", async () => {
    await bill(B, "V-ONE", "2026-09-01", "B-1", 60_000);
    await bill(B, "V-ONE", "2026-09-02", "B-2", 250_000);
    await cell.settle();
    // The ledger says ₹3,00,000 in BANK2; the bank, eleven days ago, ₹1,01,000: only that may be paid.
    const p = await cell.ops.plan(T, B, STAFF, "payment_proposal", { bankAccount: "BANK2", payOn: ASOF, dueBy: ASOF });
    expect(p.checks.find((c) => c.label === "The bank balance is current")).toMatchObject({ ok: false, blocking: false, detail: expect.stringMatching(/2026-10-20 \(11 days old/) });
    const data = p.data as { items: { itemId: string }[] };
    expect(data.items).toHaveLength(1);
    expect(JSON.stringify(p.sections)).toMatch(/deferred/);
  });
});

// ====================================================================== FIN-CASH-05
describe("FIN-CASH-05 the 13-week forecast", () => {
  const B = "cf1";
  let inv: string;
  beforeAll(async () => {
    await openBook(B, [["HDFC-F", "BANK", 100_000]]);
    await statement(B, "HDFC-F", 100_000, [["2026-10-10", "INT CR", "I1", 1_000]], "2026-10-30");
    inv = await invoice(B, "C-ONE", "2026-10-01", "INV-9", 200_000);   // due 31 October: week 1
    await bill(B, "V-TWO", "2026-10-15", "BL-3", 220_000);            // due 14 November: week 3
    await cell.settle();
    await cell.cash.setPolicy(T, B, TREAS, { minimumCash: R(50_000).toString(), horizonWeeks: 13 });
  });

  it("FIN-CASH-05 weekly opening + receipts − disbursements = closing, every line with source, probability, timing, owner and confidence", async () => {
    const f = await cell.cash.forecast(T, B, CTRL, ASOF);
    expect(f.weeks).toHaveLength(13);
    expect(f.ties).toBe(true);
    expect(f.opening).toBe(R(101_000).toString());
    expect(f.weeks.slice(0, 3).map((w) => w.closing)).toEqual([R(301_000), R(301_000), R(81_000)].map(String));
    expect(f.shortfall).toBeNull();
    const r = f.lines.find((l) => l.source === "receivable")!;
    expect(r).toMatchObject({ week: 1, direction: "in", probabilityBp: 10_000, owner: "Collections", date: "2026-10-31" });
    expect(f.lines.find((l) => l.source === "payable")).toMatchObject({ week: 3, date: "2026-11-14", owner: "Payables", confidence: "medium" });
  });

  it("FIN-CASH-05 moving the customer receipt two weeks later shows the lowest week and the shortfall week", async () => {
    const r = (await cell.cash.forecast(T, B, CTRL, ASOF)).lines.find((l) => l.source === "receivable")!;
    await expect(cell.cash.setItem(T, B, AUD, { kind: "override", ref: r.ref, direction: null, amount: null, date: "2026-11-21", probabilityBp: 9_000, owner: "Asha (collections)",
      confidence: "low", description: "customer asked for three more weeks", recurrence: "none", until: null })).rejects.toThrow();
    await cell.cash.setItem(T, B, TREAS, { kind: "override", ref: r.ref, direction: null, amount: null, date: "2026-11-14", probabilityBp: 9_000, owner: "Asha (collections)",
      confidence: "low", description: "customer asked for two more weeks", recurrence: "none", until: null });
    const f = await cell.cash.forecast(T, B, CTRL, ASOF);
    const moved = f.lines.find((l) => l.source === "receivable")!;
    expect(moved).toMatchObject({ week: 3, probabilityBp: 9_000, expected: R(180_000).toString(), owner: "Asha (collections)", confidence: "low", assumption: "customer asked for two more weeks" });
    // Week 3: ₹1,01,000 + ₹1,80,000 − ₹2,20,000 = ₹61,000; with the receipt a week later still, week 3 would be short.
    expect(f.weeks[2]!.closing).toBe(R(61_000).toString());
    await cell.cash.setItem(T, B, TREAS, { kind: "override", ref: r.ref, direction: null, amount: null, date: "2026-11-21", probabilityBp: 9_000, owner: "Asha (collections)",
      confidence: "low", description: "customer asked for three more weeks", recurrence: "none", until: null });
    const g = await cell.cash.forecast(T, B, CTRL, ASOF);
    expect(g.lowest).toMatchObject({ week: 3, from: "2026-11-14", closing: (-R(119_000)).toString() });
    expect(g.shortfall).toMatchObject({ week: 3, gap: R(169_000).toString() });
    expect(g.weeks[2]!.belowMinimum).toBe(true);
    expect(g.ties).toBe(true);
  });

  it("FIN-CASH-05 a settled invoice cannot remain a forecast receipt, and an actual replaces its assumption once", async () => {
    await journal(B, "2026-10-31", "Receipt INV-9", [L("BANK", R(200_000)), L("DEBTORS", -R(200_000), { partyId: "C-ONE", dimensions: { bill: inv } })], "receipt");
    await cell.settle();
    const f = await cell.cash.forecast(T, B, CTRL, ASOF);
    expect(f.lines.filter((l) => l.source === "receivable")).toEqual([]);
    expect(f.settledOverrides.map((o) => o.ref)).toHaveLength(1);
    // The receipt is in the books, not yet on the statement: counted once, as a week-1 receipt in transit.
    expect(f.lines.filter((l) => l.source === "transit").map((l) => l.expected)).toEqual([R(200_000).toString()]);
    expect(f.weeks[2]!.closing).toBe(R(81_000).toString());

    const refund = await cell.cash.setItem(T, B, TREAS, { kind: "manual", ref: null, direction: "in", amount: R(30_000).toString(), date: "2026-11-10", probabilityBp: 10_000,
      owner: "Tax", confidence: "medium", description: "GST refund claim RFD-01", recurrence: "none", until: null });
    const rent = await cell.cash.setItem(T, B, TREAS, { kind: "manual", ref: null, direction: "out", amount: R(40_000).toString(), date: "2026-11-05", probabilityBp: 10_000,
      owner: "Admin", confidence: "high", description: "Office rent", recurrence: "monthly", until: "2027-01-31" });
    const g = await cell.cash.forecast(T, B, CTRL, ASOF);
    expect(g.lines.filter((l) => l.ref === rent.itemId).map((l) => l.date)).toEqual(["2026-11-05", "2026-12-05", "2027-01-05"]);
    expect(g.lines.some((l) => l.ref === refund.itemId)).toBe(true);
    const j = await journal(B, "2026-11-09", "GST refund received", [L("BANK", R(30_000)), L("GSTIN", -R(30_000))], "receipt");
    await cell.settle();
    await expect(cell.cash.realise(T, B, TREAS, rent.itemId, j)).rejects.toThrow(/recurring/);
    await cell.cash.realise(T, B, TREAS, refund.itemId, j);
    const h = await cell.cash.forecast(T, B, CTRL, "2026-11-09");
    expect(h.lines.some((l) => l.ref === refund.itemId)).toBe(false);
    expect(h.ties).toBe(true);
  });
});
