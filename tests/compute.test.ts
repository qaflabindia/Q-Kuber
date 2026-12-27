/** The compute module: contract, angles, exact checker and the two classical engines. */
import { describe, expect, it } from "vitest";
import { Problem, angle, check, embed, problemHash, productKernel, solveAnnealing, solveExhaustive } from "@kuber/compute";

/** Three bills of 50, 40 and 30 rupees, cash for 80. Unpaid cost is modelled as a saving for paying. v0 is MSME and due. */
const bills = (cash = 8_000) => Problem.parse({
  schema: "qkuber.problem.v1", feature: "F1", snapshot: { sequence: 7, date: "2026-12-16" }, unit: "100",
  variables: [{ id: "v0", level: 10_000 }, { id: "v1", level: 10_000 }, { id: "v2", level: 10_000 }],
  linear: [{ var: "v0", weight: "-500" }, { var: "v1", weight: "-400" }, { var: "v2", weight: "-350" }],
  constraints: [
    { id: "c0", kind: "cash_floor", terms: [{ var: "v0", coef: "5000" }, { var: "v1", coef: "4000" }, { var: "v2", coef: "3000" }], op: "<=", bound: String(cash), hard: true },
    { id: "c1", kind: "mandatory", terms: [{ var: "v0", coef: "1" }], op: ">=", bound: "1", hard: true },
  ],
});

describe("problem contract", () => {
  it("hashes the same problem the same way whatever the list order", () => {
    const p = bills();
    const shuffled = Problem.parse({ ...p, variables: [...p.variables].reverse(), linear: [...p.linear].reverse() });
    expect(problemHash(shuffled)).toBe(problemHash(p));
    expect(problemHash(bills(8_001))).not.toBe(problemHash(p));
  });
  it("accepts no name, GSTIN or unknown field", () => {
    const p = bills();
    expect(Problem.safeParse({ ...p, variables: [{ id: "29ABCDE1234F1Z5", level: 10_000 }] }).success).toBe(false);
    expect(Problem.safeParse({ ...p, variables: [{ id: "v0", level: 10_000, name: "Sharma Traders" }] }).success).toBe(false);
    expect(Problem.safeParse({ ...p, supplier: "Sharma Traders" }).success).toBe(false);
  });
  it("refuses duplicate and unknown variables", () => {
    const p = bills();
    expect(Problem.safeParse({ ...p, variables: [...p.variables, p.variables[0]] }).success).toBe(false);
    expect(Problem.safeParse({ ...p, linear: [{ var: "v9", weight: "1" }] }).success).toBe(false);
  });
});

describe("exact checker", () => {
  it("rejects one paisa over the cash limit", () => {
    expect(check(bills(8_000), ["v0", "v2"]).feasible).toBe(true);
    expect(check(bills(7_999), ["v0", "v2"]).violations).toEqual([{ rule: "c0", kind: "cash_floor", hard: true, by: 1n }]);
  });
  it("rejects a missed mandatory date, a held item, a duplicate, two levels and a stale ledger", () => {
    const p = bills();
    expect(check(p, ["v1"]).feasible).toBe(false);
    const held = Problem.parse({ ...p, constraints: [...p.constraints, { id: "c2", kind: "excluded", terms: [{ var: "v2", coef: "1" }], op: "=", bound: "0", hard: true }] });
    expect(check(held, ["v0", "v2"]).feasible).toBe(false);
    expect(check(p, ["v0", "v0"]).feasible).toBe(false);
    const levels = Problem.parse({ ...p, variables: [{ id: "v0", group: "g0", level: 5_000 }, { id: "v1", group: "g0", level: 10_000 }, p.variables[2]] });
    expect(check(levels, ["v0", "v1"]).violations.map((v) => v.kind)).toContain("one_level_per_item");
    expect(check(p, ["v0"], { sequence: 8 }).violations.map((v) => v.kind)).toContain("stale");
  });
});

describe("classical engines", () => {
  it("find the best payment set", () => {
    expect(solveExhaustive(bills())).toMatchObject({ chosen: ["v0", "v2"], objective: -850n, optimal: true });
    expect(solveAnnealing(bills(), { seed: 1 })).toMatchObject({ chosen: ["v0", "v2"], objective: -850n, optimal: false });
  });
  it("say so when no answer keeps the rules", () => {
    expect(solveExhaustive(bills(4_999)).chosen).toBeNull();
    expect(solveAnnealing(bills(4_999), { seed: 1 }).chosen).toBeNull();
  });
  it("agree on seeded random cases with cross-terms", () => {
    let x = 12_345;
    const next = (n: number) => { x = (x * 48_271) % 2_147_483_647; return x % n; };
    for (let trial = 0; trial < 25; trial++) {
      const ids = Array.from({ length: 10 }, (_, i) => `v${i}`);
      const amounts = ids.map(() => 1_000 + next(9_000));
      const p = Problem.parse({
        schema: "qkuber.problem.v1", feature: "F1", snapshot: { sequence: 1, date: "2026-12-16" }, unit: "1",
        variables: ids.map((id) => ({ id, level: 10_000 })),
        linear: ids.map((id, i) => ({ var: id, weight: String(-(amounts[i]! / 10 + next(500)) | 0) })),
        couplings: [{ a: "v0", b: "v1", weight: "300", reason: "same_supplier" }, { a: "v2", b: "v7", weight: "200", reason: "same_week" }],
        constraints: [{ id: "c0", kind: "cash_floor", terms: ids.map((id, i) => ({ var: id, coef: String(amounts[i]) })), op: "<=", bound: "25000", hard: true }],
      });
      expect(solveAnnealing(p, { seed: trial }).objective, `case ${trial}`).toBe(solveExhaustive(p).objective);
    }
  });
  it("repeats a run from its seed", () => {
    expect(solveAnnealing(bills(), { seed: 9 })).toEqual(solveAnnealing(bills(), { seed: 9 }));
  });
});

describe("angle embedding", () => {
  it("uses fixed scales and clips", () => {
    expect(angle(10_000, "amount-log.v1")).toBe(0);
    expect(angle(1e11, "amount-log.v1")).toBeCloseTo(Math.PI, 10);
    expect(angle(75, "days-overdue.v1")).toBeCloseTo(Math.PI / 2, 10);
    expect(angle(9_999, "days-overdue.v1")).toBeCloseTo(Math.PI, 10);
  });
  it("marks a missing value instead of reading it as zero", () => {
    expect(embed([{ name: "age", value: null, scaleId: "itc-age.v1" }]).map((f) => f.theta)).toEqual([0, angle(1, "flag.v1")]);
    expect(embed([{ name: "age", value: 0, scaleId: "itc-age.v1" }]).map((f) => f.theta)).toEqual([0, 0]);
  });
  it("has a classical kernel for product states", () => {
    expect(productKernel([1, 2], [1, 2])).toBeCloseTo(1, 12);
    expect(productKernel([0], [Math.PI])).toBeCloseTo(0, 12);
    expect(productKernel([0], [Math.PI / 2])).toBeCloseTo(0.5, 12);
  });
});
