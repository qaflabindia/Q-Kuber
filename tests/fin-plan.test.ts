/**
 * Finance requirements for budgets, spending control, cost allocation and the management pack (CFO gates G2/G3). Each
 * test is named by the requirement it proves:
 *   FIN-PLAN-01  approved budget, latest forecast and scenarios kept apart, with account, segment, month, driver and owner;
 *                a revision keeps the original baseline; a forecast cannot overwrite the budget or an actual; an
 *                unapproved version cannot authorise spending
 *   FIN-PLAN-02  budget ₹1,00,000, PO ₹60,000, ₹20,000 recognised: ₹40,000 committed and ₹40,000 available
 *   FIN-PLAN-03  two ₹60,000 requests against ₹1,00,000 cannot both pass a hard limit; overrides need authority and a
 *                reason; an overdue emergency ratification escalates; transfers are approved by someone else; the budget
 *                never stops a liability being recorded
 *   FIN-COST-01  a ₹1,00,000 pool at 60:40 gives ₹60,000 / ₹40,000; a zero driver holds the run; segment totals equal the
 *                management P&L; unassigned costs stay visible
 *   FIN-RPT-03   the management pack: every figure traced to its source and labelled actual, budget, committed, forecast
 *                or hypothetical
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { uuid, type Line } from "@kuber/contracts";
import { buildServer, type Cell } from "@kuber/core";
import { split } from "@kuber/planning";
import { CORE_AUTH_SECRET, enrol, signedInject, startCell } from "./helpers.ts";

const T = "planning";
const SU = "superuser:ravi", CTRL = "controller:asha", CTRL2 = "controller:kiran", STAFF = "staff:pia", STAFF2 = "staff:raj", TREAS = "treasurer:meena", AUD = "auditor:ana";
const clock = { value: "2026-10-31" };
let cell: Cell, stop: () => Promise<void>, app: ReturnType<typeof buildServer>, send: ReturnType<typeof signedInject>;

const L = (accountId: string, amount: bigint, extra: Partial<Line> = {}): Line => ({ accountId, amount: amount.toString(), dimensions: {}, ...extra });
const R = (rupees: number) => BigInt(Math.round(rupees * 100));
const P = (rupees: number) => R(rupees).toString();
async function journal(book: string, txnDate: string, narration: string, lines: Line[], voucherType = "journal") {
  const journalId = uuid();
  await cell.gl.execute(T, book, { kind: "PostJournal", journalId, txnDate, narration, voucherType, lines }, { principal: SU });
  return journalId;
}
async function openBook(book: string) {
  await cell.gl.openBook(T, book, T, "company", SU, { framework: "Ind AS" });
  for (const [id, name, nature, tag] of [["TRAVEL", "Travel", "expense", "PL.other_expenses"], ["PPE", "Property, plant and equipment", "asset", "BS.ppe"], ["ACCRUALS", "Accrued expenses", "liability", "BS.other_current_liabilities"]] as const)
    await cell.gl.execute(T, book, { kind: "AddAccount", account: { accountId: id, name, nature, taxonomyTag: tag, isGroupAccount: false, isContra: false, isControl: false, isCashLike: false, requiredDims: [] } }, { principal: SU });
  await cell.settle();
}
const api = (book: string, principal: string, method: "GET" | "POST", path: string, payload?: unknown) =>
  send({ method, tenant: T, principal, url: `/v1/tenants/${T}/books/${book}${path}`, payload });
const ok = async (r: Promise<{ statusCode: number; json: () => any; body: string }>, code = [200, 201]) => {
  const x = await r;
  if (!code.includes(x.statusCode)) throw new Error(`${x.statusCode}: ${x.body}`);
  return x.json();
};
async function budget(book: string, name: string, lines: { accountId: string; segment?: string | null; month?: string; amount: number }[], o: { kind?: string; revises?: string; dimension?: string; control?: string; basis?: string; preparer?: string; approver?: string; assumptions?: string } = {}) {
  const preparer = o.preparer ?? STAFF;
  const v = await ok(api(book, preparer, "POST", "/budgets/versions", { kind: o.kind ?? "budget", name, fiscalYearFrom: "2026-04-01", fiscalYearTo: "2027-03-31", revises: o.revises ?? null,
    dimension: o.dimension ?? null, ...(o.control ? { control: o.control } : {}), ...(o.basis ? { basis: o.basis } : {}), assumptions: o.assumptions ?? null }));
  await ok(api(book, preparer, "POST", `/budgets/versions/${v.versionId}/lines`, { lines: lines.map((l) => ({ accountId: l.accountId, segment: l.segment ?? null, month: l.month ?? "2026-10",
    amount: P(l.amount), driver: "headcount × rate", owner: "Head of operations" })) }));
  await ok(api(book, preparer, "POST", `/budgets/versions/${v.versionId}/submit`));
  if (o.approver !== "none") await ok(api(book, o.approver ?? CTRL, "POST", `/budgets/versions/${v.versionId}/decide`, { approved: true, note: "Board approved" }));
  return v.versionId as string;
}
const row = (view: any, accountId: string, segment: string | null = null) => view.rows.find((r: any) => r.accountId === accountId && r.segment === segment);

beforeAll(async () => {
  const f = await startCell(clock);
  cell = f.cell; stop = f.stop;
  await enrol(cell, T, [SU, CTRL, CTRL2, STAFF, STAFF2, TREAS, AUD]);
  await cell.parties.register(T, STAFF, { partyId: "V-ONE", entityId: T, kind: "vendor", name: "Vendor one", effectiveFrom: "2026-04-01", terms: { creditDays: 30 } });
  await cell.parties.register(T, STAFF, { partyId: "C-ONE", entityId: T, kind: "customer", name: "Customer one", effectiveFrom: "2026-04-01", terms: { creditDays: 30 } });
  app = buildServer(cell, { auth: { secret: CORE_AUTH_SECRET } });
  send = signedInject(app);
  await cell.settle();
}, 120_000);
afterAll(async () => { await app?.close(); await stop?.(); });

// ====================================================================== withdraw (26 Nov 2026)
describe("a submitted version is withdrawn by its preparer before a decision", () => {
  const B = "wd1";
  it("goes back to draft with the reason; others cannot withdraw; a decided version cannot be withdrawn", async () => {
    await openBook(B);
    const v = await budget(B, "Withdraw me", [{ accountId: "TRAVEL", amount: 1000 }], { approver: "none" });
    const other = await api(B, STAFF2, "POST", `/budgets/versions/${v}/withdraw`, { reason: "not mine" });
    expect(other.statusCode).toBe(403);
    const short = await api(B, STAFF, "POST", `/budgets/versions/${v}/withdraw`, { reason: "x" });
    expect(short.statusCode).toBe(400);
    const w = await ok(api(B, STAFF, "POST", `/budgets/versions/${v}/withdraw`, { reason: "built with the wrong script" }));
    expect(w.status).toBe("draft");
    expect(w.submittedBy).toBeNull();
    expect(w.note).toBe(`Withdrawn by ${STAFF}: built with the wrong script`);
    const again = await api(B, STAFF, "POST", `/budgets/versions/${v}/withdraw`, { reason: "twice" });
    expect(again.statusCode).toBe(409);
    // A withdrawn draft can be corrected and submitted again, then decided as usual.
    await ok(api(B, STAFF, "POST", `/budgets/versions/${v}/submit`));
    await ok(api(B, CTRL, "POST", `/budgets/versions/${v}/decide`, { approved: true, note: "ok" }));
    const late = await api(B, STAFF, "POST", `/budgets/versions/${v}/withdraw`, { reason: "too late now" });
    expect(late.statusCode).toBe(409);
  });
});

// ====================================================================== FIN-PLAN-01
describe("FIN-PLAN-01 budget, forecast and scenarios", () => {
  const B = "pl1";
  let v1: string;
  beforeAll(async () => { await openBook(B); });

  it("FIN-PLAN-01 an unapproved version cannot authorise spending; the preparer cannot approve it", async () => {
    v1 = await budget(B, "FY27 budget", [{ accountId: "BIZEXP", amount: 100_000 }], { approver: "none" });
    let r = await api(B, STAFF, "POST", "/budgets/requests", { accountId: "BIZEXP", amount: P(1_000), date: "2026-10-15", description: "Stationery" });
    expect(r.statusCode).toBe(409);
    expect(r.json().error).toBe("no_budget");
    expect((await api(B, STAFF, "POST", `/budgets/versions/${v1}/decide`, { approved: true })).statusCode).toBe(403);   // staff has no budget.approve
    const own = await budget(B, "Controller's own", [{ accountId: "TRAVEL", amount: 1 }], { preparer: CTRL, approver: "none" });
    r = await api(B, CTRL, "POST", `/budgets/versions/${own}/decide`, { approved: true });
    expect(r.statusCode).toBe(403);
    expect(r.json().message).toMatch(/maker-checker/);
    await ok(api(B, CTRL, "POST", `/budgets/versions/${v1}/decide`, { approved: true, note: "Board approved" }));
    const req = await ok(api(B, STAFF, "POST", "/budgets/requests", { accountId: "BIZEXP", amount: P(1_000), date: "2026-10-15", description: "Stationery" }));
    expect(req.versionId).toBe(v1);
  });

  it("FIN-PLAN-01 lines carry account, month, driver and owner; an approved version never changes", async () => {
    const view = await ok(api(B, AUD, "GET", "/budgets?on=2026-10-31"));
    const v = view.versions.find((x: any) => x.versionId === v1);
    expect(v.lines[0]).toMatchObject({ accountId: "BIZEXP", month: "2026-10", amount: P(100_000), driver: "headcount × rate", owner: "Head of operations" });
    expect(v.decidedBy).toBe(CTRL);
    const r = await api(B, STAFF, "POST", `/budgets/versions/${v1}/lines`, { lines: [{ accountId: "BIZEXP", month: "2026-10", amount: P(1), owner: "x y" }] });
    expect(r.statusCode).toBe(409);
    expect(r.json().message).toMatch(/revision/);
  });

  it("FIN-PLAN-01 a revised forecast cannot overwrite the budget or the actuals", async () => {
    await journal(B, "2026-10-10", "Spend", [L("BIZEXP", R(30_000)), L("BANK", -R(30_000))]);
    const before = await ok(api(B, AUD, "GET", "/budgets?on=2026-10-31"));
    const f1 = await budget(B, "Forecast Q3", [{ accountId: "BIZEXP", amount: 150_000 }], { kind: "forecast" });
    const f2 = await budget(B, "Forecast Q3 revised", [{ accountId: "BIZEXP", amount: 170_000 }], { kind: "forecast", revises: f1 });
    const after = await ok(api(B, AUD, "GET", "/budgets?on=2026-10-31"));
    expect(after.forecast.versionId).toBe(f2);
    expect(row(after, "BIZEXP")).toMatchObject({ budget: P(100_000), actual: P(30_000), forecast: P(170_000) });
    expect(row(after, "BIZEXP").budget).toBe(row(before, "BIZEXP").budget);
    expect(after.budget.versionId).toBe(v1);
    // A forecast never controls spending.
    expect((await api(B, STAFF, "POST", "/budgets/versions", { kind: "forecast", name: "Bad", fiscalYearFrom: "2026-04-01", fiscalYearTo: "2027-03-31", control: "hard" })).statusCode).toBe(400);
  });

  it("FIN-PLAN-01 a budget revision keeps the original baseline; scenarios are labelled and never control", async () => {
    const v2 = await budget(B, "FY27 budget, revision 1", [{ accountId: "BIZEXP", amount: 120_000 }], { revises: v1, approver: CTRL2 });
    const view = await ok(api(B, AUD, "GET", "/budgets?on=2026-10-31"));
    expect(view.budget.versionId).toBe(v2);
    expect(view.baseline.versionId).toBe(v1);
    expect(row(view, "BIZEXP")).toMatchObject({ budget: P(120_000), baseline: P(100_000) });
    expect(view.versions.find((x: any) => x.versionId === v1)).toMatchObject({ status: "approved", superseded: true });
    const sc = await budget(B, "Downside: volumes −20%", [{ accountId: "BIZEXP", amount: 90_000 }], { kind: "scenario", assumptions: "volumes fall 20%" });
    const v3 = await ok(api(B, AUD, "GET", "/budgets?on=2026-10-31"));
    expect(v3.budget.versionId).toBe(v2);
    expect(v3.versions.find((x: any) => x.versionId === sc)).toMatchObject({ kind: "scenario", control: "none", current: false });
  });
});

// ====================================================================== FIN-PLAN-02
describe("FIN-PLAN-02 commitments and the consumption basis", () => {
  const B = "pl2";
  let req: string;
  beforeAll(async () => { await openBook(B); await budget(B, "FY27 budget", [{ accountId: "BIZEXP", amount: 100_000 }]); });

  it("FIN-PLAN-02 budget ₹1,00,000; PO ₹60,000; ₹20,000 recognised leaves ₹40,000 committed and ₹40,000 available", async () => {
    req = (await ok(api(B, STAFF, "POST", "/budgets/requests", { accountId: "BIZEXP", amount: P(60_000), date: "2026-10-05", description: "PO 77: maintenance contract", partyId: "V-ONE" }))).requestId;
    let view = await ok(api(B, AUD, "GET", "/budgets?on=2026-10-31"));
    expect(row(view, "BIZEXP")).toMatchObject({ reserved: P(60_000), committed: "0", available: P(40_000) });
    expect((await api(B, STAFF, "POST", `/budgets/requests/${req}/decide`, { approved: true })).statusCode).toBe(403);
    await ok(api(B, CTRL, "POST", `/budgets/requests/${req}/decide`, { approved: true, note: "PO issued" }));
    await journal(B, "2026-10-20", "Bill 1 against PO 77", [L("BIZEXP", R(20_000), { dimensions: { commitment: req } }), L("CREDITORS", -R(20_000), { partyId: "V-ONE", dimensions: { doc: "B-1" } })], "purchase");
    view = await ok(api(B, AUD, "GET", "/budgets?on=2026-10-31"));
    expect(row(view, "BIZEXP")).toMatchObject({ budget: P(100_000), actual: P(20_000), committed: P(40_000), reserved: "0", available: P(40_000), consumedByCommitments: P(20_000) });
  });

  it("FIN-PLAN-02 recognising more than the PO never makes the commitment negative; closing it releases the rest", async () => {
    await journal(B, "2026-10-25", "Bill 2 against PO 77", [L("BIZEXP", R(50_000), { dimensions: { commitment: req } }), L("CREDITORS", -R(50_000), { partyId: "V-ONE", dimensions: { doc: "B-2" } })], "purchase");
    let view = await ok(api(B, AUD, "GET", "/budgets?on=2026-10-31"));
    expect(row(view, "BIZEXP")).toMatchObject({ actual: P(70_000), committed: "0", available: P(30_000) });
    const r2 = (await ok(api(B, STAFF, "POST", "/budgets/requests", { accountId: "BIZEXP", amount: P(10_000), date: "2026-10-26", description: "PO 78" }))).requestId;
    await ok(api(B, CTRL, "POST", `/budgets/requests/${r2}/decide`, { approved: true }));
    view = await ok(api(B, AUD, "GET", "/budgets?on=2026-10-31"));
    expect(row(view, "BIZEXP").available).toBe(P(20_000));
    await ok(api(B, STAFF, "POST", `/budgets/requests/${r2}/close`, { reason: "Supplier cancelled" }));
    view = await ok(api(B, AUD, "GET", "/budgets?on=2026-10-31"));
    expect(row(view, "BIZEXP")).toMatchObject({ committed: "0", available: P(30_000) });
  });

  it("FIN-PLAN-02 on the invoiced basis a receipt accrual neither consumes the budget nor replaces the commitment", async () => {
    const B2 = "pl2i";
    await openBook(B2);
    await budget(B2, "FY27 budget (invoiced)", [{ accountId: "BIZEXP", amount: 100_000 }], { basis: "invoiced" });
    const r = (await ok(api(B2, STAFF, "POST", "/budgets/requests", { accountId: "BIZEXP", amount: P(60_000), date: "2026-10-05", description: "PO 90" }))).requestId;
    await ok(api(B2, CTRL, "POST", `/budgets/requests/${r}/decide`, { approved: true }));
    await journal(B2, "2026-10-10", "Goods received, not invoiced", [L("BIZEXP", R(20_000), { dimensions: { commitment: r } }), L("ACCRUALS", -R(20_000))]);
    let view = await ok(api(B2, AUD, "GET", "/budgets?on=2026-10-31"));
    expect(row(view, "BIZEXP")).toMatchObject({ actual: "0", committed: P(60_000), available: P(40_000) });
    await journal(B2, "2026-10-12", "Invoice", [L("BIZEXP", R(20_000), { dimensions: { commitment: r } }), L("CREDITORS", -R(20_000), { partyId: "V-ONE", dimensions: { doc: "I-9" } })], "purchase");
    view = await ok(api(B2, AUD, "GET", "/budgets?on=2026-10-31"));
    expect(row(view, "BIZEXP")).toMatchObject({ actual: P(20_000), committed: P(40_000), available: P(40_000) });
  });
});

// ====================================================================== FIN-PLAN-03
describe("FIN-PLAN-03 spending control, overrides and transfers", () => {
  const B = "pl3";
  let v: string;
  beforeAll(async () => { await openBook(B); v = await budget(B, "FY27 budget", [{ accountId: "BIZEXP", amount: 100_000 }, { accountId: "TRAVEL", amount: 50_000 }, { accountId: "PPE", amount: 50_000 }]); });

  it("FIN-PLAN-03 two ₹60,000 requests against ₹1,00,000 cannot both pass a hard limit", async () => {
    const ask = (who: string, d: string) => api(B, who, "POST", "/budgets/requests", { accountId: "BIZEXP", amount: P(60_000), date: "2026-10-10", description: d });
    const rs = await Promise.all([ask(STAFF, "Request A"), ask(STAFF2, "Request B")]);
    expect(rs.map((r) => r.statusCode).sort()).toEqual([201, 409]);
    expect(rs.find((r) => r.statusCode === 409)!.json().error).toBe("over_budget");
    const view = await ok(api(B, AUD, "GET", "/budgets?on=2026-10-31"));
    expect(row(view, "BIZEXP")).toMatchObject({ reserved: P(60_000), available: P(40_000) });
  });

  it("FIN-PLAN-03 an override needs the authority and a reason; it is recorded as such", async () => {
    let r = await api(B, STAFF, "POST", "/budgets/requests", { accountId: "BIZEXP", amount: P(60_000), date: "2026-10-11", description: "Urgent repair", override: { reason: "plant down" } });
    expect(r.statusCode).toBe(403);
    expect(r.json().error).toBe("no_authority");
    const o = await ok(api(B, CTRL, "POST", "/budgets/requests", { accountId: "BIZEXP", amount: P(60_000), date: "2026-10-11", description: "Urgent repair", override: { reason: "plant down, board informed" } }));
    expect(o).toMatchObject({ authority: "override", overBudget: true, availableBefore: P(40_000), overrideReason: "plant down, board informed" });
    r = await api(B, CTRL, "POST", `/budgets/requests/${o.requestId}/decide`, { approved: true });
    expect(r.statusCode).toBe(403);   // even an authority does not approve their own request
  });

  it("FIN-PLAN-03 emergency spending must be ratified by a date; overdue ratification escalates visibly", async () => {
    const e = await ok(api(B, STAFF, "POST", "/budgets/requests", { accountId: "TRAVEL", amount: P(80_000), date: "2026-10-20", description: "Emergency travel to site", emergency: { reason: "site accident", ratifyBy: "2026-10-25" } }));
    expect(e).toMatchObject({ authority: "emergency", overBudget: true });
    let view = await ok(api(B, AUD, "GET", "/budgets?on=2026-10-31"));
    expect(view.escalations.map((x: any) => x.requestId)).toEqual([e.requestId]);
    expect((await api(B, STAFF, "POST", `/budgets/requests/${e.requestId}/ratify`, { note: "self" })).statusCode).toBe(403);
    await ok(api(B, CTRL, "POST", `/budgets/requests/${e.requestId}/ratify`, { note: "Ratified by the CFO" }));
    view = await ok(api(B, AUD, "GET", "/budgets?on=2026-10-31"));
    expect(view.escalations).toEqual([]);
  });

  it("FIN-PLAN-03 a transfer moves budget with a reason, approved by someone else; the approved lines are unchanged", async () => {
    const t = await api(B, STAFF, "POST", "/budgets/transfers", { versionId: v, fromAccountId: "TRAVEL", toAccountId: "BIZEXP", amount: P(500_000), reason: "travel freeze" });
    expect(t.statusCode).toBe(409);
    expect(t.json().error).toBe("insufficient");
    const { transferId } = await ok(api(B, CTRL, "POST", "/budgets/transfers", { versionId: v, fromAccountId: "PPE", toAccountId: "BIZEXP", amount: P(10_000), reason: "repairs instead of replacement" }));
    expect((await api(B, CTRL, "POST", `/budgets/transfers/${transferId}/decide`, { approved: true })).statusCode).toBe(403);
    await ok(api(B, CTRL2, "POST", `/budgets/transfers/${transferId}/decide`, { approved: true, note: "ok" }));
    const view = await ok(api(B, AUD, "GET", "/budgets?on=2026-10-31"));
    expect(row(view, "PPE").budget).toBe(P(40_000));
    expect(row(view, "BIZEXP")).toMatchObject({ budget: P(110_000), baseline: P(100_000) });
    expect(view.versions.find((x: any) => x.versionId === v).lines.find((l: any) => l.accountId === "BIZEXP").amount).toBe(P(100_000));
  });

  it("FIN-PLAN-03 the budget never stops an existing liability being recorded", async () => {
    await journal(B, "2026-10-28", "Bill already incurred", [L("BIZEXP", R(200_000)), L("CREDITORS", -R(200_000), { partyId: "V-ONE", dimensions: { doc: "X-1" } })], "purchase");
    const view = await ok(api(B, AUD, "GET", "/budgets?on=2026-10-31"));
    expect(row(view, "BIZEXP")).toMatchObject({ actual: P(200_000), overspent: true });
  });
});

// ====================================================================== FIN-COST-01
describe("FIN-COST-01 cost allocation and segment profitability", () => {
  const B = "pc1";
  let run: any;
  beforeAll(async () => {
    await openBook(B);
    const seg = (s: string) => ({ dimensions: { segment: s } });
    await journal(B, "2026-10-05", "Head office costs", [L("BIZEXP", R(100_000), seg("HQ")), L("BANK", -R(100_000))]);
    await journal(B, "2026-10-06", "Sales A", [L("BANK", R(200_000)), L("FEES", -R(200_000), seg("A"))]);
    await journal(B, "2026-10-07", "Sales B", [L("BANK", R(100_000)), L("FEES", -R(100_000), seg("B"))]);
    await journal(B, "2026-10-08", "Direct cost A", [L("BIZEXP", R(50_000), seg("A")), L("BANK", -R(50_000))]);
    await journal(B, "2026-10-09", "Uncoded cost", [L("TRAVEL", R(5_000)), L("BANK", -R(5_000))]);
  });

  it("FIN-COST-01 a ₹1,00,000 pool at 60:40 produces ₹60,000 / ₹40,000", async () => {
    await ok(api(B, STAFF, "POST", "/allocations/rules", { name: "Head office by headcount", sequence: 1, dimension: "segment", source: "HQ", accounts: [], drivers: [{ segment: "A", quantity: "60" }, { segment: "B", quantity: "40" }], basis: "headcount at 30 September" }));
    run = await ok(api(B, STAFF, "POST", "/allocations/runs", { dimension: "segment", from: "2026-10-01", to: "2026-10-31" }));
    expect(run.status).toBe("ready");
    expect(run.results[0].allocations).toEqual([{ segment: "A", amount: P(60_000), quantity: "60" }, { segment: "B", amount: P(40_000), quantity: "40" }]);
    expect((await api(B, STAFF, "POST", `/allocations/runs/${run.runId}/decide`, { approved: true })).statusCode).toBe(403);
  });

  it("FIN-COST-01 segment totals equal the management P&L; contribution and fully allocated margin labelled; unassigned visible", async () => {
    let p = await ok(api(B, AUD, "GET", "/profitability?dimension=segment&from=2026-10-01&to=2026-10-31"));
    expect(p.run).toBeNull();
    await ok(api(B, CTRL, "POST", `/allocations/runs/${run.runId}/decide`, { approved: true, note: "agreed" }));
    p = await ok(api(B, AUD, "GET", "/profitability?dimension=segment&from=2026-10-01&to=2026-10-31"));
    const seg = (s: string) => p.rows.find((r: any) => r.segment === s);
    expect(seg("A")).toMatchObject({ income: P(200_000), directCost: P(50_000), contribution: P(150_000), allocatedIn: P(60_000), fullyAllocated: P(90_000) });
    expect(seg("B")).toMatchObject({ contribution: P(100_000), fullyAllocated: P(60_000) });
    expect(seg("HQ")).toMatchObject({ contribution: P(-100_000), allocatedOut: P(100_000), fullyAllocated: "0" });
    expect(p.unassigned).toMatchObject({ segment: "UNASSIGNED", directCost: P(5_000) });
    expect(p.profit).toBe(P(145_000));
    expect(p).toMatchObject({ contribution: P(145_000), fullyAllocated: P(145_000), ties: true });
  });

  it("FIN-COST-01 a zero driver holds the run; a run is approved only on the ledger it was prepared from", async () => {
    await ok(api(B, STAFF, "POST", "/allocations/rules", { name: "Shared IT", sequence: 1, dimension: "unit", source: "UNASSIGNED", accounts: ["TRAVEL"], drivers: [{ segment: "X", quantity: "0" }, { segment: "Y", quantity: "0" }], basis: "users" }));
    const held = await ok(api(B, STAFF, "POST", "/allocations/runs", { dimension: "unit", from: "2026-10-01", to: "2026-10-31" }));
    expect(held.status).toBe("held");
    expect(held.held[0]).toMatch(/zero/);
    expect((await api(B, CTRL, "POST", `/allocations/runs/${held.runId}/decide`, { approved: true })).statusCode).toBe(409);
    const r2 = await ok(api(B, STAFF, "POST", "/allocations/runs", { dimension: "segment", from: "2026-10-01", to: "2026-10-31" }));
    await journal(B, "2026-10-30", "Late head office cost", [L("BIZEXP", R(1_000), { dimensions: { segment: "HQ" } }), L("BANK", -R(1_000))]);
    const r = await api(B, CTRL, "POST", `/allocations/runs/${r2.runId}/decide`, { approved: true });
    expect(r.statusCode).toBe(409);
    expect(r.json().error).toBe("stale_run");
  });

  it("FIN-COST-01 rounding: the parts always add up to the pool", () => {
    const parts = split(10_001n, [{ id: "a", weight: "1" }, { id: "b", weight: "1" }, { id: "c", weight: "1" }])!;
    expect(parts.reduce((t, x) => t + x.amount, 0n)).toBe(10_001n);
    expect(parts.map((x) => x.amount)).toEqual([3_334n, 3_334n, 3_333n]);
    expect(split(100n, [{ id: "a", weight: "0" }])).toBeNull();
  });
});

// ====================================================================== FIN-RPT-03
describe("FIN-RPT-03 the management pack", () => {
  const B = "pr1";
  let pack: any;
  beforeAll(async () => {
    await openBook(B);
    await journal(B, "2025-10-10", "Prior year sales", [L("DEBTORS", R(80_000), { partyId: "C-ONE", dimensions: { doc: "S-0" } }), L("FEES", -R(80_000))], "sales");
    await journal(B, "2026-10-01", "Opening cash", [L("BANK", R(500_000)), L("OPENING", -R(500_000))], "opening");
    await journal(B, "2026-08-01", "Old invoice", [L("DEBTORS", R(120_000), { partyId: "C-ONE", dimensions: { doc: "S-1" } }), L("FEES", -R(120_000))], "sales");
    await journal(B, "2026-10-12", "October sales", [L("BANK", R(100_000)), L("FEES", -R(100_000))]);
    await journal(B, "2026-10-14", "October costs", [L("BIZEXP", R(70_000)), L("BANK", -R(70_000))]);
    await budget(B, "FY27 budget", [{ accountId: "FEES", amount: 150_000 }, { accountId: "BIZEXP", amount: 60_000 }, { accountId: "PPE", amount: 200_000 }]);
    const r = (await ok(api(B, STAFF, "POST", "/budgets/requests", { accountId: "PPE", amount: P(150_000), date: "2026-10-15", description: "PO for a machine" }))).requestId;
    await ok(api(B, CTRL, "POST", `/budgets/requests/${r}/decide`, { approved: true }));
    await budget(B, "Upside", [{ accountId: "FEES", amount: 200_000 }, { accountId: "BIZEXP", amount: 60_000 }], { kind: "scenario", assumptions: "new contract signed" });
    await ok(api(B, STAFF, "POST", "/covenants", { name: "Current ratio", lender: "HDFC Bank", metricId: "current_ratio", comparator: "gte", threshold: "1.25" }));
    await ok(api(B, STAFF, "POST", "/management-actions", { title: "Collect S-1 from Customer one", owner: "Credit controller", due: "2026-10-20", ref: "S-1" }));
    await cell.cash.setPolicy(T, B, TREAS, { minimumCash: P(100_000), horizonWeeks: 13 });
    await cell.settle();
    pack = await ok(api(B, AUD, "GET", "/management-pack?from=2026-10-01&to=2026-10-31"));
  });

  it("FIN-RPT-03 actual, budget and prior-period results by account, with variance", () => {
    const fees = pack.results.rows.find((r: any) => r.accountId === "FEES"), exp = pack.results.rows.find((r: any) => r.accountId === "BIZEXP");
    expect(fees).toMatchObject({ actual: P(100_000), budget: P(150_000), variance: P(-50_000), adverse: true, prior: P(80_000) });
    expect(exp).toMatchObject({ actual: P(70_000), budget: P(60_000), variance: P(10_000), adverse: true });
    expect(pack.results.figures.map((f: any) => [f.label, f.amount, f.nature])).toEqual([
      ["Profit for the period", P(30_000), "actual"], ["Budgeted profit", P(90_000), "budget"], ["Prior-period profit", P(80_000), "actual"]]);
  });

  it("FIN-RPT-03 cash headroom, overdue receivables, capex and commitments are each labelled", () => {
    const f = (list: any[], label: string) => list.find((x) => x.label === label);
    expect(f(pack.cash.figures, "Minimum cash (policy)")).toMatchObject({ amount: P(100_000), nature: "budget" });
    expect(f(pack.cash.figures, "Lowest forecast week closing").nature).toBe("forecast");
    expect(f(pack.overdue.figures, "Overdue receivables")).toMatchObject({ amount: P(200_000), nature: "actual", href: "/receivables" });
    expect(pack.overdue.receivables[0]).toMatchObject({ docNo: "S-1", open: P(120_000) });
    expect(f(pack.capex, "Open capital commitments")).toMatchObject({ amount: P(150_000), nature: "committed" });
    expect(f(pack.capex, "Capital budget for the period")).toMatchObject({ amount: P(200_000), nature: "budget" });
  });

  it("FIN-RPT-03 every figure is traceable; scenarios are hypothetical; covenants and overdue actions are shown", () => {
    const all = [...pack.results.figures, ...pack.cash.figures, ...pack.overdue.figures, ...pack.workingCapital.figures, ...pack.capex, ...pack.risks, ...pack.scenarios];
    for (const x of all) { expect(x.source.length).toBeGreaterThan(3); expect(["actual", "budget", "committed", "forecast", "hypothetical"]).toContain(x.nature); }
    expect(pack.results.rows.every((r: any) => r.href.startsWith("/ledger"))).toBe(true);
    expect(pack.scenarios).toEqual([expect.objectContaining({ label: "Scenario: Upside", amount: P(140_000), nature: "hypothetical" })]);
    expect(pack.risks.filter((r: any) => r.kind === "budget").map((r: any) => [r.amount, r.nature])).toEqual([[P(10_000), "committed"]]);
    expect(pack.debt.covenants[0]).toMatchObject({ name: "Current ratio", lender: "HDFC Bank" });
    expect(["met", "breached", "unavailable"]).toContain(pack.debt.covenants[0].status);
    expect(pack.actions[0]).toMatchObject({ owner: "Credit controller", due: "2026-10-20", overdue: true });
  });
});
