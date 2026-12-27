import { describe, expect, it } from "vitest";
import {
  InMemoryWorkspaceRegistry, WorkspaceResolver, WorkspaceRoutingError, provisionRecord, transitionWorkspace,
  type OnboardingRequest,
} from "../packages/workspaces/src/index.ts";

const request = (id: string, tenantId = "ten_route_001", environment: OnboardingRequest["environment"] = "staging"): OnboardingRequest => ({
  requestId: `req_route_${id}`, idempotencyKey: `idem_route_${id}`, tenantId, region: "india-mumbai", environment,
  templateRevision: "template-2026.10.29", requestedOwner: "owner:route", requestedAt: "2026-10-29T12:00:00.000Z",
});

async function ready(registry: InMemoryWorkspaceRegistry, input: OnboardingRequest) {
  const pending = provisionRecord(input, "2026-10-29T12:01:00.000Z");
  await registry.save(transitionWorkspace(transitionWorkspace(pending, "provisioning", "2026-10-29T12:01:01.000Z"), "ready", "2026-10-29T12:01:02.000Z", "schema-2026.10.29"));
  return pending.workspaceId;
}

describe("workspace-aware request routing", () => {
  const now = () => "2026-10-29T12:00:00.000Z";
  it("resolves only the authenticated tenant and returns no secret value", async () => {
    const registry = new InMemoryWorkspaceRegistry();
    const workspaceId = await ready(registry, request("a"));
    const access = await new WorkspaceResolver(registry, now).resolve({ authenticatedTenantId: "ten_route_001", requestedWorkspaceId: workspaceId, expiresAt: "2026-10-29T13:00:00.000Z" });
    expect(access).toMatchObject({ tenantId: "ten_route_001", workspaceId, databaseName: expect.stringMatching(/^kbr_/), credentialSecretRef: expect.stringContaining("/database") });
    expect(access).not.toHaveProperty("credentialSecret");
  });

  it("rejects a client workspace hint from another tenant", async () => {
    const registry = new InMemoryWorkspaceRegistry();
    const workspaceId = await ready(registry, request("b", "ten_route_002"));
    await expect(new WorkspaceResolver(registry, now).resolve({ authenticatedTenantId: "ten_route_001", requestedWorkspaceId: workspaceId, expiresAt: "2026-10-29T13:00:00.000Z" }))
      .rejects.toMatchObject({ code: "mismatch" });
  });

  it("requires an explicit workspace when one tenant has multiple environment workspaces", async () => {
    const registry = new InMemoryWorkspaceRegistry();
    await ready(registry, request("c", "ten_route_003", "staging"));
    await ready(registry, request("d", "ten_route_003", "production"));
    await expect(new WorkspaceResolver(registry, now).resolve({ authenticatedTenantId: "ten_route_003", expiresAt: "2026-10-29T13:00:00.000Z" }))
      .rejects.toMatchObject({ code: "ambiguous" });
    await expect(new WorkspaceResolver(registry, now).resolve({ authenticatedTenantId: "ten_route_003", environment: "production", expiresAt: "2026-10-29T13:00:00.000Z" })).resolves.toMatchObject({ tenantId: "ten_route_003" });
  });

  it("does not issue access for a pending workspace", async () => {
    const registry = new InMemoryWorkspaceRegistry();
    const pending = provisionRecord(request("e"), "2026-10-29T12:01:00.000Z");
    await registry.save(pending);
    await expect(new WorkspaceResolver(registry, now).resolve({ authenticatedTenantId: pending.tenantId, requestedWorkspaceId: pending.workspaceId, expiresAt: "2026-10-29T13:00:00.000Z" }))
      .rejects.toMatchObject({ code: "not_ready" });
  });

  it("refuses an expired access binding before a connection can be opened", async () => {
    const registry = new InMemoryWorkspaceRegistry();
    const workspaceId = await ready(registry, request("expired"));
    await expect(new WorkspaceResolver(registry, now).resolve({ authenticatedTenantId: "ten_route_001", requestedWorkspaceId: workspaceId, expiresAt: "2026-10-29T11:59:59.000Z" }))
      .rejects.toThrow(/expired/);
  });

  it("enforces a configured maximum lifetime for issued access bindings", async () => {
    const registry = new InMemoryWorkspaceRegistry();
    const workspaceId = await ready(registry, request("lifetime"));
    const resolver = new WorkspaceResolver(registry, now, { maxAccessLifetimeSeconds: 3600 });
    await expect(resolver.resolve({ authenticatedTenantId: "ten_route_001", requestedWorkspaceId: workspaceId, expiresAt: "2026-10-29T14:00:01.000Z" }))
      .rejects.toMatchObject({ code: "expiry_too_long" });
    await expect(resolver.resolve({ authenticatedTenantId: "ten_route_001", requestedWorkspaceId: workspaceId, expiresAt: "2026-10-29T13:00:00.000Z" }))
      .resolves.toMatchObject({ workspaceId: workspaceId });
  });

  it("rejects an invalid access lifetime policy", () => {
    const registry = new InMemoryWorkspaceRegistry();
    expect(() => new WorkspaceResolver(registry, now, { maxAccessLifetimeSeconds: 0 })).toThrow(/positive integer/);
  });
});
