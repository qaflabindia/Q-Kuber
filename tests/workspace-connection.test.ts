import { describe, expect, it } from "vitest";
import {
  InMemoryWorkspaceRegistry, WorkspaceConnectionCapacityError, WorkspaceConnectionError, WorkspaceConnectionPool, WorkspaceConnectionRouter, WorkspaceResolver,
  provisionRecord, transitionWorkspace, type OnboardingRequest,
} from "../packages/workspaces/src/index.ts";

const input: OnboardingRequest = {
  requestId: "req_conn_001", idempotencyKey: "idem_conn_001", tenantId: "ten_conn_001", region: "india-mumbai",
  environment: "staging", templateRevision: "template-2026.10.29", requestedOwner: "owner:conn",
  requestedAt: "2026-10-29T12:00:00.000Z",
};

async function registryWithReadyWorkspace() {
  const registry = new InMemoryWorkspaceRegistry();
  const pending = provisionRecord(input, "2026-10-29T12:01:00.000Z");
  await registry.save(transitionWorkspace(transitionWorkspace(pending, "provisioning", "2026-10-29T12:01:01.000Z"), "ready", "2026-10-29T12:01:02.000Z", "schema-2026.10.29"));
  return { registry, pending };
}

describe("workspace-aware connection routing", () => {
  const now = () => "2026-10-29T12:00:00.000Z";
  it("resolves authority before opening and closes the handle after the operation", async () => {
    const { registry, pending } = await registryWithReadyWorkspace();
    const calls: string[] = [];
    const router = new WorkspaceConnectionRouter(new WorkspaceResolver(registry, now), { open: async (access) => ({
      workspaceId: access.workspaceId, databaseName: access.databaseName, close: async () => { calls.push("close"); },
    }) });
    await expect(router.withConnection({ authenticatedTenantId: pending.tenantId, requestedWorkspaceId: pending.workspaceId, expiresAt: "2027-10-29T13:00:00.000Z" }, async (connection) => {
      calls.push(`use:${connection.workspaceId}`); return connection.databaseName;
    })).resolves.toBe(pending.databaseName);
    expect(calls).toEqual([`use:${pending.workspaceId}`, "close"]);
  });

  it("closes and rejects a provider handle that crosses the resolved workspace", async () => {
    const { registry, pending } = await registryWithReadyWorkspace();
    let closed = false;
    const router = new WorkspaceConnectionRouter(new WorkspaceResolver(registry, now), { open: async () => ({
      workspaceId: "ws_other", databaseName: "kbr_other", close: async () => { closed = true; },
    }) });
    await expect(router.open({ authenticatedTenantId: pending.tenantId, requestedWorkspaceId: pending.workspaceId, expiresAt: "2027-10-29T13:00:00.000Z" }))
      .rejects.toBeInstanceOf(WorkspaceConnectionError);
    expect(closed).toBe(true);
  });

  it("rejects a stale binding passed directly to the resolved-connection seam", async () => {
    const { registry, pending } = await registryWithReadyWorkspace();
    let opened = false;
    const router = new WorkspaceConnectionRouter(new WorkspaceResolver(registry, now), { open: async () => { opened = true; throw new Error("must not open"); } });
    await expect(router.openResolved({ tenantId: pending.tenantId, workspaceId: pending.workspaceId, databaseName: pending.databaseName,
      credentialSecretRef: pending.credentialSecretRef, expiresAt: "2026-10-29T11:59:59.000Z" })).rejects.toThrow(/expired/);
    expect(opened).toBe(false);
  });

  it("does not open a provider when the authenticated tenant cannot resolve the workspace", async () => {
    const { registry, pending } = await registryWithReadyWorkspace();
    let opened = false;
    const router = new WorkspaceConnectionRouter(new WorkspaceResolver(registry, now), { open: async () => { opened = true; throw new Error("must not open"); } });
    await expect(router.open({ authenticatedTenantId: "ten_other", requestedWorkspaceId: pending.workspaceId, expiresAt: "2027-10-29T13:00:00.000Z" })).rejects.toMatchObject({ code: "mismatch" });
    expect(opened).toBe(false);
  });

  it("shares one handle for concurrent leases and closes it only after idle eviction", async () => {
    const { registry, pending } = await registryWithReadyWorkspace();
    let opens = 0, closes = 0, tick = 100;
    const router = new WorkspaceConnectionRouter(new WorkspaceResolver(registry, now), { open: async (access) => ({
      workspaceId: access.workspaceId, databaseName: access.databaseName, close: async () => { closes++; },
    }) });
    const pool = new WorkspaceConnectionPool(router, { maxOpen: 1, idleMs: 10, now: () => tick });
    const request = { authenticatedTenantId: pending.tenantId, requestedWorkspaceId: pending.workspaceId, expiresAt: "2027-10-29T13:00:00.000Z" };
    // Count at the provider boundary without changing the router's identity checks.
    const counted = new WorkspaceConnectionRouter(new WorkspaceResolver(registry, now), { open: async (access) => { opens++; return {
      workspaceId: access.workspaceId, databaseName: access.databaseName, close: async () => { closes++; },
    }; } });
    const countedPool = new WorkspaceConnectionPool(counted, { maxOpen: 1, idleMs: 10, now: () => tick });
    const [a, b] = await Promise.all([countedPool.acquire(request), countedPool.acquire(request)]);
    expect(opens).toBe(1);
    expect(a.connection).toBe(b.connection);
    await a.release();
    expect(closes).toBe(0);
    await b.release();
    tick = 111;
    expect(await countedPool.reap()).toBe(1);
    expect(closes).toBe(1);
    await pool.close();
  });

  it("enforces the maximum number of open workspace handles", async () => {
    const registry = new InMemoryWorkspaceRegistry();
    const first = provisionRecord(input, "2026-10-29T12:01:00.000Z");
    const second = provisionRecord({ ...input, requestId: "req_conn_002", idempotencyKey: "idem_conn_002", tenantId: "ten_conn_002" }, "2026-10-29T12:01:00.000Z");
    await registry.save(transitionWorkspace(transitionWorkspace(first, "provisioning", "2026-10-29T12:01:01.000Z"), "ready", "2026-10-29T12:01:02.000Z", "schema-2026.10.29"));
    await registry.save(transitionWorkspace(transitionWorkspace(second, "provisioning", "2026-10-29T12:01:01.000Z"), "ready", "2026-10-29T12:01:02.000Z", "schema-2026.10.29"));
    const router = new WorkspaceConnectionRouter(new WorkspaceResolver(registry, now), { open: async (access) => ({ workspaceId: access.workspaceId, databaseName: access.databaseName, close: async () => {} }) });
    const pool = new WorkspaceConnectionPool(router, { maxOpen: 1, idleMs: 10_000 });
    const lease = await pool.acquire({ authenticatedTenantId: first.tenantId, requestedWorkspaceId: first.workspaceId, expiresAt: "2027-10-29T13:00:00.000Z" });
    await expect(pool.acquire({ authenticatedTenantId: second.tenantId, requestedWorkspaceId: second.workspaceId, expiresAt: "2027-10-29T13:00:00.000Z" })).rejects.toBeInstanceOf(WorkspaceConnectionCapacityError);
    await lease.release();
    await pool.close();
  });

  it("does not reuse a stale handle after the workspace binding rotates", async () => {
    const { registry, pending } = await registryWithReadyWorkspace();
    let current = (await registry.findByWorkspaceId(pending.workspaceId))!, opens = 0, closes = 0;
    const directory = {
      listByTenant: async () => [current],
      findByWorkspaceId: async () => current,
    };
    const router = new WorkspaceConnectionRouter(new WorkspaceResolver(directory, now), {
      open: async (access) => { opens++; return { workspaceId: access.workspaceId, databaseName: access.databaseName, close: async () => { closes++; } }; },
    });
    const pool = new WorkspaceConnectionPool(router, { maxOpen: 1, idleMs: 10_000 });
    const request = { authenticatedTenantId: pending.tenantId, requestedWorkspaceId: pending.workspaceId, expiresAt: "2027-10-29T13:00:00.000Z" };
    const first = await pool.acquire(request);
    current = { ...current, databaseName: `${current.databaseName}_rotated`, credentialSecretRef: `${current.credentialSecretRef}_rotated` };
    await expect(pool.acquire(request)).rejects.toThrow(/binding changed while connection is active/);
    expect(opens).toBe(1);
    await first.release();
    const second = await pool.acquire(request);
    expect(opens).toBe(2);
    expect(closes).toBe(1);
    await second.release();
    await pool.close();
  });
});
