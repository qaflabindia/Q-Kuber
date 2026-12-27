/**
 * The parallel run compares voucher by voucher and stock by godown, not only account totals (FIN-MIG-02, S10): every source voucher in
 * the period is matched to the journal its import posted, and the source's closing stock is matched to the stock module per godown.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Cell } from "@kuber/core";
import type { Migration } from "@kuber/migration";
import { ROOT, enrol, startCell } from "./helpers.ts";

const T = "tcmp", CTRL = "controller:asha", SU = "superuser:ravi", CUTOFF = "2026-03-31", TO = "2026-04-30";
const clock = { value: "2026-05-02" };
const fx = (n: string) => readFileSync(join(ROOT, "tests", "fixtures", "migration", n), "utf8");
let cell: Cell, stop: () => Promise<void>, m: Migration;

const alloc = (godown: string, batch: string, qty: string, value: string) =>
  `<BATCHALLOCATIONS.LIST><GODOWNNAME>${godown}</GODOWNNAME><BATCHNAME>${batch}</BATCHNAME><OPENINGBALANCE> ${qty}</OPENINGBALANCE><OPENINGVALUE>${value}</OPENINGVALUE></BATCHALLOCATIONS.LIST>`;
const masters = () => fx("tally-masters.xml").replace(`<OPENINGBALANCE> 400 Nos</OPENINGBALANCE><OPENINGVALUE>-100000.00</OPENINGVALUE></STOCKITEM>`,
  `<OPENINGBALANCE> 400 Nos</OPENINGBALANCE><OPENINGVALUE>-100000.00</OPENINGVALUE>` + alloc("Main Location", "Primary Batch", "100 Nos", "-25000.00") + alloc("Chennai Godown", "B17", "300 Nos", "-75000.00") + `</STOCKITEM>`);
const closing = (name: string, qty: string, value: string, places: [string, string][] = []) =>
  `<TALLYMESSAGE><STOCKITEM NAME="${name}"><BASEUNITS>Nos</BASEUNITS><CLOSINGBALANCE> ${qty} Nos</CLOSINGBALANCE><CLOSINGVALUE>${value}</CLOSINGVALUE>` +
  places.map(([g, q]) => `<BATCHALLOCATIONS.LIST><GODOWNNAME>${g}</GODOWNNAME><BATCHNAME>x</BATCHNAME><CLOSINGBALANCE> ${q} Nos</CLOSINGBALANCE></BATCHALLOCATIONS.LIST>`).join("") + `</STOCKITEM></TALLYMESSAGE>`;
const stockFile = (...items: string[]) => `<?xml version="1.0"?><ENVELOPE><BODY><IMPORTDATA><REQUESTDATA>${items.join("")}</REQUESTDATA></IMPORTDATA></BODY></ENVELOPE>`;
const docs = (c: { differences: { section: string; key: string; suggestion: string; name: string }[] }) => c.differences.filter((d) => d.section === "documents");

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
  await m.importFile(T, CTRL, "p", { name: "tb-apr.xml", content: fx("tally-tb-2026-04-30.xml"), asOf: TO, purpose: "comparison" });
}, 90_000);
afterAll(async () => { await stop?.(); });

describe("FIN-MIG-02 voucher-by-voucher comparison", () => {
  it("before the delta import every source voucher in the period is listed as not in Kuber; after it, every one matches", async () => {
    const before = await m.compare(T, CTRL, "p", { from: "2026-04-01", to: TO });
    expect(before.documents).toMatchObject({ vouchers: 4, matched: 0, byStatus: { not_posted: 4 } });
    expect(docs(before).every((d) => /not in Kuber/.test(d.suggestion))).toBe(true);
    await m.delta(T, CTRL, "p", { asOf: TO });
    const after = await m.compare(T, CTRL, "p", { from: "2026-04-01", to: TO });
    expect(after.documents).toMatchObject({ vouchers: 4, matched: 4, byStatus: {} });
    expect(docs(after)).toEqual([]);
  });

  it("a voucher edited in the source, a voucher added later and a voucher cancelled later each show as their own difference", async () => {
    const edited = fx("tally-daybook.xml").replace("<AMOUNT>-20000.00</AMOUNT>", "<AMOUNT>-21000.00</AMOUNT>").replace("<AMOUNT>20000.00</AMOUNT>", "<AMOUNT>21000.00</AMOUNT>")
      .replace("</VOUCHER>\n  </TALLYMESSAGE>\n </REQUESTDATA>", "</VOUCHER>\n  </TALLYMESSAGE>\n <TALLYMESSAGE><VOUCHER VCHTYPE=\"Sales\"><GUID>7ab2-new</GUID><DATE>20260428</DATE><VOUCHERTYPENAME>Sales</VOUCHERTYPENAME><VOUCHERNUMBER>S-009</VOUCHERNUMBER>" +
      "<ALLLEDGERENTRIES.LIST><LEDGERNAME>Cash</LEDGERNAME><AMOUNT>-1180.00</AMOUNT></ALLLEDGERENTRIES.LIST><ALLLEDGERENTRIES.LIST><LEDGERNAME>Sales</LEDGERNAME><AMOUNT>1180.00</AMOUNT></ALLLEDGERENTRIES.LIST></VOUCHER></TALLYMESSAGE>\n </REQUESTDATA>")
      .replace(`<GUID>7ab2-s003</GUID>`, `<GUID>7ab2-s003</GUID><ISCANCELLED>Yes</ISCANCELLED>`);
    await m.importFile(T, CTRL, "p", { name: "daybook-later.xml", content: edited, purpose: "delta" });
    const c = await m.compare(T, CTRL, "p", { from: "2026-04-01", to: TO });
    const by = Object.fromEntries(docs(c).map((d) => [d.suggestion.split(":")[0], d.name]));
    expect(c.documents!.byStatus).toMatchObject({ changed_in_source: 1, not_posted: 1, cancelled_in_source: 1 });
    expect(by["edited in the source after it was imported"]).toBe("Payment P-002");
    expect(docs(c).find((d) => d.name === "Sales S-009")).toMatchObject({ source: "118000", kuber: "0" });
    expect(c.differences.filter((d) => d.section === "documents").every((d) => d.key.startsWith("doc:"))).toBe(true);
  });
});

describe("FIN-MIG-02 stock by godown", () => {
  it("no stock file as at the period end: no stock section", async () => {
    expect((await m.compare(T, CTRL, "p", { from: "2026-04-01", to: TO })).stock).toBeUndefined();
  });

  it("closing quantities per godown against the stock module: matches pass, a wrong godown, a missing item and an extra item are listed", async () => {
    await m.importFile(T, CTRL, "p", { name: "stock-apr.xml", asOf: TO, purpose: "comparison", content: stockFile(
      closing("Brass Valve 25mm", "390", "-97500.00", [["Main Location", "80"], ["Chennai Godown", "300"]]),     // Main is 90 in Kuber (ten sold, loaded from the delta): the source says 80
      closing("Gasket Kit", "120", "-24000.00"),
      closing("Hex Bolt", "50", "-500.00")) });                                                                  // not in Kuber
    const c = await m.compare(T, CTRL, "p", { from: "2026-04-01", to: TO });
    expect(c.stock).toMatchObject({ items: 3, places: 3, matched: 2 });
    const st = c.differences.filter((d) => d.section === "stock");
    expect(st.map((d) => d.name).sort()).toEqual(["Brass Valve 25mm at Main Location", "Hex Bolt"]);
    expect(st.find((d) => d.name.includes("Main Location"))).toMatchObject({ source: "80", kuber: "90", difference: "10", measure: "quantity" });
    expect(st.find((d) => d.name === "Hex Bolt")).toMatchObject({ source: "50", kuber: "0" });
    const x = await m.explain(T, CTRL, "p", c.comparisonId, { key: st[0]!.key, category: "timing", note: "ten valves counted out at the godown, not yet entered in Kuber" });
    expect(x.differences.find((d) => d.key === st[0]!.key)!.status).toBe("explained");
  });
});
