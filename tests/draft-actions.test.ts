import { describe, expect, it } from "vitest";
import { NEVER_DRAFT, draftActions, draftTools, type ApiWriter } from "../apps/core/src/agent/draft-actions.ts";
import type { Cell } from "../apps/core/src/cell.ts";

const who = { tenant: "t1", book: "company", principal: "agent:copilot", onBehalfOf: "superuser:maya" };
const cell = { identity: { authorize: async () => ({}) } } as unknown as Cell;

describe("drafts the agent prepares, listed in plain text (AGT-39)", () => {
  it("reads the actions from draft-actions.md at runtime", () => {
    expect(draftActions().map((a) => a.id)).toEqual(["budget-version", "budget-lines", "budget-submit", "budget-withdraw"]);
  });

  it("drops any listed action that would approve, post or pay", () => {
    const text = "- ok: POST /v1/tenants/{tenant}/books/{book}/budgets/versions — fine\n- bad: POST /v1/tenants/{tenant}/books/{book}/budgets/versions/:id/decide — approve\n- pay: POST /v1/tenants/{tenant}/books/{book}/payments — pay";
    expect(draftActions(text).map((a) => a.id)).toEqual(["ok"]);
    expect(NEVER_DRAFT.test("/v1/tenants/t/books/b/plans/x/commit")).toBe(true);
  });

  it("sends the action as the person, in this workspace and book", async () => {
    const sent: Parameters<ApiWriter>[0][] = [];
    const write: ApiWriter = async (r) => { sent.push(r); return { status: 201, body: JSON.stringify({ versionId: "v1" }) }; };
    const [tool] = draftTools(cell, who, write);
    const r = await tool!.run({ action: "budget-lines", id: "v1", body: { lines: [] } });
    expect(r.isError).toBeFalsy();
    expect(sent[0]).toMatchObject({ tenant: "t1", principal: "superuser:maya", method: "POST", path: "/v1/tenants/t1/books/company/budgets/versions/v1/lines" });
    await expect(tool!.run({ action: "budget-lines", body: {} })).rejects.toThrow(/needs the draft's id/);
    await expect(tool!.run({ action: "budget-decide", body: {} })).rejects.toThrow(/no draft action/);
  });

  it("returns a refusal to the model so it can fix the request", async () => {
    const [tool] = draftTools(cell, who, async () => ({ status: 400, body: JSON.stringify({ message: "fiscalYearFrom is required" }) }));
    const r = await tool!.run({ action: "budget-version", body: {} });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("fiscalYearFrom is required");
  });

  it("offers nothing when the server has no write path", () => {
    expect(draftTools(cell, who, null)).toEqual([]);
  });
});
