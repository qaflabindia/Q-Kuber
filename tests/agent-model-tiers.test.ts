/**
 * Phase 5 (AGT-30): the model is chosen by the size of the work. A chat turn and a task use the
 * standard tier, a long job the large one, the independent checker the small one, and a task tried
 * again after it failed moves one tier up; a deployment maps tiers to models and a tier without one
 * uses the standard model. The tier and the serving model are recorded in the context manifest.
 * Deterministic: a fake provider, no model calls.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Copilot, StubGovernance, type Cell } from "@kuber/core";
import { DEFAULT_TIER_POLICY, chooseTier, tierModels, tierPolicy } from "../apps/core/src/agent/model-tiers.ts";
import type { LlmProvider } from "../apps/core/src/copilot/provider.ts";
import { startCell, enrol } from "./helpers.ts";

const T = "agenttiers", B = "main", CTRL = "controller:asha";
const clock = { value: "2026-11-14" };
let cell: Cell, stop: () => Promise<void>;

/** A provider that records the tier of each call and answers with a final draft (or a checker verdict). */
function fakeProvider() {
  const calls: (string | undefined)[] = [];
  const models = tierModels("model-standard", "model-small", null);
  const p: LlmProvider = {
    name: "fake:tiers",
    modelFor: (tier) => models[tier ?? "standard"],
    async turn(system, _messages, _tools, _signal, tier) {
      calls.push(tier);
      const text = /checker|independent/i.test(system) ? '{"verdict":"pass","findings":[]}' : "Nothing to report.";
      return { stop: "end", content: [{ type: "text", text }] };
    },
  };
  return { p, calls };
}

beforeAll(async () => {
  ({ cell, stop } = await startCell(clock));
  await enrol(cell, T, [CTRL]);
  await cell.gl.openBook(T, B, T, "company", CTRL);
}, 120_000);
afterAll(async () => { await stop?.(); });

describe("the tier policy", () => {
  it("defaults by size, takes an override, ignores nonsense and steps up on a retry", () => {
    expect(DEFAULT_TIER_POLICY).toEqual({ chat: "standard", task: "standard", job: "large", check: "small" });
    const warnings: string[] = [];
    expect(tierPolicy("chat=small, job=standard, check=huge, model=gpt", (m) => warnings.push(m))).toEqual({ chat: "small", task: "standard", job: "standard", check: "small" });
    expect(warnings).toHaveLength(2);
    expect(chooseTier(DEFAULT_TIER_POLICY, "task", { retry: true })).toBe("large");
    expect(chooseTier(DEFAULT_TIER_POLICY, "job", { retry: true })).toBe("large");
    expect(chooseTier(DEFAULT_TIER_POLICY, "check", { retry: true })).toBe("small");   // the checker stays small
    expect(tierModels("std", undefined, "big")).toEqual({ standard: "std", small: "std", large: "big" });
  });
});

describe("the copilot chooses the tier and records it", () => {
  it("chat on standard, a task on standard with a small checker, a retried task on large", async () => {
    const { p, calls } = fakeProvider();
    const copilot = new Copilot(cell, p, null, () => clock.value, new StubGovernance(cell), { modelTiers: DEFAULT_TIER_POLICY });
    const who = { tenant: T, book: B, principal: CTRL };
    const q = "Tell me something interesting about my finances lately";

    const chat = await copilot.ask(who, q, [], { mode: "finance" });
    expect(calls).toEqual(["standard"]);
    expect(chat.manifest).toMatchObject({ tier: "standard", steps: [{ step: 1, model: "model-standard" }] });

    calls.length = 0;
    const task = await copilot.ask(who, q, [], { mode: "finance", budget: "task" });
    expect(calls[0]).toBe("standard");
    expect(calls.slice(1).every((t) => t === "small")).toBe(true);
    expect(task.manifest?.tier).toBe("standard");
    expect(calls.length).toBeGreaterThan(1);                             // the checker ran
    expect(task.manifest?.check).toMatchObject({ tier: "small", model: "model-small" });

    calls.length = 0;
    const retried = await copilot.ask(who, q, [], { mode: "finance", budget: "task", retry: true });
    expect(calls[0]).toBe("large");
    expect(retried.manifest).toMatchObject({ tier: "large", steps: [{ model: "model-standard" }] });   // no large model configured: the standard one serves
  });
});
