/**
 * Item lines of delta vouchers move stock (FIN-MIG-02, S11a): a sale takes goods out at the cost the item's formula gives, a purchase
 * brings them in at the voucher's value, each with a journal tagged by item and movement so the register still ties to the ledger;
 * the parallel run compares the accounts as the source keeps them and the stock on its own; a rollback takes it all back out.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Cell } from "@kuber/core";
import type { Migration } from "@kuber/migration";
import { ROOT, enrol, startCell } from "./helpers.ts";

const T = "tsdelta", CTRL = "controller:asha", SU = "superuser:ravi", CUTOFF = "2026-03-31", TO = "2026-04-30";
const clock = { value: "2026-05-02" };
const fx = (n: string) => readFileSync(join(ROOT, "tests", "fixtures", "migration", n), "utf8");
let cell: Cell, stop: () => Promise<void>, m: Migration;

const alloc = (godown: string, batch: string, qty: string, value: string) =>
  `<BATCHALLOCATIONS.LIST><GODOWNNAME>${godown}</GODOWNNAME><BATCHNAME>${batch}</BATCHNAME><OPENINGBALANCE> ${qty}</OPENINGBALANCE><OPENINGVALUE>${value}</OPENINGVALUE></BATCHALLOCATIONS.LIST>`;
const masters = () => fx("tally-masters.xml").replace(
  `<OPENINGBALANCE> 400 Nos</OPENINGBALANCE><OPENINGVALUE>-100000.00</OPENINGVALUE></STOCKITEM>`,
  `<COSTINGMETHOD>FIFO</COSTINGMETHOD><OPENINGBALANCE> 400 Nos</OPENINGBALANCE><OPENINGVALUE>-100000.00</OPENINGVALUE>` +
  alloc("Main Location", "Primary Batch", "100 Nos", "-25000.00") + alloc("Chennai Godown", "B 17/A", "300 Nos", "-75000.00") + `</STOCKITEM>`)
  .replace(`<LEDGER NAME="Rent">`, `<LEDGER NAME="Purchases"><GUID>9f1c-0010</GUID><PARENT>Purchase Accounts</PARENT></LEDGER></TALLYMESSAGE><TALLYMESSAGE><LEDGER NAME="Rent">`);
/** A voucher with stock lines: `item` is the line, `ledger` the ledger it is booked to, `amount` Tally's sign (negative = debit). */
const stockVoucher = (o: { guid: string; type: string; no: string; date: string; item: string; qty: string; godown?: string; batch?: string; itemAmount: string; ledger?: string; ledgerAmount?: string;
  deemed: "Yes" | "No"; others?: string }) =>
  `<TALLYMESSAGE><VOUCHER VCHTYPE="${o.type}"><GUID>${o.guid}</GUID><DATE>${o.date}</DATE><VOUCHERTYPENAME>${o.type}</VOUCHERTYPENAME><VOUCHERNUMBER>${o.no}</VOUCHERNUMBER>${o.others ?? ""}` +
  `<ALLINVENTORYENTRIES.LIST><STOCKITEMNAME>${o.item}</STOCKITEMNAME><ISDEEMEDPOSITIVE>${o.deemed}</ISDEEMEDPOSITIVE><ACTUALQTY> ${o.qty} Nos</ACTUALQTY><AMOUNT>${o.itemAmount}</AMOUNT>` +
  (o.godown ? `<BATCHALLOCATIONS.LIST><GODOWNNAME>${o.godown}</GODOWNNAME><BATCHNAME>${o.batch ?? "Primary Batch"}</BATCHNAME><ACTUALQTY> ${o.qty} Nos</ACTUALQTY><AMOUNT>${o.itemAmount}</AMOUNT></BATCHALLOCATIONS.LIST>` : "") +
  (o.ledger ? `<ACCOUNTINGALLOCATIONS.LIST><LEDGERNAME>${o.ledger}</LEDGERNAME><AMOUNT>${o.ledgerAmount ?? o.itemAmount}</AMOUNT></ACCOUNTINGALLOCATIONS.LIST>` : "") +
  `</ALLINVENTORYENTRIES.LIST></VOUCHER></TALLYMESSAGE>`;
const entry = (ledger: string, amount: string) => `<ALLLEDGERENTRIES.LIST><LEDGERNAME>${ledger}</LEDGERNAME><AMOUNT>${amount}</AMOUNT></ALLLEDGERENTRIES.LIST>`;
const file = (...v: string[]) => `<?xml version="1.0"?><ENVELOPE><BODY><IMPORTDATA><REQUESTDATA>${v.join("")}</REQUESTDATA></IMPORTDATA></BODY></ENVELOPE>`;
const closing = (name: string, qty: string, value: string, places: [string, string][] = []) =>
  `<TALLYMESSAGE><STOCKITEM NAME="${name}"><BASEUNITS>Nos</BASEUNITS><CLOSINGBALANCE> ${qty} Nos</CLOSINGBALANCE><CLOSINGVALUE>${value}</CLOSINGVALUE>` +
  places.map(([g, q]) => `<BATCHALLOCATIONS.LIST><GODOWNNAME>${g}</GODOWNNAME><BATCHNAME>x</BATCHNAME><CLOSINGBALANCE> ${q} Nos</CLOSINGBALANCE></BATCHALLOCATIONS.LIST>`).join("") + `</STOCKITEM></TALLYMESSAGE>`;

const DELTA = file(
  // Ten valves sold from the Chennai godown's batch B 17/A at 300 each (the fixture's own S-001 sells ten more from the main location).
  stockVoucher({ guid: "d-s101", type: "Sales", no: "S-101", date: "20260410", item: "Brass Valve 25mm", qty: "10", godown: "Chennai Godown", batch: "B 17/A", itemAmount: "3000.00", ledger: "Sales", deemed: "No",
    others: entry("Cash", "-3000.00") }),
  // Fifty gasket kits bought at 210 each into the main location.
  stockVoucher({ guid: "d-p201", type: "Purchase", no: "P-201", date: "20260412", item: "Gasket Kit", qty: "50", godown: "Main Location", itemAmount: "-10500.00", ledger: "Purchases", deemed: "Yes",
    others: entry("Mehta Supplies &amp; Co", "10500.00") }),
  // Twenty gasket kits sold: weighted average of 120 at 200 and 50 at 210.
  stockVoucher({ guid: "d-s102", type: "Sales", no: "S-102", date: "20260420", item: "Gasket Kit", qty: "20", itemAmount: "4000.00", ledger: "Sales", deemed: "No", others: entry("Cash", "-4000.00") }),
  // A delivery note moves goods and posts nothing to the accounts.
  `<TALLYMESSAGE><VOUCHER VCHTYPE="Delivery Note"><GUID>d-dn1</GUID><DATE>20260421</DATE><VOUCHERTYPENAME>Delivery Note</VOUCHERTYPENAME><VOUCHERNUMBER>DN-1</VOUCHERNUMBER>` +
  `<ALLINVENTORYENTRIES.LIST><STOCKITEMNAME>Gasket Kit</STOCKITEMNAME><ISDEEMEDPOSITIVE>No</ISDEEMEDPOSITIVE><ACTUALQTY> 5 Nos</ACTUALQTY></ALLINVENTORYENTRIES.LIST></VOUCHER></TALLYMESSAGE>`);

beforeAll(async () => {
  ({ cell, stop } = await startCell(clock));
  m = cell.migration;
  await enrol(cell, T, [CTRL, SU]);
  await cell.gl.openBook(T, "main", "kaveri", "company", SU, { legalEntityId: "kaveri" });
  await m.createProject(T, CTRL, { bookId: "main", sourceSystem: "tally", cutoff: CUTOFF, projectId: "p" });
  await m.importFile(T, CTRL, "p", { name: "masters.xml", content: masters() });
  await m.importFile(T, CTRL, "p", { name: "daybook.xml", content: fx("tally-daybook.xml") });
  await m.importFile(T, CTRL, "p", { name: "tb-cutoff.xml", content: fx("tally-tb-2026-03-31.xml"), asOf: CUTOFF });
  await m.approveMapping(T, CTRL, "p", { acceptSuggested: true });
  await m.approveMapping(T, CTRL, "p", { rows: [{ sourceKey: "Capital Account", accountId: "CAPITAL" }] });
  await m.load(T, CTRL, "p");
  await m.importFile(T, CTRL, "p", { name: "delta.xml", content: DELTA, purpose: "delta" });
}, 90_000);
afterAll(async () => { await stop?.(); });

describe("FIN-MIG-02 delta vouchers move stock", () => {
  it("sales take goods out at cost, a purchase brings them in at its value, and the register still ties to the ledger", async () => {
    const r = await m.delta(T, CTRL, "p", { asOf: TO });
    expect(r.held).toEqual([]);
    expect(r.stockMoves).toBe(4);                                    // the fixture's S-001 plus S-101, P-201 and S-102
    expect(r.stockNotes.map((n) => n.reason)).toEqual([expect.stringMatching(/Delivery Note are not loaded \(it posts nothing/)]);
    const st = await cell.stock.state(T, "main");
    const moves = st.moves.filter((x) => x.date > CUTOFF).sort((a, b) => a.date.localeCompare(b.date));
    expect(moves.map((x) => [x.kind, x.date, x.qty])).toEqual([["issue", "2026-04-05", "10000"], ["issue", "2026-04-10", "10000"], ["receipt", "2026-04-12", "50000"], ["issue", "2026-04-20", "20000"]]);
    expect(moves.every((x) => x.journalId && x.reference?.startsWith("migration:"))).toBe(true);
    const view = await cell.stock.view(T, "main", SU, TO);
    const valve = view.items.find((i) => i.name === "Brass Valve 25mm")!, kit = view.items.find((i) => i.name === "Gasket Kit")!;
    expect(valve).toMatchObject({ qty: "380", value: "9500000", differs: false });             // 400 - 20 at 250 each
    expect(Object.entries(valve.byLocation).map(([k, q]) => `${st.locations.get(k)!.name}:${q}`).sort()).toEqual(["Chennai Godown:290", "Main Location:90"]);
    expect(kit).toMatchObject({ qty: "150", value: "3044118", differs: false });                // 120 at 200 + 50 at 210, 20 out at the average (405882)
    expect(view.ties).toBe(true);
    expect(view.needsRevaluation).toEqual([]);
    expect(view.totals.untagged).toBe("0");
    // The purchase ledger carries nothing once the value is in stock; cost of goods carries what went out.
    const gl = await cell.gl.state(T, "main");
    const sum = (name: string) => [...gl.journals.values()].flatMap((j) => j.lines).filter((l) => gl.accounts.get(l.accountId)?.name === name).reduce((a, l) => a + BigInt(l.amount), 0n);
    expect(sum("Cost of goods sold")).toBe(250000n + 250000n + 405882n);
  });

  it("running the delta import again changes nothing", async () => {
    const before = (await cell.stock.state(T, "main")).moves.length;
    const r = await m.delta(T, CTRL, "p", { asOf: TO });
    expect(r.created).toBe(0);
    expect(r.stockMoves).toBe(0);
    expect((await cell.stock.state(T, "main")).moves.length).toBe(before);
  });

  it("a quantity changed in the source is reported as a change, never re-posted", async () => {
    await m.importFile(T, CTRL, "p", { name: "delta2.xml", purpose: "delta", content: file(
      stockVoucher({ guid: "d-s101", type: "Sales", no: "S-101", date: "20260410", item: "Brass Valve 25mm", qty: "12", godown: "Chennai Godown", batch: "B 17/A", itemAmount: "3000.00", ledger: "Sales", deemed: "No",
        others: entry("Cash", "-3000.00") })) });
    const r = await m.delta(T, CTRL, "p", { asOf: TO });
    expect(r.changed.map((c) => c.number)).toEqual(["S-101"]);
    expect(r.stockMoves).toBe(0);
  });

  it("the parallel run compares the accounts as the source keeps them, and the stock on its own", async () => {
    await m.importFile(T, CTRL, "p", { name: "tb-apr.xml", content: fx("tally-tb-2026-04-30.xml"), asOf: TO, purpose: "comparison" });
    await m.importFile(T, CTRL, "p", { name: "stock-apr.xml", asOf: TO, purpose: "comparison", content: file(
      closing("Brass Valve 25mm", "380", "-95000.00", [["Main Location", "90"], ["Chennai Godown", "290"]]), closing("Gasket Kit", "150", "-30441.18")) });
    const c = await m.compare(T, CTRL, "p", { from: "2026-04-01", to: TO });
    expect(c.stockJournals).toBe(4);                                 // S-001 of the fixture, S-101, P-201 and S-102
    expect(c.stock).toMatchObject({ items: 2, matched: 3 });
    expect(c.differences.filter((d) => d.section === "stock")).toEqual([]);
    expect(c.differences.some((d) => /Cost of goods/.test(d.name))).toBe(false);
  });

  it("a rollback reverses the stock journals and takes the moves back out", async () => {
    const loads = await m.loads(T, "p");
    const rb = await m.rollback(T, CTRL, "p", { loadId: loads[0]!.loadId, reason: "mapping to be revised" });
    expect(rb.method).toBe("reversing_entries");
    const view = await cell.stock.view(T, "main", SU, TO);
    expect(view.items.every((i) => i.qty === "0")).toBe(true);
    expect(view.totals).toMatchObject({ value: "0", ledger: "0", untagged: "0" });
    expect(view.ties).toBe(true);
    expect(view.needsRevaluation).toEqual([]);
  });
});
