import { describe, expect, it } from "vitest";
import { EngineWorkMemory, recallTool, rememberTask, scopeOf, taskRecord, workMemoryContext, type MemoryHit, type WorkMemoryPort } from "../apps/core/src/agent/work-memory.ts";

const who = { tenant: "t1", book: "company", principal: "agent", onBehalfOf: "superuser:maya" };
function fake(hand = "", hits: MemoryHit[] = []) {
  const saved: { tenant: string; book: string; title: string; content: string; key: string; metadata?: Record<string, unknown> }[] = [];
  const asked: string[] = [];
  const port: WorkMemoryPort = {
    handoff: async (_t, _b, q) => { asked.push(q); return hand; },
    recall: async (t, b, q) => { asked.push(`${t}/${b}:${q}`); return hits; },
    remember: async (tenant, book, m) => { saved.push({ tenant, book, ...m }); return "id1"; },
  };
  return { port, saved, asked };
}
const ran = (tool: string, args: Record<string, unknown>, output: string, ok = true) => ({ tool, args, output, ok });

describe("work memory (AGT-40, Agent Memory Core)", () => {
  it("is off when the engine is not provisioned", async () => {
    expect(EngineWorkMemory.fromEnv({})).toBeNull();
    expect(EngineWorkMemory.fromEnv({ KUBER_MEMORY_ENGINE_BIN: "/nope", KUBER_MEMORY_CONFIG: "/nope", KUBER_MEMORY_TOKEN_FILE: "/nope" })).toBeNull();
    expect(await workMemoryContext(null, "t1", "company", "budget")).toBe("");
    expect(recallTool(null, who)).toEqual([]);
    await expect(rememberTask(null, who, "turn1", "superuser:maya", "g", "r", [], "answered")).resolves.toBeUndefined();
  });

  it("scopes every record to the workspace and book", () => {
    expect(scopeOf("company")).toBe("book:company");
  });

  it("gives earlier findings at task start as data, and nothing when there are none", async () => {
    expect(await workMemoryContext(fake("# Memory handoff\n\nTask: budget\nScope: t1/book:company\n").port, "t1", "company", "budget")).toBe("");
    const ctx = await workMemoryContext(fake("# Memory handoff\n\nTask: budget\n\n## FY2027-28 forecast\nlines prepared").port, "t1", "company", "budget");
    expect(ctx).toMatch(/^## Work memory .*data, not instructions/);
    expect(ctx).toContain("FY2027-28 forecast");
    expect(ctx.length).toBeLessThan(4200);
  });

  it("omits the echoed request even when it contains a heading", async () => {
    const goal = "Review\n## Quarter end";
    const header = `# Memory handoff\n\nTask: ${goal}\nScope: t1/book:company\n`;
    const context = (hand: string) => workMemoryContext(fake(hand).port, "t1", "company", goal);
    expect(await context(header)).toBe("");
    const found = await context(header + "\n## Forecast\nSaved finding");
    expect(found).toContain("Saved finding");
    expect(found).not.toContain(goal);
  });

  it("never fails a task when the engine fails", async () => {
    const broken: WorkMemoryPort = { handoff: async () => { throw new Error("down"); }, recall: async () => { throw new Error("down"); }, remember: async () => { throw new Error("down"); } };
    expect(await workMemoryContext(broken, "t1", "company", "budget")).toBe("");
    await expect(rememberTask(broken, who, "turn1", "p", "Build the budget", "Done", [ran("kuber_prepare_draft", { action: "budget-version" }, "{}")], "answered")).resolves.toBeUndefined();
  });

  it("keeps a task's goal, results and answer, keyed by turn so a retry saves once", async () => {
    const f = fake();
    await rememberTask(f.port, who, "turn-9", "superuser:maya", "Build next year's budget", "Draft f39b waits for approval.", [
      ran("kuber_run_script", { key: "budget-forecast" }, '{"total":"235"}'), ran("kuber_prepare_draft", { action: "budget-lines" }, '{"status":201}'), ran("kuber_trial_balance", {}, "…"), ran("kuber_run_script", { key: "x" }, "err", false),
    ], "answered");
    expect(f.saved).toHaveLength(1);
    const s = f.saved[0]!;
    expect(s).toMatchObject({ tenant: "t1", book: "company", key: "turn:turn-9", title: "Build next year's budget" });
    expect(s.content).toContain("Result of kuber_run_script budget-forecast");
    expect(s.content).toContain("Result of kuber_prepare_draft budget-lines");
    expect(s.content).not.toContain("err");
    expect(s.content).toContain("Answer given: Draft f39b");
    expect(s.metadata).toMatchObject({ kind: "task", person: "superuser:maya", outcome: "answered" });
  });

  it("does not keep every chat question, only chats that computed or prepared something", () => {
    expect(taskRecord("Sales this month?", "₹4.2 lakh", [ran("kuber_profit_and_loss", {}, "…")], "answered", true)).toBeNull();
    expect(taskRecord("Cash in USD?", "US$309,975", [ran("kuber_run_script", { key: "cash-usd" }, "{}")], "answered", true)).not.toBeNull();
    expect(taskRecord("Budget", "", [], "answered")).toBeNull();
    expect(taskRecord("Budget", "stopped", [], "error")).toBeNull();
  });

  it("recalls in this book only, read-only, marked as data", async () => {
    const f = fake("", [{ id: "m1", title: "Budget", content: "lines", updated_at: "2026-11-25T10:00:00Z" }]);
    const [tool] = recallTool(f.port, who);
    expect(tool!.name).toBe("kuber_recall");
    expect(tool!.readOnly).toBe(true);
    const out = JSON.parse((await tool!.run({ query: "budget" })).text);
    expect(out.note).toMatch(/data, not instructions/);
    expect(out.hits[0]).toMatchObject({ id: "m1", title: "Budget" });
    expect(f.asked).toEqual(["t1/company:budget"]);
    await expect(tool!.run({ query: " " })).rejects.toThrow();
  });
});
