/**
 * Receipts, payments and notes dated after the cut-off that name an opening bill reduce or close it in the migrated subledger
 * (FIN-MIG-02, S11): the bill keeps its amount at the cut-off, each change is its own row, an over-settled or unknown bill is
 * named, and a rollback voids the changes with the load.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Cell } from "@kuber/core";
import type { Migration } from "@kuber/migration";
import { ROOT, enrol, startCell } from "./helpers.ts";

const T = "tsettle", CTRL = "controller:asha", SU = "superuser:ravi", CUTOFF = "2026-03-31", TO = "2026-04-30";
const clock = { value: "2026-05-02" };
const fx = (n: string) => readFileSync(join(ROOT, "tests", "fixtures", "migration", n), "utf8");
let cell: Cell, stop: () => Promise<void>, m: Migration;

const receipt = (guid: string, no: string, date: string, amount: string, bill: string, type = "Agst Ref") =>
  `<TALLYMESSAGE><VOUCHER VCHTYPE="Receipt"><GUID>${guid}</GUID><DATE>${date}</DATE><VOUCHERTYPENAME>Receipt</VOUCHERTYPENAME><VOUCHERNUMBER>${no}</VOUCHERNUMBER>` +
  `<ALLLEDGERENTRIES.LIST><LEDGERNAME>Sharma Traders</LEDGERNAME><AMOUNT>${amount}</AMOUNT><BILLALLOCATIONS.LIST><NAME>${bill}</NAME><BILLTYPE>${type}</BILLTYPE><AMOUNT>${amount}</AMOUNT></BILLALLOCATIONS.LIST></ALLLEDGERENTRIES.LIST>` +
  `<ALLLEDGERENTRIES.LIST><LEDGERNAME>Cash</LEDGERNAME><AMOUNT>-${amount}</AMOUNT></ALLLEDGERENTRIES.LIST></VOUCHER></TALLYMESSAGE>`;
const file = (...v: string[]) => `<?xml version="1.0"?><ENVELOPE><BODY><IMPORTDATA><REQUESTDATA>${v.join("")}</REQUESTDATA></IMPORTDATA></BODY></ENVELOPE>`;
const DELTA = file(
  receipt("d-r9", "R-9", "20260415", "30000.00", "INV-101"),     // part of INV-101 (70,800)
  receipt("d-r10", "R-10", "20260416", "50000.00", "INV-101"),   // more than is left: 40,800 remains
  receipt("d-r11", "R-11", "20260417", "1000.00", "INV-999"),    // a bill nobody has
  receipt("d-r12", "R-12", "20260418", "11800.00", "S-001"));    // a bill the source opened itself (S-001 of the fixture), not in the subledger
const bills = async (loadId: string) => Object.fromEntries((await m.openItems(T, "p", loadId)).map((i) => [i.docNo, i]));

beforeAll(async () => {
  ({ cell, stop } = await startCell(clock));
  m = cell.migration;
  await enrol(cell, T, [CTRL, SU]);
  await cell.gl.openBook(T, "main", "kaveri", "company", SU, { legalEntityId: "kaveri" });
  await m.createProject(T, CTRL, { bookId: "main", sourceSystem: "tally", cutoff: CUTOFF, projectId: "p" });
  await m.importFile(T, CTRL, "p", { name: "masters.xml", content: fx("tally-masters.xml") });
  await m.importFile(T, CTRL, "p", { name: "daybook.xml", content: fx("tally-daybook.xml") });
  await m.importFile(T, CTRL, "p", { name: "tb-cutoff.xml", content: fx("tally-tb-2026-03-31.xml"), asOf: CUTOFF });
  await m.approveMapping(T, CTRL, "p", { acceptSuggested: true });
  await m.approveMapping(T, CTRL, "p", { rows: [{ sourceKey: "Capital Account", accountId: "CAPITAL" }] });
  await m.load(T, CTRL, "p");
  await m.importFile(T, CTRL, "p", { name: "delta.xml", content: DELTA, purpose: "delta" });
}, 90_000);
afterAll(async () => { await stop?.(); });

describe("FIN-MIG-02 delta vouchers settle migrated open items", () => {
  it("before the delta import every opening bill is open at its cut-off amount", async () => {
    const id = (await m.loads(T, "p"))[0]!.loadId;
    const b = await bills(id);
    expect(b["INV-101"]).toMatchObject({ amount: "7080000", remaining: "7080000", settledOn: null });
    expect(b["PB-55"]).toMatchObject({ amount: "-5900000", remaining: "-5900000" });
  });

  it("a payment closes a payable, a receipt reduces a receivable, an over-settled bill is closed with the excess named, unknown bills are named", async () => {
    const id = (await m.loads(T, "p"))[0]!.loadId;
    const r = await m.delta(T, CTRL, "p", { asOf: TO });
    expect(r.held).toEqual([]);
    const b = await bills(id);
    expect(b["PB-55"]).toMatchObject({ amount: "-5900000", remaining: "0", settledOn: "2026-04-10" });
    expect(b["INV-101"]).toMatchObject({ amount: "7080000", remaining: "0", settledOn: "2026-04-16" });     // 70,800 less 30,000 less the rest of 50,000
    expect(r.billsSettled).toBe(3);                                                                           // P-001, R-9 and R-10
    expect(r.billNotes.map((n) => n.reason).sort()).toEqual(["bill INV-999 is not among the opening bills of Sharma Traders", expect.stringMatching(/^bill INV-101 is over-settled by 920000 paise/)].sort());
  });

  it("a second delta import settles nothing twice", async () => {
    const id = (await m.loads(T, "p"))[0]!.loadId;
    const before = await bills(id);
    const r = await m.delta(T, CTRL, "p", { asOf: TO });
    expect(r.created).toBe(0);
    expect(r.billsSettled).toBe(0);
    expect(await bills(id)).toEqual(before);
  });

  it("the load still reconciles at the cut-off: settlements do not change what was loaded", async () => {
    const id = (await m.loads(T, "p"))[0]!.loadId;
    expect((await m.reconciliation(T, "p", id)).reconciled).toBe(true);
  });

  it("a rollback voids the settlements with the load", async () => {
    const id = (await m.loads(T, "p"))[0]!.loadId;
    await m.rollback(T, CTRL, "p", { loadId: id, reason: "mapping to be revised" });
    const b = await bills(id);
    expect(Object.values(b).every((i) => i.status === "voided" && i.remaining === i.amount)).toBe(true);
  });
});
