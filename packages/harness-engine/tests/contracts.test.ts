import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { advanceChange, eligibleRelease } from "../src/contracts.ts";
const suite = JSON.parse(readFileSync(new URL("../capabilities/sdlc/tests.yaml", import.meta.url), "utf8"));
test("portable contract: fixture count, identity and unique IDs", () => {
  assert.equal(suite.capability, "platform.sdlc");
  assert.equal(suite.version, "0.1.0");
  assert.equal(suite.cases.length, suite.expected_case_count);
  assert.equal(new Set(suite.cases.map((c: {id: string}) => c.id)).size, suite.cases.length);
});
for (const c of suite.cases) test(c.id, () => {
  const run = () => c.operation === "advance_change" ? advanceChange(c.input) : c.operation === "eligible_release" ? eligibleRelease(c.input) : assert.fail("Unknown fixture operation");
  if (c.error) assert.throws(run, { code: c.error.code });
  else assert.deepEqual(run(), c.output);
});
test("protected check policy cannot be empty or duplicate", () => {
  assert.throws(() => eligibleRelease({ tree: "t", required: [], checks: [] }), { code: "INVALID_INPUT" });
  assert.throws(() => eligibleRelease({ tree: "t", required: ["a", "a"], checks: [] }), { code: "INVALID_INPUT" });
});
