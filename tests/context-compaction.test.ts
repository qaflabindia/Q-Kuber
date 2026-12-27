import { describe, expect, it } from "vitest";
import { CODING_CONTEXT, COMPACTED, CONTEXT_CHARS, MODEL_STEPS, checkpointSteps, compactSteps, foldPoint } from "../apps/core/src/agent/runtime-tools.ts";

describe("compaction (AGT-12)", () => {
  it("folds old steps into one record of what was done, keeping recent steps whole", () => {
    const steps = Array.from({ length: 50 }, (_, i) => ({ tool: i % 2 ? "kuber_ledger" : "kuber_accounts", args: {}, ok: i !== 3, output: `result ${i}\nmore` }));
    const once = compactSteps(steps, 40);
    // Past 40 steps (at step 41) it folds down to half: 22 steps folded, then the window grows again to 28 + 1.
    expect(once).toHaveLength(29);
    expect(once[0]!.tool).toBe(COMPACTED);
    expect(once[0]!.output).toContain("- kuber_ledger failed: result 3");
    expect(once[0]!.output).toContain("22 calls");
    expect(once.at(-1)).toEqual(steps.at(-1));
    const twice = compactSteps([...once, ...steps.slice(0, 5)], 40);
    expect(twice.filter((s) => s.tool === COMPACTED)).toHaveLength(1);
    expect(twice[0]!.output).toContain("- kuber_accounts ok: result 0");
    expect(compactSteps(steps.slice(0, 10), 40)).toHaveLength(10);
  });
});

describe("step context is bounded by size as well as count", () => {
  it("compacts older big outputs and always keeps the last two in full", () => {
    const big = (n: number) => ({ tool: "kuber_repository_read", args: { path: `f${n}.ts` }, ok: true, output: `Read f${n}.ts\n` + "x".repeat(50_000) });
    const steps = [1, 2, 3, 4, 5].map(big);
    const out = compactSteps(steps, 40);
    expect(out[0]!.tool).toBe(COMPACTED);
    expect(out.slice(1).map((s) => (s.args as { path: string }).path)).toEqual(["f4.ts", "f5.ts"]);
    expect(out.reduce((n, s) => n + s.output.length, 0)).toBeLessThan(120_000);
    const small = [1, 2, 3].map((n) => ({ ...big(n), output: "short" }));
    expect(compactSteps(small, 40)).toBe(small);
  });
});

describe("model context per step (26 Nov 2026)", () => {
  it("sends the model a short context: at most MODEL_STEPS steps and CONTEXT_CHARS of output, the newest two whole", () => {
    const step = (n: number, size: number) => ({ tool: "kuber_profit_and_loss", args: { n }, ok: true, output: `P&L ${n}\n` + "y".repeat(size) });
    const steps = Array.from({ length: 30 }, (_, i) => step(i, 9_000));
    const out = compactSteps(steps, MODEL_STEPS);
    expect(out[0]!.tool).toBe(COMPACTED);
    expect(out.length).toBeLessThanOrEqual(MODEL_STEPS);
    expect(out.at(-1)).toEqual(steps.at(-1));
    expect(out.at(-2)).toEqual(steps.at(-2));
    expect(out.slice(1).every((s) => (steps as unknown[]).includes(s))).toBe(true);     // kept steps are sent exactly as they were
    expect(out.reduce((n, s) => n + s.output.length, 0)).toBeLessThan(CONTEXT_CHARS + 2 * 9_100);
    expect(out[0]!.output).toContain("P&L 0");
  });
});

describe("token plan, phase 2: the steps sent are append-only between folds", () => {
  // Mixed outputs like a finance round: small reads, a few large statements, the odd 30k (OUTPUT_CHARS) result.
  const sizes = [800, 12_000, 400, 30_000, 2_500, 900, 18_000, 600, 7_000, 300, 30_000, 1_200, 9_500, 450, 22_000, 700,
    3_000, 15_000, 500, 6_500, 30_000, 800, 1_000, 11_000, 250, 4_000, 26_000, 650, 2_000, 8_000];
  const steps = sizes.map((n, i) => ({ tool: i % 3 ? "kuber_ledger" : "kuber_trial_balance", args: { i }, ok: true, output: `step ${i}\n` + "z".repeat(n) }));

  it("each call's steps start with the previous call's, except at a fold", () => {
    let folds = 0;
    for (let n = 1; n < steps.length; n++) {
      const before = compactSteps(steps.slice(0, n), MODEL_STEPS), after = compactSteps(steps.slice(0, n + 1), MODEL_STEPS);
      if (foldPoint(steps.slice(0, n), MODEL_STEPS) === foldPoint(steps.slice(0, n + 1), MODEL_STEPS)) {
        expect(after.slice(0, before.length)).toEqual(before);
        expect(after.at(-1)).toBe(steps[n]);
      } else folds++;
      // The limits still hold on every call.
      expect(after.length).toBeLessThanOrEqual(MODEL_STEPS);
      const kept = after.filter((s) => s.tool !== COMPACTED);
      if (kept.length > 2) expect(kept.reduce((t, s) => t + s.output.length, 0)).toBeLessThanOrEqual(CONTEXT_CHARS);
    }
    // The old sliding window changed the steps on most calls of this round; now only a few calls fold.
    expect(folds).toBeGreaterThan(0);
    expect(folds).toBeLessThanOrEqual(8);
  });

  it("the fold point never moves back and does not depend on how the steps arrive", () => {
    let last = 0;
    for (let n = 0; n <= steps.length; n++) {
      const b = foldPoint(steps.slice(0, n), MODEL_STEPS);
      expect(b).toBeGreaterThanOrEqual(last);
      last = b;
    }
    expect(foldPoint(steps, MODEL_STEPS)).toBe(foldPoint([...steps], MODEL_STEPS));
  });
});

describe("context for development work", () => {
  const read = (n: number, chars = 12_000) => ({ tool: "kuber_read_file", args: { project: "p", path: `src/f${n}.ts` }, ok: true, output: `file ${n}\n${"x".repeat(chars)}` });
  const window = (steps: ReturnType<typeof read>[]) => compactSteps(steps, CODING_CONTEXT.steps, CODING_CONTEXT.chars, CODING_CONTEXT.size);

  it("carries the files it read, whole, into the next segment", () => {
    const steps = Array.from({ length: 7 }, (_, i) => read(i));
    expect(checkpointSteps(steps, CODING_CONTEXT)).toEqual(steps);
    // The finance limits cut each read to 4,000 characters and drop the oldest: what made the agent read them again.
    const finance = checkpointSteps(steps);
    expect(finance.at(-1)!.output).toHaveLength(4000);
    expect(finance[0]!.tool).toBe(COMPACTED);
  });

  it("keeps nine file reads whole within a segment, and stays inside the middleware's limits past that", () => {
    const nine = Array.from({ length: 9 }, (_, i) => read(i));
    expect(window(nine)).toBe(nine);
    const many = Array.from({ length: 60 }, (_, i) => read(i));
    const out = window(many);
    expect(out[0]!.tool).toBe(COMPACTED);
    expect(out.length).toBeLessThanOrEqual(48);
    expect(JSON.stringify(out).length).toBeLessThan(400_000);
  });

  it("counts a written file, which travels in the call's arguments", () => {
    const writes = Array.from({ length: 30 }, (_, i) => ({ tool: "kuber_write_file", args: { path: `f${i}`, content: "y".repeat(20_000) }, ok: true, output: "written" }));
    for (const kept of [compactSteps(writes, CODING_CONTEXT.steps, CODING_CONTEXT.chars, CODING_CONTEXT.size), checkpointSteps(writes, CODING_CONTEXT)])
      expect(JSON.stringify(kept).length).toBeLessThan(200_000);
  });
});
