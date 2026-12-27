import { describe, expect, it } from "vitest";
import { evaluateReleaseGate, formatReleaseGate, parseDeliveryRegister, RELEASE_PREREQUISITES } from "../scripts/release-gate.ts";

// A made-up register: Kuber's own delivery register is not published.
const STATUS: Record<string, string> = {
  T00: "**Blocked — awaiting a named owner**", T01: "**Partially delivered**",
  D01: "**Completed for current footprint; not target architecture**", D06: "**Partially delivered**", D09: "**Blocked**",
};
const register = [
  "# Example delivery register", "",
  "| Task | Priority | Layer | Status | Deliverable | Depends on | Exit evidence |",
  "| --- | --- | --- | --- | --- | --- | --- |",
  ...[...RELEASE_PREREQUISITES, "D10"].map((id) =>
    `| **${id} Example task** | **P0** | Core | ${STATUS[id] ?? "**Completed**"} | Example deliverable | — | Example evidence |`),
  "",
].join("\n");

describe("release candidate gate", () => {
  it("reads the dependency-aware task register", () => {
    const rows = parseDeliveryRegister(register);
    expect(rows.map((row) => row.id)).toEqual(expect.arrayContaining([...RELEASE_PREREQUISITES, "D10"]));
  });

  it("fails closed while any prerequisite is partial or blocked", () => {
    const result = evaluateReleaseGate(register);
    expect(result.ready).toBe(false);
    expect(result.blockers.map((blocker) => blocker.id)).toEqual(expect.arrayContaining(["T00", "T01", "D06", "D09"]));
    expect(formatReleaseGate(result)).toMatch(/^release-gate: BLOCKED/);
  });

  it("does not treat qualified completed text as a publishable task", () => {
    const source = register.replace(
      "**Completed for current footprint; not target architecture**",
      "**Completed**",
    );
    expect(evaluateReleaseGate(register).blockers.some((blocker) => blocker.id === "D01")).toBe(true);
    const result = evaluateReleaseGate(source);
    expect(result.blockers.some((blocker) => blocker.id === "D01")).toBe(false);
  });
});
