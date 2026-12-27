/**
 * Finance requirements for fund accounting (not-for-profit books). Each test is named by the requirement it proves:
 *   FIN-FUND-01  funds by kind (unrestricted, restricted, endowment) with purpose, donor, period and allowed banks; every
 *                line tagged fund=<id>, untagged lines are the general fund; balances roll forward and tie to the ledger;
 *                unknown, not-yet-started and closed funds and spending an endowment's principal are refused at the ledger
 *   FIN-FUND-02  transfers between funds and grant recognition, approved by someone other than the preparer, never more
 *                than held; leaving a restricted fund needs evidence; an endowment gives up only what it earned above its
 *                corpus; overspending, spending outside the period and paying from a bank the fund may not use are reported
 *   FIN-FUND-03  donation receipts numbered without gaps per fiscal year, tied to the journal, never more than it
 *                received; cash over ₹2,000 and gifts in kind get no 80G; a cancelled receipt keeps its number
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { uuid, type Line } from "@kuber/contracts";
import type { Cell } from "@kuber/core";
import { enrol, startCell } from "./helpers.ts";

const T = "funds";
const SU = "superuser:ravi", CTRL = "controller:asha", STAFF = "staff:pia", AUD = "auditor:ana";
const clock = { value: "2026-10-31" };
let cell: Cell, stop: () => Promise<void>;
const B = "ngo1";

const R = (rupees: number) => BigInt(Math.round(rupees * 100)).toString();
const N = (rupees: number) => (-BigInt(R(rupees))).toString();
const failing = (p: { checks: { label: string; ok: boolean; blocking: boolean }[] }) => p.checks.filter((c) => !c.ok && c.blocking).map((c) => c.label);
async function planCommit(op: string, input: unknown, approver = SU, preparer = CTRL) {
  const p = await cell.ops.plan(T, B, preparer, op, input);
  expect(p.blocked, JSON.stringify(p.checks.filter((c) => !c.ok))).toBe(false);
  const r = await cell.ops.commit(T, p.planId, approver, p.hash);
  expect(r.status).toBe("committed");
  await cell.settle();
  return p;
}
async function post(date: string, lines: (Omit<Line, "dimensions"> & { dimensions?: Record<string, string> })[], narration = "entry") {
  const journalId = uuid();
  await cell.gl.execute(T, B, { kind: "PostJournal", journalId, txnDate: date, narration, voucherType: "journal", lines: lines.map((l) => ({ dimensions: {}, ...l })) }, { principal: SU });
  await cell.settle();
  return journalId;
}
const fundOf = (id: string) => ({ dimensions: { fund: id } });
const view = (from = "2026-04-01", to = "2026-10-31") => cell.funds.view(T, B, AUD, from, to);
const row = async (id: string) => (await view()).funds.find((f) => f.fundId === id)!;
const fund = (o: { fundId: string; name: string; kind: "unrestricted" | "restricted" | "endowment"; endDate?: string; closedOn?: string; allowedBanks?: string[]; startDate?: string }) =>
  cell.funds.setFund(T, B, STAFF, { purpose: `${o.name} purpose`, donor: "A donor", startDate: o.startDate ?? "2026-04-01", endDate: o.endDate ?? null, closedOn: o.closedOn ?? null, allowedBanks: o.allowedBanks ?? [], ...o });

beforeAll(async () => {
  const f = await startCell(clock);
  cell = f.cell; stop = f.stop;
  await enrol(cell, T, [SU, CTRL, STAFF, AUD]);
  // These requirements test the second-approver control, which a workspace switches on (off by default since 28 Nov 2026).
  await cell.identity.setSettings(T, SU, { soloOwner: false, sodLimitPaise: null, requireSecondApprover: true });
  await cell.gl.openBook(T, B, T, "nonprofit", SU, { framework: "Ind AS" });
  await cell.gl.execute(T, B, { kind: "AddAccount", account: { accountId: "FCRABANK", name: "FCRA bank account", nature: "asset", taxonomyTag: "BS.cash", isGroupAccount: false, isContra: false, isControl: false, isCashLike: true, requiredDims: [] } }, { principal: SU });
  await cell.gl.execute(T, B, { kind: "AddAccount", account: { accountId: "CORPUS", name: "Corpus and endowment funds", nature: "equity", taxonomyTag: "BS.capital", isGroupAccount: false, isContra: false, isControl: false, isCashLike: false, requiredDims: [] } }, { principal: SU });
  await cell.gl.execute(T, B, { kind: "AddAccount", account: { accountId: "GRANTDEF", name: "Grants received, conditions not yet met", nature: "liability", taxonomyTag: "BS.other_current_liabilities", isGroupAccount: false, isContra: false, isControl: false, isCashLike: false, requiredDims: [] } }, { principal: SU });
  // The accumulated general fund brought forward.
  await post("2026-04-01", [{ accountId: "BANK", amount: R(500_000) }, { accountId: "OPENING", amount: N(500_000) }], "Opening");
  await fund({ fundId: "SCHOOL", name: "School meals", kind: "restricted", endDate: "2026-09-30" });
  await fund({ fundId: "FCRA-HEALTH", name: "Health camps (foreign)", kind: "restricted", allowedBanks: ["FCRABANK"] });
  await fund({ fundId: "CORPUS-1", name: "Scholarship endowment", kind: "endowment" });
  await fund({ fundId: "OLD", name: "Flood relief 2025", kind: "restricted", startDate: "2025-08-01", closedOn: "2026-05-31" });
}, 120_000);
afterAll(async () => { await stop?.(); });

// ====================================================================== FIN-FUND-01
describe("FIN-FUND-01 funds, restrictions and balances tied to the ledger", () => {
  it("FIN-FUND-01 income and spending tagged to a fund give its balance; untagged lines are the general fund; the statement ties to the ledger", async () => {
    await post("2026-05-01", [{ accountId: "BANK", amount: R(200_000) }, { accountId: "DONATIONS", amount: N(200_000), ...fundOf("SCHOOL") }], "School meals gift");
    await post("2026-06-01", [{ accountId: "PROGRAM", amount: R(80_000), ...fundOf("SCHOOL") }, { accountId: "BANK", amount: N(80_000) }], "Meals");
    await post("2026-06-02", [{ accountId: "ADMIN", amount: R(10_000) }, { accountId: "BANK", amount: N(10_000) }], "Rent");
    const v = await view();
    expect(v.funds.find((f) => f.fundId === "SCHOOL")).toMatchObject({ kind: "restricted", income: R(200_000), expenditure: R(80_000), closing: R(120_000), ties: true });
    expect(v.funds.find((f) => f.fundId === "GENERAL")).toMatchObject({ kind: "unrestricted", broughtIn: R(500_000), expenditure: R(10_000), closing: R(490_000) });
    expect(v.ties).toBe(true);
    expect(v.totals.restricted).toBe(R(120_000));
    // Roll forward: the period from July opens at the June closing.
    const later = await cell.funds.view(T, B, AUD, "2026-07-01", "2026-10-31");
    expect(later.funds.find((f) => f.fundId === "SCHOOL")!.opening).toBe(R(120_000));
  });

  it("FIN-FUND-01 postings to an unknown, not-yet-started or closed fund, and spending an endowment's principal, are refused at the ledger", async () => {
    await expect(post("2026-06-05", [{ accountId: "PROGRAM", amount: R(100), ...fundOf("NOPE") }, { accountId: "BANK", amount: N(100) }])).rejects.toThrow(/Unknown fund/);
    await expect(post("2026-06-05", [{ accountId: "PROGRAM", amount: R(100), ...fundOf("OLD") }, { accountId: "BANK", amount: N(100) }])).rejects.toThrow(/closed/);
    await fund({ fundId: "FUTURE", name: "Next year's camp", kind: "restricted", startDate: "2027-01-01" });
    await expect(post("2026-06-05", [{ accountId: "PROGRAM", amount: R(100), ...fundOf("FUTURE") }, { accountId: "BANK", amount: N(100) }])).rejects.toThrow(/starts on/);
    await post("2026-05-10", [{ accountId: "BANK", amount: R(1_000_000) }, { accountId: "CORPUS", amount: N(1_000_000), ...fundOf("CORPUS-1") }], "Corpus donation");
    await expect(post("2026-06-05", [{ accountId: "PROGRAM", amount: R(100), ...fundOf("CORPUS-1") }, { accountId: "BANK", amount: N(100) }])).rejects.toThrow(/endowment/);
  });

  it("FIN-FUND-01 a fund's kind cannot change once it has postings; GENERAL is reserved; allowed banks must be bank accounts", async () => {
    await expect(fund({ fundId: "SCHOOL", name: "School meals", kind: "unrestricted" })).rejects.toThrow(/restriction changes only by a transfer/);
    await expect(fund({ fundId: "GENERAL", name: "General", kind: "restricted" })).rejects.toThrow(/GENERAL/);
    await expect(fund({ fundId: "X", name: "Bad bank", kind: "restricted", allowedBanks: ["PROGRAM"] })).rejects.toThrow(/not a bank/);
    await expect(cell.funds.setFund(T, B, AUD, { fundId: "Y", name: "Auditor fund", kind: "restricted", purpose: null, donor: null, startDate: "2026-04-01", endDate: null, closedOn: null, allowedBanks: [] })).rejects.toThrow();
  });
});

// ====================================================================== FIN-FUND-02
describe("FIN-FUND-02 transfers, grants and breaches", () => {
  it("FIN-FUND-02 a transfer out of a restricted fund needs evidence, never more than it holds, and a different approver", async () => {
    const noEvidence = await cell.ops.plan(T, B, CTRL, "transfer_between_funds", { fromFund: "SCHOOL", toFund: "GENERAL", amount: "10000", date: "2026-07-01", reason: "release" });
    expect(failing(noEvidence)).toContain("The donor's release or proof the purpose was met");
    const tooMuch = await cell.ops.plan(T, B, CTRL, "transfer_between_funds", { fromFund: "SCHOOL", toFund: "GENERAL", amount: "500000", date: "2026-07-01", reason: "release", evidence: "donor letter 12" });
    expect(failing(tooMuch)).toContain("Not more than School meals holds");
    const p = await cell.ops.plan(T, B, CTRL, "transfer_between_funds", { fromFund: "SCHOOL", toFund: "GENERAL", amount: "20000", date: "2026-07-01", reason: "surplus released", evidence: "donor letter 12" });
    await expect(cell.ops.commit(T, p.planId, CTRL, p.hash)).rejects.toThrow();
    expect((await cell.ops.commit(T, p.planId, SU, p.hash)).status).toBe("committed");
    await cell.settle();
    const v = await view();
    expect(v.funds.find((f) => f.fundId === "SCHOOL")).toMatchObject({ transfers: N(20_000), closing: R(100_000) });
    expect(v.funds.find((f) => f.fundId === "GENERAL")!.transfers).toBe(R(20_000));
    expect(v.ties).toBe(true);
    expect(v.movements.at(-1)).toMatchObject({ kind: "transfer", fromFund: "SCHOOL", toFund: "GENERAL", amount: R(20_000), evidence: "donor letter 12", by: SU });
  });

  it("FIN-FUND-02 an endowment gives up only what it earned above its corpus, unless its terms release the principal", async () => {
    await post("2026-08-01", [{ accountId: "BANK", amount: R(60_000) }, { accountId: "OTHERINC", amount: N(60_000), ...fundOf("CORPUS-1") }], "Interest on corpus");
    const over = await cell.ops.plan(T, B, CTRL, "transfer_between_funds", { fromFund: "CORPUS-1", toFund: "GENERAL", amount: "70000", date: "2026-08-02", reason: "scholarships", evidence: "trust deed clause 4" });
    expect(failing(over)).toContain("Only what the endowment earned above its corpus");
    await planCommit("transfer_between_funds", { fromFund: "CORPUS-1", toFund: "GENERAL", amount: "60000", date: "2026-08-02", reason: "scholarships", evidence: "trust deed clause 4" });
    expect((await row("CORPUS-1")).closing).toBe(R(1_000_000));
    const release = await cell.ops.plan(T, B, CTRL, "transfer_between_funds", { fromFund: "CORPUS-1", toFund: "GENERAL", amount: "1000", date: "2026-08-03", reason: "principal", releasePrincipal: true });
    expect(failing(release)).toContain("The endowment's terms release its principal");
  });

  it("FIN-FUND-02 a grant received with conditions is a liability until recognised, never more than is held", async () => {
    await post("2026-07-10", [{ accountId: "FCRABANK", amount: R(300_000) }, { accountId: "GRANTDEF", amount: N(300_000), ...fundOf("FCRA-HEALTH") }], "Foreign grant, conditional");
    expect(await row("FCRA-HEALTH")).toMatchObject({ deferred: R(300_000), closing: "0" });
    const over = await cell.ops.plan(T, B, CTRL, "recognise_grant", { fundId: "FCRA-HEALTH", amount: "400000", date: "2026-08-15", evidence: "milestone 1 report" });
    expect(failing(over)).toContain("Not more than is held for the fund");
    await planCommit("recognise_grant", { fundId: "FCRA-HEALTH", amount: "100000", date: "2026-08-15", evidence: "milestone 1 report" });
    expect(await row("FCRA-HEALTH")).toMatchObject({ deferred: R(200_000), income: R(100_000), closing: R(100_000) });
    expect((await view()).totals.deferred).toBe(R(200_000));
  });

  it("FIN-FUND-02 overspending, spending after the fund's period and paying from a bank the fund may not use are reported", async () => {
    await post("2026-09-01", [{ accountId: "PROGRAM", amount: R(30_000), ...fundOf("FCRA-HEALTH") }, { accountId: "BANK", amount: N(30_000) }], "Camp paid from the local account");
    await post("2026-10-05", [{ accountId: "PROGRAM", amount: R(150_000), ...fundOf("SCHOOL") }, { accountId: "BANK", amount: N(150_000) }], "Meals after the period");
    const v = await view();
    const kinds = v.breaches.map((b) => `${b.fundId}:${b.kind}`);
    expect(kinds).toEqual(expect.arrayContaining(["FCRA-HEALTH:wrong_bank", "SCHOOL:outside_period", "SCHOOL:overspent"]));
    expect(kinds.some((k) => k.startsWith("CORPUS-1"))).toBe(false);
    expect(v.ties).toBe(true);
  });
});

// ====================================================================== FIN-FUND-03
describe("FIN-FUND-03 donation receipts", () => {
  let gift: string, cashGift: string;
  beforeAll(async () => {
    gift = await post("2026-10-10", [{ accountId: "BANK", amount: R(50_000) }, { accountId: "DONATIONS", amount: N(50_000) }], "Gift from Meera");
    cashGift = await post("2026-10-11", [{ accountId: "CASH", amount: R(5_000) }, { accountId: "DONATIONS", amount: N(5_000) }], "Cash gift");
  });
  const issue = (o: Partial<Parameters<Cell["funds"]["issueReceipt"]>[3]> & { journalId: string; amount: string }) =>
    cell.funds.issueReceipt(T, B, STAFF, { donorName: "Meera Iyer", donorPartyId: null, pan: "ABCDE1234F", address: "Chennai", mode: "bank", fundId: null, date: "2026-10-10", section80G: true, ...o });

  it("FIN-FUND-03 receipts are numbered without gaps per fiscal year and never exceed what the journal received", async () => {
    const a = await issue({ journalId: gift, amount: R(30_000) });
    const b = await issue({ journalId: gift, amount: R(20_000) });
    expect([a.number, b.number]).toEqual(["DR/2026-27/0001", "DR/2026-27/0002"]);
    expect(a.section80G).toBe(true);
    await expect(issue({ journalId: gift, amount: R(1) })).rejects.toThrow(/already receipted/);
    await expect(issue({ journalId: gift, amount: R(1), fundId: "SCHOOL" })).rejects.toThrow(/received/);
    await expect(issue({ journalId: gift, amount: R(1), pan: "BAD" })).rejects.toThrow(/PAN/);
  });

  it("FIN-FUND-03 cash over ₹2,000 gets no 80G; a cancelled receipt keeps its number and frees the amount", async () => {
    const c = await issue({ journalId: cashGift, amount: R(5_000), mode: "cash", date: "2026-10-11" });
    expect(c).toMatchObject({ number: "DR/2026-27/0003", section80G: false });
    expect(c.note).toMatch(/80G/);
    await cell.funds.cancelReceipt(T, B, STAFF, c.receiptId, "issued to the wrong name");
    const again = await issue({ journalId: cashGift, amount: R(5_000), mode: "cash", donorName: "Arun Rao", date: "2026-10-11" });
    expect(again.number).toBe("DR/2026-27/0004");
    const v = await view();
    expect(v.receipts.map((r) => [r.number, !!r.cancelled])).toEqual([["DR/2026-27/0001", false], ["DR/2026-27/0002", false], ["DR/2026-27/0003", true], ["DR/2026-27/0004", false]]);
  });
});
