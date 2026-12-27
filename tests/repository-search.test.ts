import { describe, expect, it } from "vitest";
import { repositoryInspect } from "../apps/core/src/capabilities/repository.js";

const cell = { identity: { authorize: async () => ({ role: "superuser" }) }, instanceOperators: [{ tenant: "t", principal: "p" }], instanceClient: {} } as never;

describe("the development agent searches Q-Kuber's own source", () => {
  it("finds the existing Excel writer by text, within the approved scope", async () => {
    const r = await repositoryInspect(cell, "t", "p", { query: "export function workbook" }) as { matches: { path: string; line: number }[]; filesWithMatches: number };
    expect(r.matches.map((m) => m.path)).toContain("apps/web/src/lib/xlsx.ts");
    expect(r.filesWithMatches).toBeGreaterThan(0);
  });
  it("narrows a search to a folder; searches the test suites but never the oracles or secrets", async () => {
    const r = await repositoryInspect(cell, "t", "p", { query: "describe(", path: "apps/core/src" }) as { matches: { path: string }[] };
    expect(r.matches.every((m) => m.path.startsWith("apps/core/src/"))).toBe(true);
    // Since 10 Dec 2026 the top-level test suites are in scope (laksh), so this file finds itself; nothing else does.
    const all = await repositoryInspect(cell, "t", "p", { query: "the development agent searches Q-Kuber's own source" }) as { matches: { path: string }[] };
    expect([...new Set(all.matches.map((m) => m.path))]).toEqual(["tests/repository-search.test.ts"]);
    const oracle = await repositoryInspect(cell, "t", "p", { query: "Independent synthetic oracle" }) as { matches: { path: string }[] };
    expect(oracle.matches.filter((m) => m.path !== "tests/repository-search.test.ts")).toEqual([]);
  });
  it("reads the model middleware's Python source, but not its tests", async () => {
    const r = await repositoryInspect(cell, "t", "p", { query: "def admit(" }) as { matches: { path: string }[] };
    expect(r.matches.map((m) => m.path)).toContain("services/agent-mw/agentmw/limits.py");
    const t = await repositoryInspect(cell, "t", "p", { query: "def test_daily_token_budget" }) as { matches: { path: string }[] };
    expect(t.matches.filter((m) => m.path.startsWith("services/"))).toEqual([]);   // the middleware's own tests stay out
  });
  it("refuses a person who is not the bound instance operator", async () => {
    await expect(repositoryInspect(cell, "t", "someone-else", { query: "x" })).rejects.toThrow();
  });
});

import { sourceFiles } from "../apps/core/src/capabilities/repository.js";
describe("a sandbox working copy of Q-Kuber's source", () => {
  it("collects named files and folders at repository paths with the root manifests, and test suites only by name", () => {
    const { files } = sourceFiles(["modules/tax/src", "apps/core/src/agent-tools.ts"]);
    const paths = files.map((f) => f.path);
    expect(paths).toContain("apps/core/src/agent-tools.ts");
    expect(paths.some((p) => p.startsWith("modules/tax/src/"))).toBe(true);
    expect(paths).toContain("package.json");
    expect(paths.some((p) => p.startsWith("tests/"))).toBe(false);
    expect(sourceFiles(["tests/roles.test.ts", "tests/helpers.ts"]).files.map((f) => f.path)).toEqual(expect.arrayContaining(["tests/roles.test.ts", "tests/helpers.ts"]));
    expect(() => sourceFiles(["tests/centres-pipeline.test.ts"])).toThrow(/Nothing in the approved source scope/);
    expect(() => sourceFiles(["tests/fixtures"])).toThrow(/Nothing in the approved source scope/);
    expect(() => sourceFiles(["apps", "modules"])).toThrow(/narrower/);
  });
});
