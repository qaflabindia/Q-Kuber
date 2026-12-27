/**
 * Opening stock from Tally goes into the stock module with the opening journal (FIN-MIG-01, S9): items, godowns and batches,
 * each receipt valued by a journal line tagged with its item and move, so the stock register ties to the ledger item by item;
 * a rollback takes the stock back out with the journal; a repeat load does not double anything.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Cell } from "@kuber/core";
import type { Migration } from "@kuber/migration";
import { ROOT, enrol, startCell } from "./helpers.ts";

const T = "tstock", CTRL = "controller:asha", SU = "superuser:ravi", CUTOFF = "2026-03-31";
const clock = { value: "2026-05-02" };
const fx = (n: string) => readFileSync(join(ROOT, "tests", "fixtures", "migration", n), "utf8");
let cell: Cell, stop: () => Promise<void>, m: Migration;

const alloc = (godown: string, batch: string, qty: string, value: string) =>
  `<BATCHALLOCATIONS.LIST><GODOWNNAME>${godown}</GODOWNNAME><BATCHNAME>${batch}</BATCHNAME><OPENINGBALANCE> ${qty}</OPENINGBALANCE><OPENINGVALUE>${value}</OPENINGVALUE></BATCHALLOCATIONS.LIST>`;
/** The fixture masters with Brass Valve spread over two godowns and two batches. */
const masters = (broken = false) => fx("tally-masters.xml").replace(
  `<OPENINGBALANCE> 400 Nos</OPENINGBALANCE><OPENINGVALUE>-100000.00</OPENINGVALUE></STOCKITEM>`,
  `<COSTINGMETHOD>FIFO</COSTINGMETHOD><OPENINGBALANCE> 400 Nos</OPENINGBALANCE><OPENINGVALUE>-100000.00</OPENINGVALUE>` +
  alloc("Main Location", "Primary Batch", "100 Nos", "-25000.00") + alloc("Chennai Godown", "B 17/A", broken ? "290 Nos" : "300 Nos", "-75000.00") + `</STOCKITEM>`);

async function project(book: string, id: string, xml: string) {
  await cell.gl.openBook(T, book, "kaveri-" + book, "company", SU, { legalEntityId: "kaveri-" + book });
  await m.createProject(T, CTRL, { bookId: book, sourceSystem: "tally", cutoff: CUTOFF, projectId: id });
  await m.importFile(T, CTRL, id, { name: "tally-masters.xml", content: xml });
  await m.importFile(T, CTRL, id, { name: "tally-daybook.xml", content: fx("tally-daybook.xml") });
  await m.importFile(T, CTRL, id, { name: "tally-tb-2026-03-31.xml", content: fx("tally-tb-2026-03-31.xml"), asOf: CUTOFF });
  await m.approveMapping(T, CTRL, id, { acceptSuggested: true });
  await m.approveMapping(T, CTRL, id, { rows: [{ sourceKey: "Capital Account", accountId: "CAPITAL" }] });
}

beforeAll(async () => {
  ({ cell, stop } = await startCell(clock));
  m = cell.migration;
  await enrol(cell, T, [CTRL, SU]);
}, 60_000);
afterAll(async () => { await stop?.(); });

describe("FIN-MIG-01 opening stock is loaded into the stock module with the opening journal", () => {
  it("godowns that do not add up to the item block the load; nothing reaches the stock module", async () => {
    await project("bad", "pbad", masters(true));
    const err = await m.load(T, CTRL, "pbad").catch((e) => e);
    expect(err).toMatchObject({ code: "load_blocked" });
    expect((err.detail as { code: string }[]).map((p) => p.code)).toContain("stock_allocations_differ");
    expect((await cell.stock.state(T, "bad")).items.size).toBe(0);
  });

  it("items, godowns and batches arrive; each receipt is valued by a tagged journal line; the register ties to the ledger", async () => {
    await project("main", "pmain", masters());
    const l = await m.load(T, CTRL, "pmain");
    expect(l.reconciliation.reconciled).toBe(true);
    const st = await cell.stock.state(T, "main");
    expect([...st.items.values()].map((i) => [i.name, i.method, i.baseUnit, i.batchTracked]).sort()).toEqual([["Brass Valve 25mm", "fifo", "Nos", true], ["Gasket Kit", "wavg", "Nos", false]]);
    expect([...st.locations.values()].map((x) => x.name).sort()).toEqual(["Chennai Godown", "Main Location"]);
    expect(st.moves).toHaveLength(3);
    expect(st.moves.every((x) => x.kind === "receipt" && x.date === CUTOFF && x.journalId)).toBe(true);
    const view = await cell.stock.view(T, "main", SU, CUTOFF);
    const valve = view.items.find((i) => i.name === "Brass Valve 25mm")!;
    expect(valve).toMatchObject({ qty: "400", value: "10000000", ledger: "10000000", differs: false });
    expect(Object.values(valve.byLocation).sort()).toEqual(["100", "300"]);
    expect(Object.values(valve.byBatch)).toEqual(["300"]);
    expect(view.items.find((i) => i.name === "Gasket Kit")).toMatchObject({ qty: "120", value: "2400000", differs: false });
    expect(view.totals).toMatchObject({ value: "12400000", ledger: "12400000", untagged: "0" });
    expect(view.ties).toBe(true);
    expect(view.needsRevaluation).toEqual([]);
    // The Stock-in-Hand line was split, not duplicated: the book still balances to the source.
    const journals = [...(await cell.gl.state(T, "main")).journals.values()];
    expect(journals.map((j) => j.voucherType)).toEqual(["opening"]);
    expect(journals[0]!.lines.filter((x) => x.dimensions?.item).length).toBe(3);
  });

  it("a rollback reverses the journal and takes the stock back out; a fresh load after it ties again", async () => {
    const loads = await m.loads(T, "pmain");
    const rb = await m.rollback(T, CTRL, "pmain", { loadId: loads[0]!.loadId, reason: "mapping to be revised" });
    expect(rb.method).toBe("reversing_entries");
    const view = await cell.stock.view(T, "main", SU, CUTOFF);
    expect(view.totals).toMatchObject({ value: "0", ledger: "0", untagged: "0" });
    expect(view.items.every((i) => i.qty === "0")).toBe(true);
    expect(view.ties).toBe(true);
    expect(view.needsRevaluation).toEqual([]);
    const again = await m.load(T, CTRL, "pmain");
    expect(again.loadId).not.toBe(loads[0]!.loadId);
    const v2 = await cell.stock.view(T, "main", SU, CUTOFF);
    expect(v2.totals).toMatchObject({ value: "12400000", ledger: "12400000" });
    expect(v2.ties).toBe(true);
    expect((await cell.stock.state(T, "main")).items.size).toBe(2);       // items were kept, not duplicated
  });
});
