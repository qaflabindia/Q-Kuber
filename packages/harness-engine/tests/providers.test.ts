import { test } from "node:test";
import assert from "node:assert/strict";
import { apiProvider, providerGenerator, ProviderError } from "../src/providers.ts";
const files = { "src/example.cjs": "module.exports = x => x" };
const context = { key: "test", project: "test", signal: new AbortController().signal };
const intent = { id: "test", project: "test", outcome: "refactor", contract: "test" };
for (const status of [401, 403, 429, 503]) test(`fallback for provider ${status} records actual model`, async () => {
  const generator = providerGenerator({ model: "openai/test", complete: async () => { throw new ProviderError(status); } },
    { model: "anthropic/test", complete: async () => JSON.stringify({ files }) }, "preserve behavior");
  assert.equal((await generator.propose(context, intent, files, 1)).model, "anthropic/test");
});
test("malformed primary candidate cannot bypass validation through fallback", async () => {
  const generator = providerGenerator({ model: "primary", complete: async () => "invalid" },
    { model: "fallback", complete: async () => { assert.fail("fallback called"); } }, "spec");
  await assert.rejects(generator.propose(context, intent, files, 1), { code: "INVALID_CANDIDATE" });
});
test("cancelled operation cannot invoke fallback", async () => {
  const controller = new AbortController(); controller.abort();
  const generator = providerGenerator({ model: "primary", complete: async () => { throw new ProviderError(503); } },
    { model: "fallback", complete: async () => { assert.fail("fallback called"); } }, "spec");
  await assert.rejects(generator.propose({ ...context, signal: controller.signal }, intent, files, 1));
});
for (const vendor of ["openai", "anthropic"] as const) test(`${vendor} uses official API and bounded output`, async () => {
  const transport = (async (url, options) => {
    assert.equal(new URL(String(url)).hostname, vendor === "openai" ? "api.openai.com" : "api.anthropic.com");
    const body = JSON.parse(String(options?.body)); assert.equal(body.max_tokens, 4096);
    assert.ok(options?.signal instanceof AbortSignal);
    assert.equal(options.signal.aborted, context.signal.aborted);
    return Response.json(vendor === "openai" ? { choices: [{ message: { content: "answer" } }] } : { content: [{ type: "text", text: "answer" }] });
  }) as typeof fetch;
  assert.equal(await apiProvider(vendor, "test", "secret", transport).complete({ system: "spec", input: "source", signal: context.signal }), "answer");
});
