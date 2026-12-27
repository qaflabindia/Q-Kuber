/**
 * Admin settings (Settings → Admin): the workspace's own AI integration configuration, brought out
 * of environment variables and into the tenant (identity.settings) — settings.manage, not
 * authority.manage; the key is sealed and never read back; a tenant's own settings override the
 * deployment's env-configured default (document-extractor.ts/llm-classifier.ts's resolver
 * functions), never replace the only path to one.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import type { Cell } from "@kuber/core";
import { buildServer, classifierResolver, documentExtractorResolver } from "@kuber/core";
import { uuid } from "@kuber/contracts";
import { CORE_AUTH_SECRET, enrol, signedInject, startCell, type SignedRequest } from "./helpers.ts";

let cell: Cell, stop: () => Promise<void>, app: FastifyInstance;
const T = "admin-settings-test";
const P = { root: "superuser:root", admin: "admin:asha", controller: "controller:cara" };

let send: ReturnType<typeof signedInject>;
const as = (principal: string, method: SignedRequest["method"], url: string, payload?: unknown, stepUpAt?: number) =>
  send({ method, url, tenant: T, principal, payload, stepUpAt });

beforeAll(async () => {
  ({ cell, stop } = await startCell({ value: "2026-09-29" }));
  await enrol(cell, T, [P.root, P.admin, P.controller]);
  app = buildServer(cell, { auth: { secret: CORE_AUTH_SECRET } });
  send = signedInject(app);
});
afterAll(async () => { await app.close(); await stop(); });

describe("admin settings (service, direct)", () => {
  it("defaults to nothing configured, and never had a key even before one is set", async () => {
    const s = await cell.identity.adminSettings(T);
    expect(s).toEqual({ hasAnthropicApiKey: false, llmDocumentsEnabled: false, llmClassifyEnabled: false, llmModel: null, allowPostedTransactionEdits: false, processingApproval: null, agentTokensPerDay: null, agentStallRounds: null, developmentUsesProvider: false });
    expect(await cell.identity.resolveAdminSecrets(T)).toBeNull();
  });

  it("stores the key sealed, never returns it, and only ever reports whether one is configured", async () => {
    const updated = await cell.identity.updateAdminSettings(T, P.root, { apiKey: "sk-ant-test-key-123", llmDocumentsEnabled: true, llmModel: "claude-sonnet-5" });
    expect(updated.hasAnthropicApiKey).toBe(true);
    expect(updated.llmDocumentsEnabled).toBe(true);
    expect(updated.llmModel).toBe("claude-sonnet-5");
    expect(JSON.stringify(updated)).not.toContain("sk-ant-test-key-123");
  });

  it("leaves the key unchanged when not given, clears it with null, and keeps other fields independent", async () => {
    const before = await cell.identity.adminSettings(T);
    expect(before.hasAnthropicApiKey).toBe(true);
    const unchanged = await cell.identity.updateAdminSettings(T, P.root, { llmClassifyEnabled: true });
    expect(unchanged.hasAnthropicApiKey).toBe(true);          // untouched
    expect(unchanged.llmClassifyEnabled).toBe(true);
    expect(unchanged.llmDocumentsEnabled).toBe(true);          // untouched from the previous call
    const cleared = await cell.identity.updateAdminSettings(T, P.root, { apiKey: null });
    expect(cleared.hasAnthropicApiKey).toBe(false);
    expect(cleared.llmDocumentsEnabled).toBe(true);            // toggles are independent of the key
    expect(await cell.identity.resolveAdminSecrets(T)).toBeNull();
  });

  it("processing approval: stamps the caller and date, rejects a bad location, and can be withdrawn", async () => {
    await expect(cell.identity.updateAdminSettings(T, P.root, { approveProcessing: { location: "not-a-location!" } })).rejects.toThrow(/data location/);
    const approved = await cell.identity.updateAdminSettings(T, P.root, { approveProcessing: { location: "IN" } });
    expect(approved.processingApproval).toEqual({ by: P.root, location: "in", at: expect.any(String) });
    // A later unrelated update leaves the approval as it was (undefined: unchanged).
    const untouched = await cell.identity.updateAdminSettings(T, P.root, { llmModel: "claude-opus-5-5" });
    expect(untouched.processingApproval).toEqual(approved.processingApproval);
    const withdrawn = await cell.identity.updateAdminSettings(T, P.root, { approveProcessing: null });
    expect(withdrawn.processingApproval).toBeNull();
  });

  it("resolveAdminSecrets decrypts the key for provider construction, and only when one is set", async () => {
    await cell.identity.updateAdminSettings(T, P.root, { apiKey: "sk-ant-second-key", llmModel: "claude-haiku-4-5-20251001" });
    const s = await cell.identity.resolveAdminSecrets(T);
    expect(s).toMatchObject({ apiKey: "sk-ant-second-key", model: "claude-haiku-4-5-20251001" });
  });

  it("the extractor and classifier resolvers are off without documents/classify enabled AND an approval, even with a key", async () => {
    await cell.identity.updateAdminSettings(T, P.root, { apiKey: "sk-ant-third-key", llmDocumentsEnabled: false, llmClassifyEnabled: false, approveProcessing: null });
    const extractorFor = documentExtractorResolver((t) => cell.identity.resolveAdminSecrets(t));
    const classifierFor = classifierResolver((t) => cell.identity.resolveAdminSecrets(t));
    expect(await extractorFor(T)).toBeUndefined();
    expect(await classifierFor(T)).toBeUndefined();
    await cell.identity.updateAdminSettings(T, P.root, { llmDocumentsEnabled: true, llmClassifyEnabled: true, approveProcessing: { location: "in" } });
    expect(await extractorFor(T)).toBeDefined();
    expect(await classifierFor(T)).toBeDefined();
    // A tenant with nothing configured resolves to undefined, not an error.
    const other = "admin-settings-test-other";
    await enrol(cell, other, [P.root]);
    expect(await extractorFor(other)).toBeUndefined();
  });
});

describe("admin settings (HTTP)", () => {
  it("settings.manage only: an admin may read and write, a controller may not", async () => {
    expect((await as(P.admin, "GET", `/v1/tenants/${T}/settings/admin`)).statusCode).toBe(200);
    expect((await as(P.controller, "GET", `/v1/tenants/${T}/settings/admin`)).statusCode).toBe(403);
    expect((await as(P.admin, "PUT", `/v1/tenants/${T}/settings/admin`, { llmModel: "claude-sonnet-5" })).statusCode).toBe(200);
    expect((await as(P.controller, "PUT", `/v1/tenants/${T}/settings/admin`, { llmModel: "x" })).statusCode).toBe(403);
  });

  it("never accepts the key in a GET response, whoever asks", async () => {
    const r = await as(P.admin, "GET", `/v1/tenants/${T}/settings/admin`);
    const text = JSON.stringify(r.json());
    expect(text).not.toMatch(/sk-ant-/);
    expect(text).toContain("hasAnthropicApiKey");
  });

  it("controls posted transaction editing without making the ledger mutable", async () => {
    await cell.gl.openBook(T, "edit-book", "edit-company", "company", P.root);
    const originalId = uuid();
    await cell.gl.execute(T, "edit-book", { kind: "PostJournal", journalId: originalId, txnDate: "2026-09-29", narration: "Original",
      lines: [{ accountId: "BIZEXP", amount: "100", dimensions: {} }, { accountId: "BANK", amount: "-100", dimensions: {} }] }, { principal: P.controller });

    const locked = await as(P.controller, "POST", `/v1/tenants/${T}/books/edit-book/journals/${originalId}/edit`, { narration: "Changed", reason: "Correct source description" });
    expect(locked.statusCode).toBe(403);
    expect(locked.json()).toMatchObject({ error: "posted_editing_disabled" });
    expect((await as(P.admin, "POST", `/v1/tenants/${T}/books/edit-book/journals/${originalId}/edit`, { reason: "Admin cannot edit finance" })).statusCode).toBe(403);

    const enabled = await as(P.admin, "PUT", `/v1/tenants/${T}/settings/admin`, { allowPostedTransactionEdits: true });
    expect(enabled.statusCode).toBe(200);
    expect(enabled.json().allowPostedTransactionEdits).toBe(true);
    const editBody = { commandId: "edit-command-1", narration: "Corrected source description", reason: "Source document had a typo" };
    const edited = await as(P.controller, "POST", `/v1/tenants/${T}/books/edit-book/journals/${originalId}/edit`, editBody);
    expect(edited.statusCode).toBe(202);
    const ids = edited.json();
    expect(ids.replacementJournalId).toEqual(expect.any(String));
    const replay = await as(P.controller, "POST", `/v1/tenants/${T}/books/edit-book/journals/${originalId}/edit`, editBody);
    expect(replay.statusCode).toBe(202);
    expect(replay.headers["idempotent-replayed"]).toBe("true");
    expect(replay.json()).toEqual(ids);
    const state = await cell.gl.state(T, "edit-book");
    expect(state.journals.get(originalId)).toMatchObject({ narration: "Original", reversedBy: ids.reversalJournalId });
    expect(state.journals.get(ids.replacementJournalId)).toMatchObject({ narration: "Corrected source description" });
    expect((await cell.store.readEvents({ tenantId: T, types: ["JournalEdited"] })).at(-1)?.data).toMatchObject({ journalId: originalId, replacementJournalId: ids.replacementJournalId, reason: "Source document had a typo" });
  });
});

describe("paired devices, workspace-wide (admin settings page)", () => {
  it("members.read lists every device; a controller may not revoke another member's, only their own", async () => {
    const inv = await cell.identity.invite(T, P.root, { role: "staff", displayName: "Field phone" });
    const { deviceId } = await cell.identity.pairDevice(T, { code: inv.token, publicKey: Buffer.concat([Buffer.from([4]), Buffer.alloc(64)]), deviceName: "iPhone" });
    const r = await as(P.admin, "GET", `/v1/tenants/${T}/devices`);
    expect(r.statusCode).toBe(200);
    expect(r.json().find((d: { deviceId: string }) => d.deviceId === deviceId)).toMatchObject({ name: "iPhone" });
    // A controller (no members.manage) may not revoke someone else's device.
    expect((await as(P.controller, "POST", `/v1/tenants/${T}/devices/${deviceId}/revoke`)).statusCode).toBe(404);
    // An admin (members.manage) may.
    expect((await as(P.admin, "POST", `/v1/tenants/${T}/devices/${deviceId}/revoke`)).statusCode).toBe(204);
  });
});
