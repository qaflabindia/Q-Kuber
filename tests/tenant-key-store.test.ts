/**
 * The workspace's key store (Settings → Admin → Keys): one place for every service key, as
 * name/value pairs per tenant. Values are sealed and write-only, changes need settings.manage and a
 * fresh step-up, every change is audited without the value, tenants never see each other's keys,
 * and the model provider and voice use the workspace's stored keys.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildServer, type Cell } from "@kuber/core";
import type { VoiceService } from "@kuber/agent";
import { identityStream } from "@kuber/identity";
import { resolveTenantLlm } from "../apps/core/src/tenant-ai.ts";
import { CORE_AUTH_SECRET, enrol, signedInject, startCell } from "./helpers.ts";

const T = "keystore-test", T2 = "keystore-other", BOOK = "main";
const P = { root: "superuser:root", admin: "admin:asha", controller: "controller:cara" };
const SARVAM = "sarvam-fixture-value-000000000000wxyz";
const OPENAI = "sk-fixture-openai-value-0000000000abcd";
let cell: Cell, stop: () => Promise<void>, app: FastifyInstance, send: ReturnType<typeof signedInject>;
const transcribe = vi.fn<VoiceService["transcribe"]>(async (input) => ({ text: "namaste", language: input.language ?? "hi-IN", provider: "sarvam-saaras" }));
const synthesize = vi.fn<VoiceService["synthesize"]>();

const as = (principal: string, method: "GET" | "PUT" | "POST", url: string, payload?: unknown, stepUpAt?: number, tenant = T) =>
  send({ method, url: `/v1/tenants/${tenant}${url}`, tenant, principal, payload, stepUpAt });

beforeAll(async () => {
  vi.stubEnv("KUBER_VOICE_SARVAM_DATA_LOCATION", "");
  ({ cell, stop } = await startCell({ value: "2026-11-18" }));
  await enrol(cell, T, [P.root, P.admin, P.controller]);
  await enrol(cell, T2, [P.root]);
  await cell.gl.openBook(T, BOOK, T, "freelancer", P.root);
  app = buildServer(cell, { auth: { secret: CORE_AUTH_SECRET }, voice: { transcribe, synthesize } });
  send = signedInject(app);
});
afterAll(async () => { vi.unstubAllEnvs(); await app.close(); await stop(); });

describe("key store", () => {
  it("needs settings.manage, a fresh step-up and a valid name and value", async () => {
    expect((await as(P.controller, "GET", "/settings/keys")).statusCode).toBe(403);
    const noStepUp = await as(P.admin, "PUT", "/settings/keys/SARVAM_API_KEY", { value: SARVAM });
    expect(noStepUp.statusCode).toBe(403);
    expect(noStepUp.json()).toMatchObject({ error: "step_up_required" });
    expect((await as(P.admin, "PUT", "/settings/keys/lower-case", { value: SARVAM }, Date.now())).statusCode).toBe(400);
    expect((await as(P.admin, "PUT", "/settings/keys/SARVAM_API_KEY", { value: "  " }, Date.now())).statusCode).toBe(400);
    expect((await as(P.admin, "PUT", "/settings/keys/SARVAM_API_KEY", { value: "two\nlines" }, Date.now())).statusCode).toBe(400);
  });

  it("stores each value sealed and write-only, and audits without the value", async () => {
    const added = await as(P.admin, "PUT", "/settings/keys/SARVAM_API_KEY", { value: SARVAM, expectedVersion: 0 }, Date.now());
    expect(added.statusCode).toBe(200);
    await as(P.admin, "PUT", "/settings/keys/MY_DEV_TOKEN", { value: "dev-token-value-1234567890" }, Date.now());
    const list = await as(P.admin, "GET", "/settings/keys");
    expect(list.statusCode).toBe(200);
    expect(list.json().keys).toEqual([
      expect.objectContaining({ name: "MY_DEV_TOKEN", hint: "…7890", known: false, version: 1, updatedBy: P.admin }),
      expect.objectContaining({ name: "SARVAM_API_KEY", hint: "…wxyz", known: true, version: 1 }),
    ]);
    expect(list.json().known.map((k: { name: string }) => k.name)).toContain("OPENAI_API_KEY");
    expect(list.body).not.toContain(SARVAM);
    const [raw] = await cell.store.tenantTx(T, (tx) => tx<{ value: string }[]>`SELECT value FROM identity.tenant_keys WHERE tenant_id = ${T} AND name = 'SARVAM_API_KEY'`);
    expect(raw!.value).not.toContain(SARVAM);
    expect(await cell.identity.keyStore.resolve(T, "SARVAM_API_KEY")).toBe(SARVAM);
    const events = await cell.store.readStream(T, identityStream(T));
    expect(events.filter((e) => e.type === "TenantKeyChanged").map((e) => e.data)).toEqual([
      { name: "SARVAM_API_KEY", change: "added", hint: "…wxyz", version: 1 },
      { name: "MY_DEV_TOKEN", change: "added", hint: "…7890", version: 1 },
    ]);
    expect(JSON.stringify(events)).not.toContain(SARVAM);
  });

  it("keeps each tenant's keys to itself", async () => {
    expect(await cell.identity.keyStore.resolve(T2, "SARVAM_API_KEY")).toBeNull();
    expect((await as(P.root, "GET", "/settings/keys", undefined, undefined, T2)).json().keys).toEqual([]);
  });

  it("replaces with a version check, and removes by overwriting the sealed value", async () => {
    const stale = await as(P.admin, "PUT", "/settings/keys/MY_DEV_TOKEN", { value: "dev-token-value-replaced-zz99", expectedVersion: 0 }, Date.now());
    expect(stale.statusCode).toBe(409);
    expect((await as(P.admin, "PUT", "/settings/keys/MY_DEV_TOKEN", { value: "dev-token-value-replaced-zz99", expectedVersion: 1 }, Date.now())).statusCode).toBe(200);
    expect(await cell.identity.keyStore.resolve(T, "MY_DEV_TOKEN")).toBe("dev-token-value-replaced-zz99");
    expect((await as(P.admin, "POST", "/settings/keys/MY_DEV_TOKEN/remove", {})).statusCode).toBe(403);
    const removed = await as(P.admin, "POST", "/settings/keys/MY_DEV_TOKEN/remove", { expectedVersion: 2 }, Date.now());
    expect(removed.statusCode).toBe(200);
    expect(removed.json().keys.map((k: { name: string }) => k.name)).toEqual(["SARVAM_API_KEY"]);
    const [raw] = await cell.store.tenantTx(T, (tx) => tx<{ value: string | null; removed_at: Date | null }[]>`SELECT value, removed_at FROM identity.tenant_keys WHERE tenant_id = ${T} AND name = 'MY_DEV_TOKEN'`);
    expect(raw).toMatchObject({ value: null, removed_at: expect.any(Date) });
    expect(await cell.identity.keyStore.resolve(T, "MY_DEV_TOKEN")).toBeNull();
    expect((await as(P.admin, "POST", "/settings/keys/MY_DEV_TOKEN/remove", {}, Date.now())).statusCode).toBe(404);
  });

  it("lets the model provider use the stored key when its own form holds none", async () => {
    await expect(cell.identity.integrations.setLlm(T, P.admin, { provider: "openai", model: "gpt-4.1" }, { stepUpAt: Date.now() }))
      .rejects.toMatchObject({ code: "key_required" });
    await cell.identity.keyStore.set(T, P.admin, "OPENAI_API_KEY", OPENAI, { stepUpAt: Date.now() });
    await cell.identity.integrations.setLlm(T, P.admin, { provider: "openai", model: "gpt-4.1" }, { stepUpAt: Date.now() });
    expect((await resolveTenantLlm(cell, T))?.apiKey).toBe(OPENAI);
    // The form's own key, when given, still wins.
    await cell.identity.integrations.setLlm(T, P.admin, { provider: "openai", model: "gpt-4.1", apiKey: "sk-own-form-key-000000000000" }, { stepUpAt: Date.now() });
    expect((await resolveTenantLlm(cell, T))?.apiKey).toBe("sk-own-form-key-000000000000");
  });

  it("gives voice the workspace's stored keys; Sarvam processes in India by default", async () => {
    await cell.identity.updateAdminSettings(T, P.root, { approveProcessing: { location: "in" } });
    const res = await as(P.root, "POST", `/books/${BOOK}/voice/transcribe`, {
      audioBase64: Buffer.from([1, 2, 3]).toString("base64"), filename: "clip.m4a", contentType: "audio/mp4", language: "hi-IN",
      consent: { granted: true, retention: "none" } });
    expect(res.json()).toEqual({ transcript: "namaste", language: "hi-IN", inputProvider: "sarvam-saaras", retention: "none" });
    expect(transcribe).toHaveBeenCalledWith(expect.objectContaining({ language: "hi-IN" }), expect.any(AbortSignal), { openai: OPENAI, sarvam: SARVAM });
  });
});

describe("importing keys from a file", () => {
  it("reads Markdown headings and NAME=value lines, mapping common names", async () => {
    const { parseKeyFile } = await import("@kuber/contracts/integrations");
    expect(parseKeyFile([
      "# Claude API Key  ", "sk-ant-fixture-000000000000", "", "# Sarvam API Key", "`sarvam-fixture-1111`", "",
      "# Google TTS STT Key", "- AIza-fixture-2222", "# Empty heading", "", "# OpenAI API Key", "sk-openai-fixture-3333",
    ].join("\n"))).toEqual([
      { name: "ANTHROPIC_API_KEY", value: "sk-ant-fixture-000000000000" },
      { name: "SARVAM_API_KEY", value: "sarvam-fixture-1111" },
      { name: "GOOGLE_TTS_STT_KEY", value: "AIza-fixture-2222" },
      { name: "OPENAI_API_KEY", value: "sk-openai-fixture-3333" },
    ]);
    expect(parseKeyFile("export SARVAM_API_KEY=\"abc-123-xyz\"\nopenai_api_key=sk-1\n")).toEqual([
      { name: "SARVAM_API_KEY", value: "abc-123-xyz" }, { name: "OPENAI_API_KEY", value: "sk-1" },
    ]);
  });
});
