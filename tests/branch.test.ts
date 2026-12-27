/**
 * HO and branch accounting (design 6.5, decentralised mode; FIN-GRP-01; POL-505). A head-office book
 * and a branch book of the same legal entity; transfers are sent by one side and confirmed by the other.
 *
 *   FIN-GRP-01  transfers within one legal entity are distinct from transactions between entities; sending
 *               and receiving confirmations; in-transit amounts; reciprocal identifiers. ₹10,000 sent against
 *               ₹9,800 received leaves ₹200 open and visible, and no plug entry hides it.
 *   6.5         goods at invoice price (loading reserved), GST between GSTINs, combination at period end.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { uuid, type Account, type EventData, type Line } from "@kuber/contracts";
import { BRANCH_LOADING, HO_ACCOUNT, branchAccountId, gstOn } from "@kuber/consolidation";
import type { Cell } from "@kuber/core";
import { enrol, startCell } from "./helpers.ts";

const T = "brco", HO = "ho", PUNE = "pune", OTHER = "beta";
const P = { owner: "owner:br", ctrl: "controller:br", prep: "preparer:br", pune: "preparer:pune", puneCtrl: "controller:pune", hoOnly: "controller:ho" };
const clock = { value: "2026-10-20" };
let cell: Cell, stop: () => Promise<void>;
const L = (accountId: string, amount: bigint, extra: Partial<Line> = {}): Line => ({ accountId, amount: amount.toString(), dimensions: {}, ...extra });
const acct = (accountId: string, nature: Account["nature"]): Account => ({ accountId, name: accountId, nature, isGroupAccount: false, isContra: false, isControl: false, isCashLike: false, requiredDims: [] });
const BR = branchAccountId(PUNE);

const plan = (book: string, op: string, input: unknown, by = P.prep) => cell.ops.plan(T, book, by, op, input);
async function planCommit(book: string, op: string, input: unknown, by: string, checker: string) {
  const p = await plan(book, op, input, by);
  expect(p.blocked, JSON.stringify(p.checks.filter((c) => !c.ok))).toBe(false);
  const r = await cell.ops.commit(T, p.planId, checker, p.hash);
  expect(r.status).toBe("committed");
  await cell.settle();
  return p;
}
const bal = async (book: string, account: string) => {
  const s = await cell.gl.state(T, book);
  let b = 0n;
  for (const j of s.journals.values()) for (const l of j.lines) if (l.accountId === account) b += BigInt(l.amount);
  return b;
};
const recon = async (book = HO, asOf?: string) => (await plan(book, "branch_reconciliation", asOf ? { asOf } : {}, P.ctrl)).data as { pairs: { hoBalance: string; branchBalance: string; unexplained: string;
  inTransit: { transferId: string; inTransitPaise: string; direction: string; sentPaise: string; receivedPaise: string }[] }[] };

beforeAll(async () => {
  ({ cell, stop } = await startCell(clock));
  await enrol(cell, T, [P.owner, P.ctrl, P.prep]);
  await enrol(cell, T, [P.pune, P.puneCtrl], [PUNE]);
  await enrol(cell, T, [P.hoOnly], [HO]);
  await cell.gl.openBook(T, HO, "acme", "company", P.owner);
  await cell.gl.openBook(T, PUNE, "acme", "company", P.owner);                       // same legal entity
  await cell.gl.openBook(T, OTHER, "beta", "company", P.owner);                      // another legal entity
  for (const b of [HO, PUNE]) {
    await cell.gl.execute(T, b, { kind: "AddAccount", account: acct("STOCK", "asset") }, { principal: P.owner });
    await cell.gl.execute(T, b, { kind: "PostJournal", journalId: uuid(), txnDate: "2026-10-01", narration: "Opening", lines: [L("BANK", 50_000_000n), L("OPENING", -50_000_000n)] }, { principal: P.owner });
  }
  await cell.gl.execute(T, HO, { kind: "PostJournal", journalId: uuid(), txnDate: "2026-10-01", narration: "Opening stock", lines: [L("STOCK", 20_000_000n), L("OPENING", -20_000_000n)] }, { principal: P.owner });
  await cell.settle();
}, 120_000);
afterAll(async () => { await stop?.(); });

describe("FIN-GRP-01 HO and branch register", () => {
  it("FIN-GRP-01 a branch is a book of the same legal entity; another legal entity is intercompany, not a branch", async () => {
    const other = await plan(HO, "branch_link", { branchBook: OTHER, name: "Beta Ltd" }, P.ctrl);
    expect(other.blocked).toBe(true);
    expect(other.checks.find((c) => c.label === "Same legal entity")).toMatchObject({ ok: false, detail: expect.stringMatching(/group_ic_link/) });
    // A person who cannot see the head office cannot link from it; one who cannot see the branch is refused too.
    await expect(plan(HO, "branch_link", { branchBook: PUNE, name: "Pune" }, P.pune)).rejects.toThrow();
    const unseen = await plan(HO, "branch_link", { branchBook: PUNE, name: "Pune" }, P.hoOnly);
    expect(unseen.checks.find((c) => c.label === "You can see the branch book")).toMatchObject({ ok: false });
    await planCommit(HO, "branch_link", { branchBook: PUNE, name: "Pune branch" }, P.ctrl, P.owner);
    const again = await plan(HO, "branch_link", { branchBook: PUNE, name: "Pune" }, P.ctrl);
    expect(again.checks.find((c) => c.label === "The branch book is not linked already")).toMatchObject({ ok: false });
    const reverse = await plan(PUNE, "branch_link", { branchBook: HO, name: "HO" }, P.ctrl);
    expect(reverse.checks.find((c) => c.label === "This book is not itself a branch")).toMatchObject({ ok: false });
    const ev = await cell.store.readStream(T, `${T}/branches/acme`);
    expect(ev.map((e) => e.type)).toEqual(["BranchLinked"]);
    expect(ev[0]!.data).toMatchObject({ legalEntityId: "acme", hoBookId: HO, branchBookId: PUNE });
  });
});

describe("FIN-GRP-01 transfers sent and confirmed at each end", () => {
  let cashId = "";

  it("FIN-GRP-01 ₹10,000 sent against ₹9,800 received leaves ₹200 in transit, open and visible; no plug entry", async () => {
    const before = (await cell.gl.state(T, PUNE)).seq;
    const sent = await planCommit(HO, "branch_transfer", { toBook: PUNE, kind: "cash", amount: "10000", account: "BANK", date: "2026-10-05", narration: "Remittance for October" }, P.prep, P.ctrl);
    cashId = (sent.data as { transferId: string }).transferId;
    // The sender's plan posts only in the sender's book; the branch's book is untouched until it confirms.
    expect(sent.journals).toHaveLength(1);
    expect(sent.journals[0]!.lines.map((l) => [l.accountId, l.amount])).toEqual([[BR, "1000000"], ["BANK", "-1000000"]]);
    expect((await cell.gl.state(T, PUNE)).seq).toBe(before);
    expect(await bal(HO, BR)).toBe(1_000_000n);
    // The branch sees it awaiting confirmation (the mirror entry as a draft).
    const list = await plan(PUNE, "branch_transfers", {}, P.pune);
    expect(list.title).toMatch(/1 awaiting this book's confirmation/);
    // The branch confirms what arrived: ₹9,800.
    const got = await planCommit(PUNE, "branch_receive", { transferId: cashId, amount: "9800", account: "BANK", date: "2026-10-07" }, P.pune, P.puneCtrl);
    expect(got.summary).toMatch(/₹200 stays in transit/);
    expect(await bal(PUNE, HO_ACCOUNT)).toBe(-980_000n);
    const r = (await recon()).pairs[0]!;
    expect(r).toMatchObject({ hoBalance: "1000000", branchBalance: "-980000", unexplained: "0" });
    expect(r.inTransit).toEqual([expect.objectContaining({ transferId: cashId, direction: "ho_to_branch", sentPaise: "1000000", receivedPaise: "980000", inTransitPaise: "20000" })]);
    // No plug: no journal anywhere moves the ₹200, and the transfer stays open.
    const t = await cell.branches.transfer(T, cashId);
    expect(t).toMatchObject({ status: "in_transit", valuePaise: 1_000_000n, receivedPaise: 980_000n });
    const ev = await cell.store.readStream(T, `${T}/branch-transfer/${cashId}`);
    expect(ev.map((e) => e.type)).toEqual(["BranchTransferSent", "BranchTransferReceived"]);
    expect((ev[1]!.data as EventData<"BranchTransferReceived">).outstandingPaise).toBe("20000");
    // Both entries carry the reciprocal identifier.
    for (const [book, acc] of [[HO, BR], [PUNE, HO_ACCOUNT]] as const)
      for (const j of (await cell.gl.state(T, book)).journals.values()) for (const l of j.lines) if (l.accountId === acc) expect(l.dimensions.branch_transfer).toBe(cashId);
  });

  it("FIN-GRP-01 a later confirmation clears the transit; more than was sent is refused", async () => {
    const over = await plan(PUNE, "branch_receive", { transferId: cashId, amount: "300", account: "BANK" }, P.pune);
    expect(over.checks.find((c) => c.label === "Not more than is in transit")).toMatchObject({ ok: false });
    await planCommit(PUNE, "branch_receive", { transferId: cashId, account: "BANK", date: "2026-10-09" }, P.pune, P.puneCtrl);
    expect(await cell.branches.transfer(T, cashId)).toMatchObject({ status: "received", receivedPaise: 1_000_000n });
    expect((await recon()).pairs[0]).toMatchObject({ unexplained: "0", inTransit: [] });
  });

  it("FIN-GRP-01 two confirmations of the same remainder: one applies, the other is refused at commit with nothing applied", async () => {
    const sent = await planCommit(PUNE, "branch_transfer", { toBook: HO, kind: "cash", amount: "500", account: "BANK", date: "2026-10-10", narration: "Surplus cash to HO" }, P.pune, P.puneCtrl);
    const id = (sent.data as { transferId: string }).transferId;
    const a = await plan(HO, "branch_receive", { transferId: id, account: "BANK", date: "2026-10-11" });
    const b = await plan(HO, "branch_receive", { transferId: id, account: "CASH", date: "2026-10-11" });
    expect((await cell.ops.commit(T, a.planId, P.ctrl, a.hash)).status).toBe("committed");
    const seq = (await cell.gl.state(T, HO)).seq;
    await expect(cell.ops.commit(T, b.planId, P.ctrl, b.hash)).rejects.toThrow(/simulate again/);
    expect((await cell.gl.state(T, HO)).seq).toBe(seq);
    const r = (await recon()).pairs[0]!;
    expect(r).toMatchObject({ unexplained: "0", inTransit: [] });
  });

  it("FIN-GRP-01 an entry on a reciprocal account that no transfer explains shows as unexplained, never netted away", async () => {
    await cell.gl.execute(T, HO, { kind: "PostJournal", journalId: uuid(), txnDate: "2026-10-12", narration: "Adjust branch", lines: [L(BR, 7_500n), L("BIZEXP", -7_500n)] }, { principal: P.owner });
    await cell.settle();
    const r = await plan(HO, "branch_reconciliation", {}, P.ctrl);
    expect((r.data as { pairs: { unexplained: string }[] }).pairs[0]!.unexplained).toBe("7500");
    expect(r.checks.find((c) => /every difference explained/.test(c.label))).toMatchObject({ ok: false, detail: expect.stringMatching(/₹75 on the reciprocal accounts/) });
    await cell.gl.execute(T, HO, { kind: "PostJournal", journalId: uuid(), txnDate: "2026-10-12", narration: "Reverse adjust", lines: [L(BR, -7_500n), L("BIZEXP", 7_500n)] }, { principal: P.owner });
    await cell.settle();
  });

  it("FIN-GRP-01 the receiving book's people confirm; the sender cannot confirm its own transfer, nor post in the other book", async () => {
    const sent = await planCommit(HO, "branch_transfer", { toBook: PUNE, kind: "charge", amount: "1200", account: "BIZEXP", date: "2026-10-13", narration: "Share of software subscription" }, P.prep, P.ctrl);
    const id = (sent.data as { transferId: string }).transferId;
    // From the sending book, the transfer is not addressed to it.
    const wrong = await plan(HO, "branch_receive", { transferId: id, account: "BIZEXP" });
    expect(wrong.checks[0]).toMatchObject({ ok: false, label: "The transfer exists and is addressed to this book" });
    // A person scoped to the branch only cannot send from HO.
    await expect(plan(HO, "branch_transfer", { toBook: PUNE, kind: "cash", amount: "1", account: "BANK", narration: "x x" }, P.pune)).rejects.toThrow();
    await planCommit(PUNE, "branch_receive", { transferId: id, account: "BIZEXP", date: "2026-10-14" }, P.pune, P.puneCtrl);
    // A charge recovers HO's expense and puts it in the branch.
    const j = (await cell.gl.state(T, PUNE)).journals;
    expect([...j.values()].at(-1)!.lines.map((l) => [l.accountId, l.amount])).toEqual([["BIZEXP", "120000"], [HO_ACCOUNT, "-120000"]]);
  });
});

describe("design 6.5 goods at invoice price and GST between GSTINs", () => {
  it("6.5 goods go from HO at invoice price: stock at cost, the loading to a stock reserve; a return from a branch carries no cost", async () => {
    const p = await planCommit(HO, "branch_transfer", { toBook: PUNE, kind: "goods", amount: "12000", cost: "10000", account: "STOCK", date: "2026-10-15", narration: "Goods to Pune" }, P.prep, P.ctrl);
    expect(p.journals[0]!.lines.map((l) => [l.accountId, l.amount])).toEqual([[BR, "1200000"], ["STOCK", "-1000000"], [BRANCH_LOADING, "-200000"]]);
    const id = (p.data as { transferId: string }).transferId;
    await planCommit(PUNE, "branch_receive", { transferId: id, account: "STOCK", date: "2026-10-16" }, P.pune, P.puneCtrl);
    expect(await bal(PUNE, "STOCK")).toBe(1_200_000n);
    const back = await plan(PUNE, "branch_transfer", { toBook: HO, kind: "goods", amount: "100", cost: "80", account: "STOCK", narration: "Return" }, P.pune);
    expect(back.checks.find((c) => /A return to HO carries no cost/.test(c.label))).toMatchObject({ ok: false });
    const noCost = await plan(HO, "branch_transfer", { toBook: PUNE, kind: "goods", amount: "100", account: "STOCK", narration: "No cost" });
    expect(noCost.blocked).toBe(true);
  });

  it("6.5 GST: IGST between states, CGST and SGST within one; numbered tax invoices; input credit at the receiver, in proportion to what arrived", () => {
    expect(gstOn(1_000_000n, 1800, "29AAAAA0000A1Z5", "27AAAAA0000A1Z5")).toMatchObject({ igstPaise: 180_000n, cgstPaise: 0n, sgstPaise: 0n });
    expect(gstOn(1_000_001n, 1800, "29AAAAA0000A1Z5", "29AAAAA0000A2Z4")).toMatchObject({ igstPaise: 0n, cgstPaise: 90_000n, sgstPaise: 90_000n });
  });

  it("6.5 a taxable transfer between two GSTINs posts output tax at the sender and the credit at the receiver", async () => {
    const half = await plan(HO, "branch_transfer", { toBook: PUNE, kind: "charge", amount: "1000", account: "BIZEXP", narration: "Audit fee share" });
    expect(half.blocked).toBe(false);                                                // neither book registered: no GST
    await planCommit(HO, "branch_gstin", { gstin: "29AAACA1234A1Z5" }, P.ctrl, P.owner);
    const one = await plan(HO, "branch_transfer", { toBook: PUNE, kind: "charge", amount: "1000", account: "BIZEXP", narration: "Audit fee share" });
    expect(one.checks.find((c) => c.label === "Both books have a GSTIN, or neither")).toMatchObject({ ok: false });
    await planCommit(PUNE, "branch_gstin", { gstin: "27AAACA1234A1Z9" }, P.pune, P.puneCtrl);
    const noRate = await plan(HO, "branch_transfer", { toBook: PUNE, kind: "goods", amount: "10000", cost: "8000", account: "STOCK", narration: "Goods" });
    expect(noRate.checks.find((c) => /GST rate given/.test(c.label))).toMatchObject({ ok: false });
    const ids: string[] = [];
    for (const n of [1, 2]) {
      const p = await planCommit(HO, "branch_transfer", { toBook: PUNE, kind: "goods", amount: "10000", cost: "8000", account: "STOCK", gstRate: 18, date: "2026-10-17", narration: `Goods lot ${n}` }, P.prep, P.ctrl);
      expect(p.journals[0]!.lines.map((l) => [l.accountId, l.amount])).toEqual([[BR, "1180000"], ["STOCK", "-800000"], [BRANCH_LOADING, "-200000"], ["GSTOUT", "-180000"]]);
      ids.push((p.data as { transferId: string }).transferId);
    }
    const [a, b] = await Promise.all(ids.map((id) => cell.branches.transfer(T, id)));
    expect([a!.tax!.invoiceNo, b!.tax!.invoiceNo]).toEqual(["BT/ho/2026-27/0001", "BT/ho/2026-27/0002"]);
    expect(a!.tax).toMatchObject({ supplierGstin: "29AAACA1234A1Z5", recipientGstin: "27AAACA1234A1Z9", rateBp: 1800, igstPaise: 180_000n, cgstPaise: 0n });
    // Half the first lot arrives: half the credit. The rest: exactly the remainder.
    const half1 = await planCommit(PUNE, "branch_receive", { transferId: ids[0], amount: "5900", account: "STOCK", date: "2026-10-18" }, P.pune, P.puneCtrl);
    expect(half1.journals[0]!.lines.map((l) => [l.accountId, l.amount])).toEqual([["STOCK", "500000"], ["GSTIN", "90000"], [HO_ACCOUNT, "-590000"]]);
    await planCommit(PUNE, "branch_receive", { transferId: ids[0], account: "STOCK", date: "2026-10-19" }, P.pune, P.puneCtrl);
    await planCommit(PUNE, "branch_receive", { transferId: ids[1], account: "STOCK", date: "2026-10-19" }, P.pune, P.puneCtrl);
    expect(await bal(PUNE, "GSTIN")).toBe(360_000n);
    expect((await recon()).pairs[0]).toMatchObject({ unexplained: "0", inTransit: [] });
  });
});

describe("design 6.5 combination at period end", () => {
  it("6.5 the combined trial balance replaces reciprocal accounts by what is in transit and reserves loading on branch stock; it balances", async () => {
    // ₹1,000 cash still in transit at the period end.
    await planCommit(HO, "branch_transfer", { toBook: PUNE, kind: "cash", amount: "1000", account: "BANK", date: "2026-10-20", narration: "Float" }, P.prep, P.ctrl);
    // Goods sent: ₹12,000 (loading ₹2,000) + 2 x ₹10,000 taxable (loading ₹2,000 each): ₹6,000 loading on ₹32,000 at invoice price.
    // Closing stock of those goods in Pune: ₹16,000 at invoice price, so ₹3,000 loading is unrealised and ₹3,000 realised.
    const c = await plan(HO, "branch_combination", { periodEnd: "2026-10-31", closingStock: [{ branchBook: PUNE, amount: "16000" }] }, P.ctrl);
    expect(c.checks.filter((x) => !x.ok)).toEqual([]);
    const d = c.data as { total: string; unrealisedLoading: string; realisedLoading: string; books: string[]; rows: { accountId: string; combined: string; elimination: string }[] };
    expect(d.books).toEqual([HO, PUNE]);
    expect(d.total).toBe("0");
    expect([d.unrealisedLoading, d.realisedLoading]).toEqual(["300000", "300000"]);
    const row = (id: string) => d.rows.find((r) => r.accountId === id);
    expect(row(BR)!.combined).toBe("0");
    expect(row(HO_ACCOUNT)!.combined).toBe("0");
    expect(row(BRANCH_LOADING)!.combined).toBe("0");
    expect(row("TRANSIT_CASH")!.combined).toBe("100000");
    expect(row("URP_BRANCH_STOCK")!.combined).toBe("-300000");
    expect(row("LOADING_REALISED")!.combined).toBe("-300000");
    // GST stays: output at HO and input credit at Pune are real balances with two distinct GST persons.
    expect(row("GSTOUT")!.combined).toBe("-360000");
    expect(row("GSTIN")!.combined).toBe("360000");
    // Without closing stock, all loading on goods received is treated as unrealised, and said so.
    const blind = await plan(HO, "branch_combination", { periodEnd: "2026-10-31" }, P.ctrl);
    expect(blind.checks.some((x) => /closing stock of goods from HO not given/.test(x.label))).toBe(true);
    expect((blind.data as { realisedLoading: string }).realisedLoading).toBe("0");
    // Only a head-office book combines; a branch outside the person's scope is left out and named.
    expect((await plan(PUNE, "branch_combination", { periodEnd: "2026-10-31" }, P.pune)).blocked).toBe(true);
    const partial = await plan(HO, "branch_combination", { periodEnd: "2026-10-31" }, P.hoOnly);
    expect((partial.data as { books: string[]; outOfScope: string[] })).toMatchObject({ books: [HO], outOfScope: [PUNE] });
    expect(partial.checks.find((x) => x.label === "Your book scope covers every branch")).toMatchObject({ ok: false, detail: `left out: ${PUNE}` });
  });
});

describe("design 6.5 branch follow-ups", () => {
  const CHENNAI = "chennai", BR_CHENNAI = branchAccountId(CHENNAI);
  beforeAll(async () => {
    await cell.gl.openBook(T, CHENNAI, "acme", "company", P.owner);
    await cell.gl.execute(T, CHENNAI, { kind: "PostJournal", journalId: uuid(), txnDate: "2026-10-01", narration: "Opening", lines: [L("BANK", 1_000_000n), L("OPENING", -1_000_000n)] }, { principal: P.owner });
    await cell.settle();
    await planCommit(HO, "branch_link", { branchBook: CHENNAI, name: "Chennai branch" }, P.ctrl, P.owner);
  });
  type Pair = { branchBookId: string; unexplained: string; inTransit: { transferId: string; direction: string; inTransitPaise: string }[] };
  /** One pair's unexplained difference and what is in transit for `id` (other transfers of the pair are left aside). */
  const pairOf = async (branch: string, id: string) => {
    const p = ((await recon()).pairs as unknown as Pair[]).find((x) => x.branchBookId === branch)!;
    return { unexplained: p.unexplained, inTransit: p.inTransit.filter((t) => t.transferId === id) };
  };

  it("6.5 an agent's commit of a branch transfer waits for a person, whatever POL-505's autonomy level", async () => {
    await enrol(cell, T, ["agent:kuber"], [HO]);
    const p = await plan(HO, "branch_transfer", { toBook: CHENNAI, kind: "cash", amount: "100", account: "BANK", narration: "Float by agent" });
    const r = await cell.ops.commit(T, p.planId, "agent:kuber", p.hash);
    expect(r).toMatchObject({ status: "awaiting_person", message: expect.stringMatching(/transfers between head office and branches always need a person as checker/) });
    expect((await cell.ops.get(T, p.planId)).status).toBe("proposed");
    await cell.ops.discard(T, p.planId, P.prep, { codes: ["not_needed"], text: "test plan" });
  });

  it("6.5 between two branches: each posts against its Head Office account, HO routes it, and every pair reconciles; a shortfall is written off by the receiver", async () => {
    const sent = await planCommit(PUNE, "branch_transfer", { toBook: CHENNAI, kind: "cash", amount: "3000", account: "BANK", date: "2026-10-20", narration: "Cash to Chennai" }, P.pune, P.puneCtrl);
    const id = (sent.data as { transferId: string }).transferId;
    expect(sent.summary).toMatch(/routes it through its Branch accounts/);
    await planCommit(CHENNAI, "branch_receive", { transferId: id, amount: "2500", account: "BANK", date: "2026-10-20" }, P.prep, P.ctrl);
    // Before HO routes it: in transit on both pairs, nothing unexplained, and the routing is flagged.
    expect(await pairOf(PUNE, id)).toMatchObject({ unexplained: "0", inTransit: [expect.objectContaining({ transferId: id, direction: "branch_to_branch", inTransitPaise: "300000" })] });
    expect(await pairOf(CHENNAI, id)).toMatchObject({ unexplained: "0", inTransit: [expect.objectContaining({ transferId: id, inTransitPaise: "-250000" })] });
    const flagged = await plan(HO, "branch_reconciliation", {}, P.ctrl);
    expect(flagged.checks.find((c) => c.label === `${PUNE}: transfers with other branches routed by ${HO}`)).toMatchObject({ ok: false });
    const routed = await planCommit(HO, "branch_route", { transferId: id }, P.prep, P.ctrl);
    expect(routed.journals[0]!.lines.map((l) => [l.accountId, l.amount])).toEqual([[BR_CHENNAI, "300000"], [BR, "-300000"]]);
    expect((await plan(HO, "branch_route", { transferId: id }, P.prep)).checks.find((c) => c.label === "Not routed already")).toMatchObject({ ok: false });
    expect(await pairOf(PUNE, id)).toMatchObject({ unexplained: "0", inTransit: [] });
    expect(await pairOf(CHENNAI, id)).toMatchObject({ unexplained: "0", inTransit: [expect.objectContaining({ transferId: id, inTransitPaise: "50000" })] });
    // The ₹500 never arrives: Chennai writes it off with a reason; the transfer closes and nothing is left in transit.
    const wo = await planCommit(CHENNAI, "branch_writeoff", { transferId: id, account: "BIZEXP", reason: "cash short on count, police report filed", date: "2026-10-20" }, P.prep, P.ctrl);
    expect(wo.journals[0]!.lines.map((l) => [l.accountId, l.amount])).toEqual([["BIZEXP", "50000"], [HO_ACCOUNT, "-50000"]]);
    expect(await cell.branches.transfer(T, id)).toMatchObject({ status: "written_off", writtenOffPaise: 50_000n, receivedPaise: 300_000n });
    expect(await pairOf(CHENNAI, id)).toMatchObject({ unexplained: "0", inTransit: [] });
    expect((await plan(CHENNAI, "branch_writeoff", { transferId: id, account: "BIZEXP", reason: "again" }, P.prep)).blocked).toBe(true);
    const ev = await cell.store.readStream(T, `${T}/branch-transfer/${id}`);
    expect(ev.map((e) => e.type)).toEqual(["BranchTransferSent", "BranchTransferReceived", "BranchTransferRouted", "BranchTransferWrittenOff"]);
    // Goods do not move between two branches.
    expect((await plan(PUNE, "branch_transfer", { toBook: CHENNAI, kind: "goods", amount: "100", cost: "80", account: "STOCK", narration: "Goods" }, P.pune)).checks
      .find((c) => c.label === "Goods move between head office and a branch")).toMatchObject({ ok: false });
  });

  it("6.5 goods returned by a branch go back into HO's stock at cost; the loading on them leaves the stock reserve", async () => {
    const withCost = await plan(PUNE, "branch_transfer", { toBook: HO, kind: "goods", amount: "1000", cost: "800", account: "STOCK", gstRate: 18, narration: "Return" }, P.pune);
    expect(withCost.checks.find((c) => /A return to HO carries no cost/.test(c.label))).toMatchObject({ ok: false });
    const sent = await planCommit(PUNE, "branch_transfer", { toBook: HO, kind: "goods", amount: "1000", account: "STOCK", gstRate: 18, date: "2026-10-20", narration: "Damaged lot returned" }, P.pune, P.puneCtrl);
    expect(sent.journals[0]!.lines.map((l) => [l.accountId, l.amount])).toEqual([[HO_ACCOUNT, "118000"], ["STOCK", "-100000"], ["GSTOUT", "-18000"]]);
    const id = (sent.data as { transferId: string }).transferId;
    expect((await plan(HO, "branch_receive", { transferId: id, account: "STOCK" })).checks.find((c) => /Cost of the returned goods/.test(c.label))).toMatchObject({ ok: false });
    const loadingBefore = await bal(HO, BRANCH_LOADING);
    const got = await planCommit(HO, "branch_receive", { transferId: id, account: "STOCK", cost: "800", date: "2026-10-20" }, P.prep, P.ctrl);
    expect(got.journals[0]!.lines.map((l) => [l.accountId, l.amount])).toEqual([["STOCK", "80000"], [BRANCH_LOADING, "20000"], ["GSTIN", "18000"], [BR, "-118000"]]);
    expect(await bal(HO, BRANCH_LOADING)).toBe(loadingBefore + 20_000n);
    expect(await pairOf(PUNE, id)).toMatchObject({ unexplained: "0", inTransit: [] });
  });
});
