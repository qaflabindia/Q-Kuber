/**
 * F17: connector credentials are tenant-bound and access is default-deny. Configuration is keyed
 * by tenant; secrets are sealed per tenant and set by a person (System Owner) with an exact
 * endpoint, books, tool allow-list, approved model location and expiry; they are resolved again at
 * every call so revocation, expiry and rotation bite immediately; and one tenant can neither
 * enumerate nor call another's connectors.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import postgres from "postgres";
import type { Cell } from "@kuber/core";
import { ConnectorCredentialInput, ConnectorEndpoint } from "@kuber/contracts";
import { ExternalTools, parseServers } from "../apps/core/src/copilot/external.ts";
import { enrol, startCell } from "./helpers.ts";

const A = "conn-a", B = "conn-b", BOOK = "main";
const P = { root: "superuser:root", sam: "system_owner:sam", cara: "controller:cara", otto: "superuser:otto" };
const URL_A = "https://mcp.bank-a.example.com/mcp";
const SECRET_A = "Bearer sk-live-tenant-a-secret-0001";
let cell: Cell, stop: () => Promise<void>, owner: postgres.Sql;
const future = () => new Date(Date.now() + 7 * 86_400_000).toISOString();
const input = (o: Record<string, unknown> = {}) => ({ endpoint: URL_A, headers: { authorization: SECRET_A }, books: [BOOK], allow: ["list_transactions"], modelLocation: "in", expiresAt: future(), ...o });
const scope = (o: Partial<{ endpoint: string; book: string; modelLocation: string }> = {}) => ({ endpoint: new URL(URL_A).href, book: BOOK, modelLocation: "in", ...o });

beforeAll(async () => {
  const f = await startCell({ value: "2026-10-05" });
  ({ cell, stop } = f);
  owner = postgres(f.db.ownerUrl, { max: 2, onnotice: () => undefined });
  await enrol(cell, A, [P.root, P.sam, P.cara]);
  await enrol(cell, B, [P.otto]);
});
afterAll(async () => { await owner.end(); await stop(); });
afterEach(() => { vi.unstubAllGlobals(); });

describe("configuration", () => {
  const server = { name: "bank", url: URL_A, credential: "bank", allow: ["list_transactions"] };
  it("accepts only the tenant-keyed form", () => {
    const m = parseServers(JSON.stringify({ [A]: [server] }));
    expect(m.get(A)).toEqual([{ ...server, url: new URL(URL_A).href }]);
    expect(m.get(B)).toBeUndefined();
    expect(parseServers(undefined).size).toBe(0);
    expect(() => parseServers(JSON.stringify([server]))).toThrow(/keyed by tenant/);
    expect(() => parseServers("5")).toThrow(/keyed by tenant/);
    expect(() => parseServers(JSON.stringify({ "bad tenant!": [server] }))).toThrow(/invalid MCP tenant key/);
    expect(() => parseServers(JSON.stringify({ [A]: [server, server] }))).toThrow(/duplicate/);
  });
  it("refuses plaintext headers, unknown fields and a missing credential name", () => {
    expect(() => parseServers(JSON.stringify({ [A]: [{ ...server, headers: { authorization: "x" } }] }))).toThrow();
    expect(() => parseServers(JSON.stringify({ [A]: [{ name: "bank", url: URL_A }] }))).toThrow();
    expect(parseServers(JSON.stringify({ [A]: [{ name: "bank", url: URL_A, credential: "bank" }] })).get(A)![0]!.allow).toEqual([]);   // no allow-list: no tools
  });
  it("only exact HTTPS DNS endpoints without userinfo, query or local addresses", () => {
    for (const bad of ["http://mcp.example.com/mcp", "https://localhost/mcp", "https://127.0.0.1/mcp", "https://10.0.0.5/mcp", "https://[::1]/mcp",
      "https://user:pw@mcp.example.com/mcp", "https://mcp.example.com/mcp?x=1", "https://mcp.example.com/mcp#f", "https://intranet/mcp", "https://svc.internal/mcp", "ftp://mcp.example.com"]) {
      expect(ConnectorEndpoint.safeParse(bad).success, bad).toBe(false);
    }
    expect(ConnectorEndpoint.safeParse("https://mcp.example.com/mcp").success).toBe(true);
  });
  it("a credential may carry only authentication headers, with scope, allow-list and expiry", () => {
    expect(ConnectorCredentialInput.safeParse(input()).success).toBe(true);
    for (const bad of [{ headers: { host: "evil.example" } }, { headers: {} }, { headers: { authorization: "a\r\nx-evil: 1" } }, { books: [] }, { allow: [] },
      { allow: ["Bad-Tool"] }, { modelLocation: "Anywhere!" }, { expiresAt: "tomorrow" }, { extra: 1 }]) {
      expect(ConnectorCredentialInput.safeParse(input(bad)).success, JSON.stringify(bad)).toBe(false);
    }
  });
});

describe("credential lifecycle", () => {
  it("only a person who holds agent.system can set one: not an agent, a service, a controller or a stranger", async () => {
    for (const who of ["agent:copilot", "agent:policy", "system:scheduler", "service:bot"]) await expect(cell.identity.setConnectorCredential(A, who, "bank", input() as never), who).rejects.toThrow(/not a person/);
    await expect(cell.identity.setConnectorCredential(A, P.cara, "bank", input() as never)).rejects.toThrow(/may not|forbidden/i);
    await expect(cell.identity.setConnectorCredential(A, P.otto, "bank", input() as never)).rejects.toThrow();     // member of another tenant
    expect(await cell.identity.resolveConnectorCredential(A, "bank", scope())).toBeNull();
  });
  it("a past expiry or an invalid id is refused", async () => {
    await expect(cell.identity.setConnectorCredential(A, P.sam, "bank", input({ expiresAt: new Date(Date.now() - 1000).toISOString() }) as never)).rejects.toThrow(/future/);
    await expect(cell.identity.setConnectorCredential(A, P.sam, "Bad Id", input() as never)).rejects.toThrow();
  });
  it("stores the secret sealed, never in plaintext, and the audit event carries no secret", async () => {
    await cell.identity.setConnectorCredential(A, P.sam, "bank", input() as never);
    const [row] = await owner<{ headers: string; endpoint: string; version: number }[]>`SELECT headers, endpoint, version FROM identity.connector_credentials WHERE tenant_id = ${A}`;
    expect(row!.headers).toMatch(/^kb1\./);
    expect(row!.headers).not.toContain("sk-live");
    expect(JSON.stringify(await owner`SELECT * FROM identity.connector_credentials`)).not.toContain("sk-live");
    const evs = await cell.store.readEvents({ tenantId: A, types: ["ConnectorCredentialChanged"] });
    expect(evs).toHaveLength(1);
    expect(JSON.stringify(evs[0]!.data)).not.toContain("sk-live");
    expect(evs[0]!.data).toMatchObject({ credentialId: "bank", version: 1, revoked: false, allow: ["list_transactions"], modelLocation: "in" });
    expect(evs[0]!.meta.principal).toBe(P.sam);
    const listed = await cell.identity.connectorCredentials(A, P.sam);
    expect(JSON.stringify(listed)).not.toContain("sk-live");
    expect(listed[0]).toMatchObject({ credential_id: "bank", has_credential: true, version: 1 });
  });
  it("resolves only for the exact endpoint, book, model location and tool set; each mismatch is default-deny", async () => {
    expect(await cell.identity.resolveConnectorCredential(A, "bank", scope())).toEqual({ headers: { authorization: SECRET_A }, allow: ["list_transactions"] });
    for (const bad of [{ endpoint: "https://mcp.bank-a.example.com/other" }, { endpoint: "https://evil.example.com/mcp" }, { book: "other" }, { modelLocation: "us" }]) {
      expect(await cell.identity.resolveConnectorCredential(A, "bank", scope(bad)), JSON.stringify(bad)).toBeNull();
    }
    expect(await cell.identity.resolveConnectorCredential(A, "unknown", scope())).toBeNull();
    expect(await cell.identity.resolveConnectorCredential(A, "BAD ID", scope())).toBeNull();
  });
  it("is tenant-bound: another tenant cannot resolve it, even with the same id and an identical scope", async () => {
    expect(await cell.identity.resolveConnectorCredential(B, "bank", scope())).toBeNull();
    await cell.identity.setConnectorCredential(B, P.otto, "bank", input({ headers: { "x-api-key": "tenant-b-key" }, allow: ["get_balance"] }) as never);
    expect(await cell.identity.resolveConnectorCredential(B, "bank", scope())).toEqual({ headers: { "x-api-key": "tenant-b-key" }, allow: ["get_balance"] });
    expect(await cell.identity.resolveConnectorCredential(A, "bank", scope())).toMatchObject({ allow: ["list_transactions"] });   // untouched
    // sealed under its own tenant's key: swapping the stored ciphertext between tenants does not open
    const [a] = await owner<{ headers: string }[]>`SELECT headers FROM identity.connector_credentials WHERE tenant_id = ${A}`;
    const [b] = await owner<{ headers: string }[]>`SELECT headers FROM identity.connector_credentials WHERE tenant_id = ${B}`;
    await owner`UPDATE identity.connector_credentials SET headers = ${a!.headers} WHERE tenant_id = ${B}`;
    try { expect(await cell.identity.resolveConnectorCredential(B, "bank", scope())).toBeNull(); }
    finally { await owner`UPDATE identity.connector_credentials SET headers = ${b!.headers} WHERE tenant_id = ${B}`; }
    expect(await cell.identity.resolveConnectorCredential(B, "bank", scope())).not.toBeNull();
  });
  it("is isolated by row-level security: tenant B's session sees none of A's rows", async () => {
    const rows = await cell.store.tenantTx(B, (tx) => tx<{ tenant_id: string }[]>`SELECT tenant_id FROM identity.connector_credentials`);
    expect(new Set(rows.map((r) => r.tenant_id))).toEqual(new Set([B]));
  });
  it("rotation takes effect on the next resolution and bumps the version; the old secret stops working", async () => {
    await cell.identity.setConnectorCredential(A, P.sam, "bank", input({ headers: { authorization: "Bearer rotated" }, allow: ["list_transactions", "get_balance"] }) as never);
    expect(await cell.identity.resolveConnectorCredential(A, "bank", scope())).toEqual({ headers: { authorization: "Bearer rotated" }, allow: ["list_transactions", "get_balance"] });
    expect((await cell.identity.connectorCredentials(A, P.sam))[0]!.version).toBe(2);
  });
  it("expiry is enforced at resolution", async () => {
    await owner`UPDATE identity.connector_credentials SET expires_at = now() - interval '1 second' WHERE tenant_id = ${A}`;
    expect(await cell.identity.resolveConnectorCredential(A, "bank", scope())).toBeNull();
    await owner`UPDATE identity.connector_credentials SET expires_at = now() + interval '1 day' WHERE tenant_id = ${A}`;
    expect(await cell.identity.resolveConnectorCredential(A, "bank", scope())).not.toBeNull();
  });
  it("revocation takes effect immediately and keeps no secret; a revoked credential cannot be revived without a new one", async () => {
    await cell.identity.setConnectorCredential(A, P.sam, "bank", null);
    expect(await cell.identity.resolveConnectorCredential(A, "bank", scope())).toBeNull();
    const [row] = await owner<{ headers: string | null; revoked_at: Date | null }[]>`SELECT headers, revoked_at FROM identity.connector_credentials WHERE tenant_id = ${A}`;
    expect(row).toMatchObject({ headers: null });
    expect(row!.revoked_at).toBeInstanceOf(Date);
    const last = (await cell.store.readEvents({ tenantId: A, types: ["ConnectorCredentialChanged"] })).at(-1)!;
    expect(last.data).toMatchObject({ revoked: true, endpoint: null, allow: [] });
  });
  it("a credential migrated from the legacy per-tenant column has no endpoint, so it is unusable until re-approved", async () => {
    await owner`INSERT INTO identity.connector_credentials (tenant_id, credential_id, headers, updated_by) VALUES (${A}, 'legacy', 'kb1.x', 'migration')`;
    expect(await cell.identity.resolveConnectorCredential(A, "legacy", scope())).toBeNull();
  });
});

describe("the copilot's external tools", () => {
  const servers = () => parseServers(JSON.stringify({ [A]: [{ name: "bank", url: URL_A, credential: "bank", allow: ["list_transactions", "get_balance"] }] }));
  const registered = new Set(["ext_bank_list_transactions", "ext_bank_get_balance"]);

  it("preflights a rollout without contacting the provider and reports only approved tools", async () => {
    const resolver = vi.fn(async () => ({ headers: { authorization: "not-returned" }, allow: ["list_transactions"] }));
    const calls: string[] = [];
    vi.stubGlobal("fetch", async (u: unknown) => { calls.push(String(u)); throw new Error("network must not be used by a dry run"); });
    const ext = new ExternalTools(servers(), resolver);
    const result = await ext.dryRun(A, BOOK, registered);
    expect(result).toEqual({ tenant: A, book: BOOK, networkContacted: false, connectors: [{
      name: "bank", endpoint: new URL(URL_A).href, status: "ready", tools: ["list_transactions"],
    }] });
    expect(resolver).toHaveBeenCalledWith(A, "bank", new URL(URL_A).href, BOOK);
    expect(calls).toEqual([]);
  });

  it("preflight is fail-closed for an unconfigured tenant and an unregistered tool", async () => {
    const resolver = vi.fn(async () => null);
    const ext = new ExternalTools(servers(), resolver);
    expect(await ext.dryRun(B, BOOK, registered)).toEqual({ tenant: B, book: BOOK, networkContacted: false, connectors: [] });
    expect(await ext.dryRun(A, BOOK, new Set())).toEqual({ tenant: A, book: BOOK, networkContacted: false, connectors: [{
      name: "bank", endpoint: new URL(URL_A).href, status: "blocked", reason: "no_registered_tools", tools: [],
    }] });
    expect(resolver).not.toHaveBeenCalled();
  });

  it("preflight distinguishes a configured connector with no approved operation", async () => {
    const ext = new ExternalTools(servers(), async () => ({ headers: {}, allow: ["get_balance"] }));
    expect(await ext.dryRun(A, BOOK, new Set(["ext_bank_list_transactions"]))).toEqual({ tenant: A, book: BOOK, networkContacted: false, connectors: [{
      name: "bank", endpoint: new URL(URL_A).href, status: "blocked", reason: "no_approved_tools", tools: [],
    }] });
  });

  it("a tenant with no configured connector gets no tools, and the resolver is never consulted", async () => {
    const resolver = vi.fn(async () => ({ headers: { authorization: "x" }, allow: ["list_transactions"] }));
    const calls: string[] = [];
    vi.stubGlobal("fetch", async (u: unknown) => { calls.push(String(u)); throw new Error("offline"); });
    const ext = new ExternalTools(servers(), resolver);
    expect(await ext.tools(B, BOOK, registered)).toEqual([]);
    expect(await ext.tools("unconfigured", BOOK, registered)).toEqual([]);
    expect(resolver).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
  });
  it("default-deny: configured but without an approved credential, nothing is enumerated or contacted", async () => {
    const calls: string[] = [];
    vi.stubGlobal("fetch", async (u: unknown) => { calls.push(String(u)); throw new Error("offline"); });
    const ext = new ExternalTools(servers(), (t, c, e, b) => cell.identity.resolveConnectorCredential(t, c, { endpoint: e, book: b, modelLocation: "in" }));
    expect(await ext.tools(A, BOOK, registered)).toEqual([]);          // A's credential was revoked above
    expect(calls).toEqual([]);
  });
  it("tools not in the governance register are never offered, whatever the connector allows", async () => {
    const resolver = vi.fn(async () => null);
    const ext = new ExternalTools(servers(), resolver);
    expect(await ext.tools(A, BOOK, new Set())).toEqual([]);
    expect(resolver).not.toHaveBeenCalled();
  });
  it("with an approved credential, only the approved destination is contacted, with that tenant's secret, and the other tenant's calls nothing", async () => {
    await cell.identity.setConnectorCredential(A, P.sam, "bank", input({ headers: { authorization: SECRET_A } }) as never);
    const calls: { url: string; auth: string | null }[] = [];
    vi.stubGlobal("fetch", async (u: unknown, init?: RequestInit) => {
      calls.push({ url: String(u instanceof Request ? u.url : u), auth: new Headers(init?.headers).get("authorization") });
      throw new Error("offline");
    });
    const ext = new ExternalTools(servers(), (t, c, e, b) => cell.identity.resolveConnectorCredential(t, c, { endpoint: e, book: b, modelLocation: "in" }));
    expect(await ext.tools(A, BOOK, registered)).toEqual([]);          // the stub server is unreachable: unavailable, not an error
    expect(calls.length).toBeGreaterThan(0);
    for (const c of calls) expect(c).toEqual({ url: new URL(URL_A).href, auth: SECRET_A });
    const before = calls.length;
    expect(await ext.tools(B, BOOK, registered)).toEqual([]);
    expect(await ext.tools(A, "another-book", registered)).toEqual([]);   // the credential is not approved for that book
    expect(calls.length).toBe(before);
  });
  it("a different model location than the approved one denies access", async () => {
    const ext = new ExternalTools(servers(), (t, c, e, b) => cell.identity.resolveConnectorCredential(t, c, { endpoint: e, book: b, modelLocation: "us" }));
    const calls: string[] = [];
    vi.stubGlobal("fetch", async (u: unknown) => { calls.push(String(u)); throw new Error("offline"); });
    expect(await ext.tools(A, BOOK, registered)).toEqual([]);
    expect(calls).toEqual([]);
  });
});
