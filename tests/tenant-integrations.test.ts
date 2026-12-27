/**
 * ORG-08 / ORG-09: each workspace's own model provider and message service (Settings → Admin).
 * Keys are sealed and write-only, changes need settings.manage and a fresh step-up, every change and
 * check is audited without the key, calls run on the workspace's own provider, and the platform's
 * environment key serves a workspace only under the explicit fallback.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { FastifyInstance } from "fastify";
import { buildServer, type Cell } from "@kuber/core";
import { identityStream } from "@kuber/identity";
import { checkLlmEndpoint, isPrivateHost, type IntegrationsView } from "@kuber/contracts/integrations";
import { MemoryMailer, type Mailer } from "../apps/core/src/mailer.ts";
import { settleRecoveryMail } from "../apps/core/src/recovery-routes.ts";
import { TenantModels, probeLlm, providerEnvelope, resolveTenantLlm } from "../apps/core/src/tenant-ai.ts";
import { TenantMail } from "../apps/core/src/tenant-mail.ts";
import { MiddlewareReasoner } from "../apps/core/src/copilot/reasoner.ts";
import type { Reasoner } from "../apps/core/src/copilot/reasoner-types.ts";
import { CORE_AUTH_SECRET, enrol, signedInject, startCell, type SignedRequest } from "./helpers.ts";

const T = "integrations-test", T2 = "integrations-other";
const P = { root: "superuser:root", admin: "admin:asha", controller: "controller:cara" };
const KEY = "sk-test-workspace-key-0123456789abcd";
let cell: Cell, stop: () => Promise<void>, app: FastifyInstance, send: ReturnType<typeof signedInject>;
const platformMail = new MemoryMailer();
const calls: { url: string; init?: RequestInit }[] = [];
const fakeFetch = (async (url: string | URL, init?: RequestInit) => {
  calls.push({ url: String(url), init });
  const u = String(url);
  if (u.endsWith("/models")) {
    const auth = new Headers(init?.headers).get("authorization");
    if (auth !== `Bearer ${KEY}`) return new Response(JSON.stringify({ error: { message: `bad key ${auth}` } }), { status: 401 });
    return new Response(JSON.stringify({ data: [{ id: "gpt-4.1" }, { id: "gpt-4.1-mini" }] }), { status: 200 });
  }
  if (u.includes("msg91") && u.endsWith("/otp") && new Headers(init?.headers).get("authkey") === "msg91-refused-key-0000") return new Response(JSON.stringify({ type: "error", message: "invalid template" }), { status: 200 });
  if (u.includes("msg91")) return new Response("{}", { status: 200 });
  return new Response("{}", { status: 404 });
}) as typeof fetch;

const as = (principal: string, method: SignedRequest["method"], url: string, payload?: unknown, stepUpAt?: number, tenant = T) =>
  send({ method, url: `/v1/tenants/${tenant}${url}`, tenant, principal, payload, stepUpAt });
const openai = { provider: "openai", model: "gpt-4.1", apiKey: KEY };

beforeAll(async () => {
  ({ cell, stop } = await startCell({ value: "2026-11-14" }));
  await enrol(cell, T, [P.root, P.admin, P.controller]);
  await enrol(cell, T2, [P.root]);
  app = buildServer(cell, { auth: { secret: CORE_AUTH_SECRET }, mailer: platformMail, publicUrl: "https://kuber.example.com",
    platformPolicy: { llmFallback: false, mailFallback: true }, integrationFetch: fakeFetch, integrationResolve: async () => ["203.0.113.10"] });
  send = signedInject(app);
});
afterAll(async () => { await app.close(); await stop(); });

describe("ORG-08 endpoint rules", () => {
  it("refuses private, local and metadata addresses and fixed-endpoint overrides", () => {
    for (const h of ["localhost", "127.0.0.1", "10.1.2.3", "172.20.0.5", "192.168.1.9", "169.254.169.254", "::1", "fd00::1", "mailpit", "db.internal"]) expect(isPrivateHost(h), h).toBe(true);
    expect(isPrivateHost("api.openai.com")).toBe(false);
    expect(checkLlmEndpoint("openai", "https://evil.example.com/v1", { allowPrivate: false }).ok).toBe(false);
    expect(checkLlmEndpoint("openai", null, { allowPrivate: false })).toEqual({ ok: true, url: "https://api.openai.com/v1" });
    expect(checkLlmEndpoint("openai_compatible", "http://llm.example.com/v1", { allowPrivate: false }).ok).toBe(false);
    expect(checkLlmEndpoint("openai_compatible", "https://10.0.0.4/v1", { allowPrivate: false }).ok).toBe(false);
    expect(checkLlmEndpoint("openai_compatible", "https://user:pw@llm.example.com/v1", { allowPrivate: false }).ok).toBe(false);
    expect(checkLlmEndpoint("openai_compatible", "https://llm.example.com/v1/", { allowPrivate: false })).toEqual({ ok: true, url: "https://llm.example.com/v1" });
    expect(checkLlmEndpoint("ollama", "http://ollama:11434", { allowPrivate: false }).ok).toBe(false);
    expect(checkLlmEndpoint("ollama", "http://ollama:11434", { allowPrivate: true }).ok).toBe(true);
    expect(checkLlmEndpoint("ollama", "http://169.254.169.254", { allowPrivate: true }).ok).toBe(false);
  });
});

describe("ORG-08 model provider", () => {
  it("needs a fresh passkey step-up, and a key for a provider that needs one", async () => {
    await expect(cell.identity.integrations.setLlm(T, P.admin, openai, {})).rejects.toMatchObject({ code: "step_up_required" });
    await expect(cell.identity.integrations.setLlm(T, P.admin, { provider: "openai", model: "gpt-4.1" }, { stepUpAt: Date.now() })).rejects.toMatchObject({ code: "key_required" });
    await expect(cell.identity.integrations.setLlm(T, P.admin, { provider: "nope", model: "x", apiKey: KEY }, { stepUpAt: Date.now() })).rejects.toThrow();
    await expect(cell.identity.integrations.setLlm(T, P.admin, { provider: "openai_compatible", model: "m", baseUrl: "https://192.168.0.2/v1" }, { stepUpAt: Date.now() }))
      .rejects.toMatchObject({ code: "bad_endpoint" });
  });

  it("stores the key sealed and write-only: the view shows only that one is stored and its last four characters", async () => {
    const v = await cell.identity.integrations.setLlm(T, P.admin, openai, { stepUpAt: Date.now(), expectedVersion: 0 });
    expect(v.llm).toMatchObject({ provider: "openai", config: { model: "gpt-4.1", smallModel: null, largeModel: null, baseUrl: null }, hasSecret: true, secretHint: "…abcd", version: 1, updatedBy: P.admin });
    expect(JSON.stringify(v)).not.toContain(KEY);
    const [raw] = await cell.store.tenantTx(T, (tx) => tx<{ secret: string; config: string }[]>`SELECT secret, config FROM identity.integrations WHERE tenant_id = ${T} AND kind = 'llm'`);
    expect(raw!.secret).not.toContain(KEY);
    expect(raw!.config).not.toContain("gpt-4.1");
    expect((await cell.identity.integrations.resolveLlm(T))).toMatchObject({ provider: "openai", apiKey: KEY, baseUrl: "https://api.openai.com/v1" });
    // Another workspace sees nothing of it.
    expect((await cell.identity.integrations.get(T2)).llm).toBeNull();
  });

  it("keeps the stored key when none is entered, refuses a stale version, and drops the key on a provider switch", async () => {
    const v = await cell.identity.integrations.setLlm(T, P.admin, { provider: "openai", model: "gpt-4.1-mini", smallModel: "gpt-4.1-mini", largeModel: "gpt-4.1" }, { stepUpAt: Date.now(), expectedVersion: 1 });
    expect(v.llm).toMatchObject({ hasSecret: true, version: 2, config: { model: "gpt-4.1-mini", smallModel: "gpt-4.1-mini", largeModel: "gpt-4.1" } });
    await expect(cell.identity.integrations.setLlm(T, P.admin, openai, { stepUpAt: Date.now(), expectedVersion: 1 })).rejects.toMatchObject({ code: "version_conflict" });
    await expect(cell.identity.integrations.setLlm(T, P.admin, { provider: "anthropic", model: "claude-sonnet-5" }, { stepUpAt: Date.now() })).rejects.toMatchObject({ code: "key_required" });
    await cell.identity.integrations.setLlm(T, P.admin, openai, { stepUpAt: Date.now(), expectedVersion: 2 });
  });

  it("audits every change with the provider and settings, never the key", async () => {
    const events = await cell.store.readStream(T, identityStream(T));
    const changes = events.filter((e) => e.type === "IntegrationChanged");
    expect(changes.length).toBe(3);
    expect(changes[0]!.data).toMatchObject({ kind: "llm", change: "set", provider: "openai", secretChanged: true, hasSecret: true, version: 1, previous: null });
    expect(changes[1]!.data).toMatchObject({ secretChanged: false, previous: { provider: "openai", config: { model: "gpt-4.1" } } });
    expect(JSON.stringify(events)).not.toContain(KEY);
  });
});

describe("ORG-08/09 integration routes", () => {
  it("is settings.manage: a controller is refused", async () => {
    expect((await as(P.controller, "GET", "/settings/integrations")).statusCode).toBe(403);
    const r = await as(P.admin, "GET", "/settings/integrations");
    expect(r.statusCode, r.body).toBe(200);
    const v = r.json() as IntegrationsView;
    expect(v.effective).toEqual({ llm: "workspace", mail: "platform", otp: "none" });
    expect(v.platform).toMatchObject({ llmFallback: false, mailFallback: true, mailAvailable: true });
    expect(r.body).not.toContain(KEY);
  });

  it("refuses a change without a fresh step-up, accepts one with it", async () => {
    const body = { settings: { provider: "openai", model: "gpt-4.1" }, expectedVersion: 3 };
    expect((await as(P.admin, "PUT", "/settings/integrations/llm", body)).json()).toMatchObject({ error: "step_up_required" });
    const r = await as(P.admin, "PUT", "/settings/integrations/llm", body, Date.now());
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json().llm).toMatchObject({ version: 4, hasSecret: true });
  });

  it("checks the connection by listing models (no tokens), records the outcome, never echoes the provider's body", async () => {
    calls.length = 0;
    const ok = await as(P.admin, "POST", "/settings/integrations/llm/test", {});
    expect(ok.json()).toEqual({ ok: true, detail: "Connected to OpenAI; model gpt-4.1 is available." });
    expect(calls[0]!.url).toBe("https://api.openai.com/v1/models");
    // A wrong key: Q-Kuber's own words, never the provider's body (which here echoes the header).
    await cell.identity.integrations.setLlm(T, P.admin, { ...openai, apiKey: "sk-wrong-key-000000000000" }, { stepUpAt: Date.now() });
    const bad = await as(P.admin, "POST", "/settings/integrations/llm/test", {});
    expect(bad.json().ok).toBe(false);
    expect(bad.body).toContain("refused the key (HTTP 401)");
    expect(bad.body).not.toContain("sk-wrong");
    const v = (await as(P.admin, "GET", "/settings/integrations")).json() as IntegrationsView;
    expect(v.llm!.lastTest).toMatchObject({ ok: false });
    const tested = (await cell.store.readStream(T, identityStream(T))).filter((e) => e.type === "IntegrationTested");
    expect(tested.map((e) => (e.data as { ok: boolean }).ok)).toEqual([true, false]);
    await cell.identity.integrations.setLlm(T, P.admin, openai, { stepUpAt: Date.now() });
  });

  it("refuses to call a public name that resolves to a private address", async () => {
    const inside = buildServer(cell, { auth: { secret: CORE_AUTH_SECRET }, mailer: null, platformPolicy: { llmFallback: false, mailFallback: false },
      integrationFetch: fakeFetch, integrationResolve: async () => ["10.0.0.7"] });
    const r = await signedInject(inside)({ method: "POST", url: `/v1/tenants/${T}/settings/integrations/llm/test`, tenant: T, principal: P.admin, payload: {} });
    expect(r.json()).toMatchObject({ ok: false });
    expect(r.body).toContain("private or local address");
    await inside.close();
  });

  it("removes with a step-up, overwriting the sealed values", async () => {
    const v = await as(P.admin, "POST", "/settings/integrations/llm/remove", {}, Date.now());
    expect(v.statusCode, v.body).toBe(200);
    expect(v.json()).toMatchObject({ llm: null, effective: { llm: "none" } });
    const [raw] = await cell.store.tenantTx(T, (tx) => tx<{ secret: string | null; config: string | null; removed_at: Date | null }[]>`SELECT secret, config, removed_at FROM identity.integrations WHERE tenant_id = ${T} AND kind = 'llm'`);
    expect(raw).toMatchObject({ secret: null, config: null });
    expect(raw!.removed_at).toBeInstanceOf(Date);
    await cell.identity.integrations.setLlm(T, P.admin, openai, { stepUpAt: Date.now() });
  });
});

describe("ORG-09 message service", () => {
  it("validates MSG91 and SMTP settings and refuses a private mail server", async () => {
    await expect(cell.identity.integrations.setMail(T, P.admin, { provider: "msg91", from: "no-reply@acme.in", templateId: "kuber_account" }, { stepUpAt: Date.now() }))
      .rejects.toMatchObject({ code: "key_required" });
    await expect(cell.identity.integrations.setMail(T, P.admin, { provider: "smtp", host: "192.168.1.5", port: 587, security: "starttls", from: "a@acme.in" }, { stepUpAt: Date.now() }))
      .rejects.toMatchObject({ code: "bad_endpoint" });
    const v = await cell.identity.integrations.setMail(T, P.admin, { provider: "smtp", host: "smtp.acme.in", port: 587, security: "starttls", username: "kuber", password: "smtp-secret-pass-1234", from: "no-reply@acme.in" }, { stepUpAt: Date.now() });
    expect(v.mail).toMatchObject({ provider: "smtp", config: { host: "smtp.acme.in", port: 587, username: "kuber" }, hasSecret: true, secretHint: "…1234" });
    expect(JSON.stringify(v)).not.toContain("smtp-secret-pass");
  });

  it("sends a test email through the workspace's MSG91 with its own key and template", async () => {
    await cell.identity.integrations.setMail(T, P.admin, { provider: "msg91", from: "no-reply@acme.in", fromName: "Acme", templateId: "kuber_account", apiKey: "msg91-auth-key-abcdef" }, { stepUpAt: Date.now() });
    calls.length = 0;
    const r = await as(P.admin, "POST", "/settings/integrations/mail/test", { to: "asha@acme.in" });
    expect(r.json()).toMatchObject({ ok: true });
    expect(calls[0]!.url).toContain("api.msg91.com");
    expect(new Headers(calls[0]!.init?.headers).get("authkey")).toBe("msg91-auth-key-abcdef");
    const body = JSON.parse(String(calls[0]!.init?.body));
    expect(body).toMatchObject({ template_id: "kuber_account", domain: "acme.in", from: { email: "no-reply@acme.in", name: "Acme" } });
    expect(body.recipients[0].to[0].email).toBe("asha@acme.in");
  });

  it("routes a workspace's mail to its own service, else the platform's under the fallback, else nowhere", async () => {
    const own = new MemoryMailer(), platform = new MemoryMailer();
    const build = () => own as Mailer;
    const on = new TenantMail({ identity: cell.identity }, { platform, fallback: true, build });
    expect(await on.mailerFor(T)).toBe(own);
    expect(await on.mailerFor(T2)).toBe(platform);
    const off = new TenantMail({ identity: cell.identity }, { platform, fallback: false, build });
    expect(await off.mailerFor(T2)).toBeNull();
    expect(await off.effective(T2)).toBe("none");
  });

  it("reset mail for a workspace without its own service uses the platform's (default fallback)", async () => {
    const r = await send({ method: "POST", url: `/v1/tenants/${T2}/identity/recovery/request`, tenant: T2, principal: null, payload: { email: "nobody@x.in" } });
    expect(r.statusCode, r.body).toBe(202);
    await settleRecoveryMail(app);
  });
});

describe("ORG-08 model calls run on the workspace's own provider", () => {
  const platform: Reasoner = { name: "platform", nextStep: async () => ({ action: "final", draft: "x" }), compose: async () => ({ reply: "x" }) };
  let mw: Server, url: string;
  const seen: Record<string, unknown>[] = [];
  const records: (string | undefined)[] = [];
  beforeAll(async () => {
    mw = createServer((req, res) => {
      let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => {
        seen.push(JSON.parse(b));
        records.push(req.headers["x-kuber-processing-approval"] as string | undefined);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ action: "final", draft: "done", meta: { program: "next_step", artifactId: null, artifactHash: null, model: "openai/gpt-4.1", tokensIn: 1, tokensOut: 1, ms: 1 } }));
      });
    });
    await new Promise<void>((r) => mw.listen(0, "127.0.0.1", r));
    url = `http://127.0.0.1:${(mw.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((r) => mw.close(() => r())));

  it("maps a workspace provider to the middleware's model strings", () => {
    expect(providerEnvelope({ provider: "google", model: "gemini-2.5-flash", smallModel: "gemini-2.5-flash-lite", largeModel: null, baseUrl: "x", apiKey: "k", version: 1 }))
      .toEqual({ model: "gemini/gemini-2.5-flash", api_key: "k", api_base: null, small_model: "gemini/gemini-2.5-flash-lite", large_model: null });
    expect(providerEnvelope({ provider: "ollama", model: "llama3.1", smallModel: null, largeModel: null, baseUrl: "http://ollama:11434/v1", apiKey: null, version: 1 }))
      .toMatchObject({ model: "ollama_chat/llama3.1", api_base: "http://ollama:11434" });
  });

  it("uses nothing without the workspace's processing approval, then its own provider through the middleware", async () => {
    const middleware = new MiddlewareReasoner({ url, secret: "x".repeat(40), processingRecord: "system_owner:ravi:2026-11-01:in", allowPlaintext: true });
    const models = new TenantModels({ identity: cell.identity }, { middleware, platform, policy: { llmFallback: false, mailFallback: true } });
    expect(await models.reasonerFor(T)).toBeNull();
    await cell.identity.updateAdminSettings(T, P.root, { approveProcessing: { location: "in" } });
    const r = await models.reasonerFor(T);
    expect(r).not.toBeNull();
    await r!.nextStep({ turnId: "t", system: { id: "s", version: "1", hash: "h", text: "" }, question: "balance?", history: [], tools: [{ name: "kuber_balance", description: "d", inputSchema: {} }],
      steps: [], context: { tenant: T, book: "b", today: "2026-11-14" }, remaining: 3 });
    const record = `${P.root}:${(await cell.identity.adminSettings(T)).processingApproval!.at.slice(0, 10)}:in`;
    expect(seen.at(-1)!.provider).toEqual({ model: "openai/gpt-4.1", api_key: KEY, api_base: null, small_model: null, large_model: null, processing: record });
    // The call runs under the WORKSPACE's approval, not the operator's record.
    expect(records.at(-1)).toBe(record);
  });

  it("runs a workspace's own provider with no operator record at all (the key that was 'not recognising')", async () => {
    // As main.ts builds it when KUBER_LLM_PROCESSING_APPROVED is unset: the operator's record throws if asked for.
    const middleware = new MiddlewareReasoner({ url, secret: "x".repeat(40), allowPlaintext: true,
      processingRecord: () => { throw new Error("KUBER_LLM_PROCESSING_APPROVED is not set"); } });
    const models = new TenantModels({ identity: cell.identity }, { middleware, platform: null, policy: { llmFallback: false, mailFallback: true } });
    const r = await models.reasonerFor(T);
    expect(r).not.toBeNull();
    await r!.nextStep({ turnId: "t2", system: { id: "s", version: "1", hash: "h", text: "" }, question: "balance?", history: [], tools: [{ name: "kuber_balance", description: "d", inputSchema: {} }],
      steps: [], context: { tenant: T, book: "b", today: "2026-11-14" }, remaining: 3 });
    expect(records.at(-1)).toMatch(new RegExp(`^${P.root}:\\d{4}-\\d{2}-\\d{2}:in$`));
    expect((await models.readiness(T, { ok: true })).code).toBe("ready");
    // The operator can still forbid workspace providers for the whole deployment.
    const off = new TenantModels({ identity: cell.identity }, { middleware, platform: null, policy: { llmFallback: false, mailFallback: true, tenantProviders: false } });
    expect(await off.reasonerFor(T)).toBeNull();
    expect((await off.readiness(T)).code).toBe("deployment_off");
  });

  it("says plainly whether the model is in use, and the one thing to fix when it is not", async () => {
    const middleware = new MiddlewareReasoner({ url, secret: "x".repeat(40), allowPlaintext: true });
    const models = new TenantModels({ identity: cell.identity }, { middleware, platform: null, policy: { llmFallback: false, mailFallback: true } });
    expect(await models.readiness(T2)).toMatchObject({ code: "no_provider", ready: false });
    expect(await models.readiness(T, { ok: false })).toMatchObject({ code: "check_failed", ready: false });
    expect((await models.readiness(T, { ok: true })).message).toContain("OpenAI (gpt-4.1)");
    // No middleware in production and not the direct Anthropic path: saved and approved, still rules only.
    const bare = new TenantModels({ identity: cell.identity }, { middleware: null, platform: null, policy: { llmFallback: false, mailFallback: true }, production: true });
    expect((await bare.readiness(T)).code).toBe("no_runtime");
    // Withdrawn approval: the readiness says so, and the route's view carries it.
    await cell.identity.updateAdminSettings(T, P.root, { approveProcessing: null });
    expect((await models.readiness(T)).code).toBe("needs_approval");
    const v = (await as(P.root, "GET", "/settings/integrations")).json() as IntegrationsView;
    expect(v.llmReadiness?.ready).toBe(false);
    expect(["needs_approval", "check_failed", "no_runtime"]).toContain(v.llmReadiness?.code);
    await cell.identity.updateAdminSettings(T, P.root, { approveProcessing: { location: "in" } });
  });

  it("serves a workspace without a provider from the platform only under the fallback", async () => {
    const off = new TenantModels({ identity: cell.identity }, { middleware: null, platform, policy: { llmFallback: false, mailFallback: true } });
    const on = new TenantModels({ identity: cell.identity }, { middleware: null, platform, policy: { llmFallback: true, mailFallback: true } });
    expect(await off.reasonerFor(T2)).toBeNull();
    expect(await on.reasonerFor(T2)).toBe(platform);
    expect(await on.effective(T2)).toBe("platform");
    expect(await off.effective(T)).toBe("workspace");
  });

  it("classifies on any provider once switched on; documents only on Anthropic", async () => {
    const models = new TenantModels({ identity: cell.identity }, { middleware: null, platform: null, policy: { llmFallback: false, mailFallback: true } });
    expect(await models.classifierFor(T)).toBeUndefined();
    await cell.identity.updateAdminSettings(T, P.root, { llmClassifyEnabled: true, llmDocumentsEnabled: true });
    expect((await models.classifierFor(T))?.name).toBe("openai:gpt-4.1/classify-v1");
    expect(await models.extractorFor(T)).toBeUndefined();
  });

  it("an earlier Anthropic-only key still works until a provider is saved, and saving one removes it", async () => {
    await enrol(cell, "integrations-legacy", [P.root]);
    await cell.identity.updateAdminSettings("integrations-legacy", P.root, { apiKey: "sk-ant-legacy-key-000000", llmModel: "claude-sonnet-5" });
    expect(await resolveTenantLlm(cell, "integrations-legacy")).toMatchObject({ provider: "anthropic", apiKey: "sk-ant-legacy-key-000000", model: "claude-sonnet-5" });
    await cell.identity.integrations.setLlm("integrations-legacy", P.root, openai, { stepUpAt: Date.now() });
    expect((await cell.identity.adminSettings("integrations-legacy")).hasAnthropicApiKey).toBe(false);
    expect((await resolveTenantLlm(cell, "integrations-legacy"))!.provider).toBe("openai");
  });

  it("probe messages: missing model, Anthropic model lookup", async () => {
    expect(await probeLlm({ provider: "openai", model: "gpt-9", baseUrl: "https://api.openai.com/v1", apiKey: KEY }, fakeFetch))
      .toEqual({ ok: false, detail: "Connected to OpenAI, but it does not offer the model gpt-9. Check the model name." });
    const anth = (async (u: string | URL, init?: RequestInit) => new Response("{}", { status: String(u).endsWith("/models/claude-sonnet-5") && new Headers(init?.headers).get("x-api-key") === "k" ? 200 : 404 })) as typeof fetch;
    expect((await probeLlm({ provider: "anthropic", model: "claude-sonnet-5", baseUrl: "https://api.anthropic.com/v1", apiKey: "k" }, anth)).ok).toBe(true);
    expect((await probeLlm({ provider: "anthropic", model: "claude-x", baseUrl: "https://api.anthropic.com/v1", apiKey: "k" }, anth)).detail).toContain("HTTP 404");
  });
});

describe("ORG-11 OTP service (SMS one-time codes)", () => {
  const OTP_KEY = "msg91-otp-auth-key-123456789";
  const settings = { provider: "msg91", templateId: "64f0c1a2b3", codeLength: 6, expiryMinutes: 10, apiKey: OTP_KEY };
  const lastOtp = () => JSON.parse(String(calls.filter((c) => c.url.endsWith("/otp")).at(-1)!.init!.body)) as { otp: string; mobile: string; template_id: string; otp_expiry: number };

  it("needs settings.manage and a fresh step-up; the auth key is sealed and write-only", async () => {
    expect((await as(P.controller, "PUT", "/settings/integrations/otp", { settings }, Date.now())).statusCode).toBe(403);
    expect((await as(P.root, "PUT", "/settings/integrations/otp", { settings })).statusCode).toBe(403);
    expect((await as(P.root, "PUT", "/settings/integrations/otp", { settings: { ...settings, apiKey: undefined } }, Date.now())).statusCode).toBe(400);
    const r = await as(P.root, "PUT", "/settings/integrations/otp", { settings, expectedVersion: 0 }, Date.now());
    expect(r.statusCode).toBe(200);
    expect(r.body).not.toContain(OTP_KEY);
    const v = r.json() as IntegrationsView;
    expect(v.otp).toMatchObject({ provider: "msg91", hasSecret: true, secretHint: "…6789", config: { templateId: "64f0c1a2b3", codeLength: 6, expiryMinutes: 10 } });
    expect(v.effective.otp).toBe("workspace");
    const events = await cell.store.readStream(T, identityStream(T));
    const changed = events.filter((e) => e.type === "IntegrationChanged" && (e.data as { kind: string }).kind === "otp");
    expect(changed.length).toBe(1);
    expect(JSON.stringify(changed)).not.toContain(OTP_KEY);
  });

  it("sends a code through the workspace's MSG91 and confirms it once; wrong codes and bad numbers are refused", async () => {
    expect((await as(P.root, "POST", "/settings/integrations/otp/test", { mobile: "12345" })).statusCode).toBe(400);
    const sent = await as(P.root, "POST", "/settings/integrations/otp/test", { mobile: "98765 43210" });
    expect(sent.statusCode).toBe(200);
    expect(sent.json()).toMatchObject({ ok: true, mobile: "+919876543210" });
    const msg = lastOtp();
    expect(msg).toMatchObject({ mobile: "919876543210", template_id: "64f0c1a2b3", otp_expiry: 10 });
    expect(msg.otp).toMatch(/^\d{6}$/);
    expect(new Headers(calls.filter((c) => c.url.endsWith("/otp")).at(-1)!.init!.headers).get("authkey")).toBe(OTP_KEY);
    // A second send within half a minute is refused (no SMS flood from the test button).
    expect((await as(P.root, "POST", "/settings/integrations/otp/test", { mobile: "+91 98765 43210" })).statusCode).toBe(400);
    const wrong = msg.otp === "000000" ? "111111" : "000000";
    expect((await as(P.root, "POST", "/settings/integrations/otp/verify", { mobile: "+919876543210", code: wrong })).json()).toMatchObject({ ok: false });
    expect((await as(P.root, "POST", "/settings/integrations/otp/verify", { mobile: "+919876543210", code: msg.otp })).json()).toMatchObject({ ok: true });
    // Used once only.
    expect((await as(P.root, "POST", "/settings/integrations/otp/verify", { mobile: "+919876543210", code: msg.otp })).json()).toMatchObject({ ok: false });
    const v = (await as(P.root, "GET", "/settings/integrations")).json() as IntegrationsView;
    expect(v.otp?.lastTest).toMatchObject({ ok: false });   // the reuse above is the last outcome recorded
    const events = await cell.store.readStream(T, identityStream(T));
    expect(events.some((e) => e.type === "IntegrationTested" && (e.data as { kind: string; ok: boolean }).kind === "otp" && (e.data as { ok: boolean }).ok)).toBe(true);
    // The code itself is never recorded.
    expect(JSON.stringify(events.filter((e) => e.type === "IntegrationTested"))).not.toContain(msg.otp);
  });

  it("reports MSG91's refusal in Q-Kuber's own words, and records the failed check", async () => {
    await as(P.root, "PUT", "/settings/integrations/otp", { settings: { ...settings, apiKey: "msg91-refused-key-0000" } }, Date.now());
    const r = await as(P.root, "POST", "/settings/integrations/otp/test", { mobile: "+44 7700 900123" });
    expect(r.json()).toMatchObject({ ok: false, error: "refused" });
    expect(r.body).not.toContain("invalid template");
    expect(((await as(P.root, "GET", "/settings/integrations")).json() as IntegrationsView).otp?.lastTest?.ok).toBe(false);
  });

  it("removes with a step-up", async () => {
    const v = (await as(P.root, "GET", "/settings/integrations")).json() as IntegrationsView;
    expect((await as(P.root, "POST", "/settings/integrations/otp/remove", { expectedVersion: v.otp!.version }, Date.now())).statusCode).toBe(200);
    expect(await cell.identity.integrations.resolveOtp(T)).toBeNull();
    expect((await as(P.root, "POST", "/settings/integrations/otp/test", { mobile: "+919876543210" })).statusCode).toBe(409);
  });
});
