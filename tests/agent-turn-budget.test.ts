/**
 * Governance G1 (17 Dec 2026): the turn budget, the honest step label and the no-new-evidence check. Pure: no database, no model.
 */
import { afterEach, describe, expect, it } from "vitest";
import { NO_NEW_EVIDENCE_NOTE, TurnBudget, govFlag, noNewEvidence, stepLabel, tripText } from "../apps/core/src/agent/governance.ts";

afterEach(() => { delete process.env.KUBER_GOV_BUDGET; });

describe("the flag", () => {
  it("is off unless KUBER_GOV_BUDGET=1", () => {
    expect(govFlag()).toBe(false);
    process.env.KUBER_GOV_BUDGET = "0"; expect(govFlag()).toBe(false);
    process.env.KUBER_GOV_BUDGET = "true"; expect(govFlag()).toBe(false);
    process.env.KUBER_GOV_BUDGET = "1"; expect(govFlag()).toBe(true);
  });
});

describe("the step label", () => {
  it("counts steps and never shows a fixed total", () => {
    expect(stepLabel(1)).toBe("Deciding the next step (step 1)");
    expect(stepLabel(3)).not.toMatch(/of \d+/);
  });
});

describe("TurnBudget", () => {
  const clock = (t: { v: number }) => () => t.v;
  it("trips on steps first, then time, then tokens, whichever runs out", () => {
    const t = { v: 0 };
    const b = new TurnBudget({ steps: 2, deadline: 1000, tokens: 500 }, clock(t));
    expect(b.tripped()).toBeNull();
    b.step(); expect(b.tripped()).toBeNull();
    b.step(); expect(b.tripped()).toBe("steps");

    const c = new TurnBudget({ steps: 8, deadline: 1000 }, clock(t));
    t.v = 1000; expect(c.tripped()).toBe("time");

    t.v = 0;
    const d = new TurnBudget({ steps: 8, deadline: 1000, tokens: 500 }, clock(t));
    d.spend({ tokensIn: 300, tokensOut: 150 }); expect(d.tripped()).toBeNull();
    d.spend({ tokensIn: 40, tokensOut: 10 }); expect(d.tripped()).toBe("tokens");
  });
  it("has no token ceiling unless one is given", () => {
    const b = new TurnBudget({ steps: 8, deadline: 1000 }, () => 0);
    b.spend({ tokensIn: 10_000_000, tokensOut: 10_000_000 });
    expect(b.tripped()).toBeNull();
  });
  it("counts unreadable usage as nothing, never as a negative", () => {
    const b = new TurnBudget({ steps: 8, deadline: 1000, tokens: 100 }, () => 0);
    b.spend(undefined); b.spend({}); b.spend({ tokensIn: -50, tokensOut: Number.NaN }); b.spend({ tokensIn: 7.9 });
    expect(b.tokens).toBe(7);
    expect(b.tripped()).toBeNull();
  });
  it("reports the time left and never a negative one", () => {
    const t = { v: 400 };
    const b = new TurnBudget({ steps: 8, deadline: 1000 }, clock(t));
    expect(b.msLeft).toBe(600);
    t.v = 5000; expect(b.msLeft).toBe(0);
  });
  it("words each trip for the person", () => {
    const limits = { steps: 8, deadline: 0, tokens: 500 };
    expect(tripText("steps", limits)).toBe("this answer used its 8 steps");
    expect(tripText("time", limits)).toBe("this answer ran out of time");
    expect(tripText("tokens", limits)).toContain("500");
  });
});

describe("noNewEvidence", () => {
  const s = (tool: string, args: unknown, output: string, ok = true) => ({ tool, args, output, ok });
  it("is false with fewer than two steps", () => {
    expect(noNewEvidence([])).toBe(false);
    expect(noNewEvidence([s("cash", {}, "A")])).toBe(false);
  });
  it("is true when the last two steps are the same successful call with the same result", () => {
    expect(noNewEvidence([s("cash", { asOf: "2026-12-17" }, "74,49,45,428.79"), s("cash", { asOf: "2026-12-17" }, "74,49,45,428.79")])).toBe(true);
  });
  it("is false when the arguments, the tool or the result differ", () => {
    expect(noNewEvidence([s("cash", { asOf: "2026-12-16" }, "A"), s("cash", { asOf: "2026-12-17" }, "A")])).toBe(false);
    expect(noNewEvidence([s("cash", {}, "A"), s("runway", {}, "A")])).toBe(false);
    expect(noNewEvidence([s("cash", {}, "A"), s("cash", {}, "B")])).toBe(false);
  });
  it("is false when either call failed: a failure has its own repair path", () => {
    expect(noNewEvidence([s("cash", {}, "err", false), s("cash", {}, "err", false)])).toBe(false);
  });
  it("only looks at the last two steps", () => {
    expect(noNewEvidence([s("cash", {}, "A"), s("cash", {}, "A"), s("runway", {}, "B")])).toBe(false);
  });
  it("ships a note the agent can act on", () => { expect(NO_NEW_EVIDENCE_NOTE).toMatch(/same call twice/); });
});
