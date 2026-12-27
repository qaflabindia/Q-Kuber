import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { categoryAccount } from "../modules/agent/src/classify.ts";

// JSON is a subset of YAML: other language runners can use their ordinary YAML parser.
const fixture = JSON.parse(readFileSync(new URL("../capabilities/core/classification/tests.yaml", import.meta.url), "utf8")) as {
  version: string; capability: string; expected_case_count: number;
  cases: { id: string; operation: string;
    input: { narration: string; direction: "in" | "out"; chart: { accountId: string; name: string; nature: string }[] };
    output: ReturnType<typeof categoryAccount> }[];
};

describe("core classification portable contract", () => {
  it("executes the complete pinned fixture set with unique case IDs", () => {
    expect(fixture.version).toBe("0.1.0");
    expect(fixture.capability).toBe("core.classification.category_account");
    expect(fixture.cases).toHaveLength(fixture.expected_case_count);
    expect(fixture.cases).toHaveLength(8);
    expect(new Set(fixture.cases.map((c) => c.id)).size).toBe(fixture.cases.length);
  });

  for (const c of fixture.cases) it(c.id, () => {
    expect(c.operation).toBe("category_account");
    const before = JSON.stringify(c.input);
    expect(categoryAccount(c.input.narration, c.input.direction, c.input.chart)).toEqual(c.output);
    expect(JSON.stringify(c.input)).toBe(before);
  });
});
