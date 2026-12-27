/**
 * Tally stock items (FIN-MIG-01, S9): units, cost formula, and opening quantity and value by godown and batch are read,
 * and the plan refuses a load whose godowns and batches do not add up to the item. Pure: parser and plan only.
 */
import { describe, expect, it } from "vitest";
import { buildPlan, parseTally, tallyQuantity } from "@kuber/migration";

const opts = { fileHash: "s".repeat(64), purpose: "source" as const, asOf: null };
const wrap = (body: string) => `<?xml version="1.0"?><ENVELOPE><BODY><IMPORTDATA><REQUESTDATA>${body}</REQUESTDATA></IMPORTDATA></BODY></ENVELOPE>`;
const msg = (x: string) => `<TALLYMESSAGE>${x}</TALLYMESSAGE>`;
const alloc = (godown: string, batch: string, qty: string, value: string) =>
  `<BATCHALLOCATIONS.LIST><GODOWNNAME>${godown}</GODOWNNAME><BATCHNAME>${batch}</BATCHNAME><OPENINGBALANCE> ${qty}</OPENINGBALANCE><OPENINGVALUE>${value}</OPENINGVALUE></BATCHALLOCATIONS.LIST>`;
const STOCKLEDGER = msg(`<LEDGER NAME="Stock"><GUID>g-stock</GUID><PARENT>Stock-in-Hand</PARENT><OPENINGBALANCE>-124000.00</OPENINGBALANCE></LEDGER>`);
const item = (name: string, extra: string, qty = "400 Nos", value = "-100000.00") =>
  msg(`<STOCKITEM NAME="${name}"><PARENT>Valves</PARENT><BASEUNITS>Nos</BASEUNITS>${extra}<OPENINGBALANCE> ${qty}</OPENINGBALANCE><OPENINGVALUE>${value}</OPENINGVALUE></STOCKITEM>`);
const plan = (body: string) => {
  const x = parseTally(wrap(body), opts);
  return { x, plan: buildPlan(x, "2026-03-31", new Map(), new Map(), new Set(), ["masters", "opening_balances", "stock"]) };
};
const codes = (p: ReturnType<typeof plan>["plan"]) => p.problems.filter((q) => q.blocking).map((q) => q.code);

describe("FIN-MIG-01 stock quantities", () => {
  it("reads Tally's spellings of a quantity", () => {
    expect(tallyQuantity(" 400 Nos")).toEqual({ quantity: "400", unit: "Nos" });
    expect(tallyQuantity("-5.250 Kg")).toEqual({ quantity: "-5.250", unit: "Kg" });
    expect(tallyQuantity("10 Box = 120 Nos")).toEqual({ quantity: "120", unit: "Nos" });
    expect(tallyQuantity("")).toBeNull();
  });
});

describe("FIN-MIG-01 stock items with godowns and batches", () => {
  it("reads units, cost formula, HSN and the allocation of each godown and batch", () => {
    const { x } = plan(STOCKLEDGER + item("Brass Valve",
      `<ADDITIONALUNITS>Box</ADDITIONALUNITS><CONVERSION>12</CONVERSION><DENOMINATOR>1</DENOMINATOR><COSTINGMETHOD>FIFO</COSTINGMETHOD><HSNCODE>8481</HSNCODE>` +
      alloc("Main Location", "Primary Batch", "100 Nos", "-25000.00") + alloc("Chennai", "B-17", "300 Nos", "-75000.00")));
    const s = x.schedules.find((q) => q.kind === "stock")!;
    expect(s.stock).toMatchObject({ baseUnit: "Nos", units: [{ unit: "Box", factor: "12" }], costing: "fifo", hsn: "8481", parent: "Valves" });
    expect(s.stock!.allocations).toEqual([
      { godown: null, batch: null, quantity: "100", unit: "Nos", value: "2500000", expiry: null },
      { godown: "Chennai", batch: "B-17", quantity: "300", unit: "Nos", value: "7500000", expiry: null }]);
  });

  it("godowns that add up to the item give a parity report by godown and no stock problem", () => {
    const { plan: p } = plan(STOCKLEDGER + item("Brass Valve", alloc("Main Location", "Primary Batch", "100 Nos", "-25000.00") + alloc("Chennai", "B-17", "300 Nos", "-75000.00"))
      + item("Gasket", "", "120 Nos", "-24000.00"));
    expect(codes(p).filter((c) => c.startsWith("stock"))).toEqual([]);
    expect(p.stock).toMatchObject({ items: 2, withAllocations: 1, batches: 1 });
    expect(p.stock!.godowns).toEqual([{ name: null, items: 1, value: 2500000n }, { name: "Chennai", items: 1, value: 7500000n }]);
  });

  it("blocks when the godowns hold a different quantity or value than the item", () => {
    const qty = plan(STOCKLEDGER + item("Brass Valve", alloc("Chennai", "B-17", "390 Nos", "-100000.00")));
    expect(codes(qty.plan)).toContain("stock_allocations_differ");
    const val = plan(STOCKLEDGER + item("Brass Valve", alloc("Chennai", "B-17", "400 Nos", "-99000.00")));
    expect(codes(val.plan)).toContain("stock_allocations_differ");
    expect(val.plan.blocked).toBe(true);
  });

  it("blocks a quantity finer than the stock module keeps; notes a cost formula it does not have", () => {
    const fine = plan(STOCKLEDGER + item("Oil", alloc("Chennai", "", "1.2345 Ltr", "-100.00"), "1.2345 Ltr", "-100.00"));
    expect(codes(fine.plan)).toContain("stock_quantity");
    const std = plan(STOCKLEDGER + item("Valve", `<COSTINGMETHOD>Std. Cost</COSTINGMETHOD>`));
    expect(std.plan.stock!.costingFallback).toEqual(["Valve"]);
    expect(codes(std.plan)).not.toContain("stock_allocations_differ");
  });

  it("a unit with no whole conversion is left out and reported, never guessed", () => {
    const { x } = plan(STOCKLEDGER + item("Cable", `<ADDITIONALUNITS>Drum</ADDITIONALUNITS><CONVERSION>1</CONVERSION><DENOMINATOR>3</DENOMINATOR>`));
    expect(x.schedules.find((q) => q.kind === "stock")!.stock!.units).toEqual([]);
    expect(x.problems.some((m) => /Drum/.test(m))).toBe(true);
  });
});
