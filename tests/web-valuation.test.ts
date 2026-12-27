import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { PrepareValuationRun } from "@kuber/contracts";
import { checkInputs } from "@kuber/valuation";
import { parseAssumptions, TEMPLATES, money } from "../apps/web/src/lib/valuation.ts";

describe("AVM-001 valuation screen helpers", () => {
  const sources = [randomUUID(), randomUUID()];
  it("AVM-001 every method's template parses, satisfies the contract and passes the model's input check", () => {
    for (const method of ["dcf", "comparables", "simulation"] as const) {
      const { assumptions, problems } = parseAssumptions(TEMPLATES[method], "INR", sources);
      expect(problems).toEqual([]);
      const input = PrepareValuationRun.parse({ runId: randomUUID(), method, sourceIds: [sources[0]], assumptions, scenarioVersion: "base-v1", seed: method === "simulation" ? 1 : null });
      expect(checkInputs({ ...input, mandate: { unitOfAccount: "operating_enterprise" } as never })).toEqual([]);
      expect(assumptions.find((a) => a.key === "net_debt")).toMatchObject({ unit: "currency_units", currency: "INR", sourceId: sources[0] });
    }
  });
  it("AVM-001 bad units and unknown source numbers are named by line", () => {
    const { problems } = parseAssumptions("fcff.1 | 10 | pounds | A1 | x\nnet_debt | 1 | currency | A1 | y | 3", "INR", sources);
    expect(problems).toEqual(["Line 1: unit must be currency, ratio, count or days.", "Line 2: source 3 is not in the list."]);
    expect(parseAssumptions("# only a comment", "INR", sources).problems).toEqual(["Enter at least one assumption."]);
  });
  it("AVM-001 amounts are grouped in the Indian style for rupees", () => {
    expect(money("12345678.90", "INR")).toBe("INR 1,23,45,678.90");
    expect(money("-1234567.00", "USD")).toBe("−USD 1,234,567.00");
    expect(money(null, "INR")).toBe("—");
  });
});
