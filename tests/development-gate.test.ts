/**
 * Review finding 5.2 (10 Dec 2026): a development task's outcome is decided by its proposed change's own result
 * (tests on the reviewed tree and the system gate), and the independent check can read that change.
 */
import { describe, expect, it } from "vitest";
import { developmentGate } from "../apps/core/src/agent/checker.ts";
import { CORE_ADMIN_TOOLS } from "../apps/core/src/agent/runtime-tools.ts";
import { administrationTools, systemGateOk } from "../apps/core/src/capabilities/administration.ts";

const goal = "Fix the writer, add a test, and propose the change with kuber_propose_change.";

describe("development gate (5.2)", () => {
  it("is green only when the latest proposal's tests passed and the system gate is met", () => {
    expect(developmentGate(goal, [{ test: "succeeded", gateOk: true }])).toEqual({ asked: true, green: true, findings: [] });
    expect(developmentGate(goal, [{ test: "failed", gateOk: true }, { test: "succeeded", gateOk: true }]).green).toBe(true);
    expect(developmentGate(goal, [{ test: "succeeded", gateOk: true }, { test: "failed", gateOk: false }]).green).toBe(false);
  });
  it("sends a failed or unavailable test back to the agent", () => {
    for (const test of ["failed", "unavailable", "queued", undefined]) {
      const g = developmentGate(goal, [{ test, gateOk: true }]);
      expect(g.green).toBe(false);
      expect(g.findings).toHaveLength(1);
      expect(g.findings[0]).toMatch(/did not pass/);
    }
  });
  it("names a gate that is not met even when the tests passed", () => {
    const g = developmentGate(goal, [{ test: "succeeded", gateOk: false }]);
    expect(g.green).toBe(false);
    expect(g.findings[0]).toMatch(/release gate is not met/);
  });
  it("says nothing when no change was asked for or none was proposed (developmentChecks covers that)", () => {
    expect(developmentGate("Where is the allowance enforced?", [{ test: "succeeded", gateOk: true }])).toEqual({ asked: false, green: false, findings: [] });
    expect(developmentGate(goal, [])).toEqual({ asked: true, green: false, findings: [] });
  });
  it("leaves the task check and the second person out of the system gate", () => {
    const gate = (ids: [string, boolean][]) => ({ gate: ids.map(([id, ok]) => ({ id, ok })) });
    expect(systemGateOk(gate([["tests", true], ["size", true], ["protected", true], ["secrets", true], ["check", false], ["reviewer", false]]))).toBe(true);
    expect(systemGateOk(gate([["tests", false], ["size", true], ["protected", true], ["secrets", true]]))).toBe(false);
    expect(systemGateOk(gate([["tests", true], ["size", true], ["protected", false], ["secrets", true]]))).toBe(false);
  });
  it("gives the independent check a read-only tool for the proposed change, shown up front", () => {
    expect(CORE_ADMIN_TOOLS.has("kuber_change_status")).toBe(true);
    const tools = administrationTools({} as never, { tenant: "t", book: "__instance__", principal: "superuser:a" } as never, "p", "00000000-0000-4000-8000-000000000001");
    const t = tools.find((x) => x.name === "kuber_change_status");
    expect(t?.readOnly).toBe(true);
    expect(tools.find((x) => x.name === "kuber_propose_change")?.readOnly).toBe(false);
  });
});
