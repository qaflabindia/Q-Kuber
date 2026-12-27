import { defineConfig } from "vitest/config";
export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    globalSetup: ["tests/global-setup.ts"],
    testTimeout: 30000,
    hookTimeout: 30000,
    fileParallelism: false,
    coverage: {
      provider: "v8",
      // The deterministic rules engine: the policy engine, the classifier's rule/history/merchant
      // order and the copilot's rule-based intent router. Gate: 90% lines, statements, functions and branches.
      include: ["modules/policy/src/**", "modules/agent/src/classify.ts", "modules/agent/src/words.ts",
        "modules/agent/src/suspense.ts", "modules/agent/src/settlement.ts", "apps/core/src/copilot/router.ts"],
      reporter: ["text", "json-summary"],
      thresholds: { lines: 90, statements: 90, functions: 90, branches: 90 },
    },
  }
});
