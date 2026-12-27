import { describe, expect, it } from "vitest";
import {
  InMemoryWorkspaceRegistry,
  WorkspaceProvisioner,
  WorkspaceProvisioningError,
  type OnboardingRequest,
  type WorkspaceInfrastructure,
} from "../packages/workspaces/src/index.ts";

const request = (overrides: Partial<OnboardingRequest> = {}): OnboardingRequest => ({
  requestId: "req_20261029_001", idempotencyKey: "idem_20261029_001", tenantId: "ten_acme_001",
  region: "india-mumbai", environment: "staging", templateRevision: "template-2026.10.29",
  requestedOwner: "owner:acme", requestedAt: "2026-10-29T12:00:00.000Z", ...overrides,
});

function fakeInfrastructure(failAt?: "clone" | "credential" | "key" | "migration") {
  const calls: string[] = [];
  const infra: WorkspaceInfrastructure = {
    async cloneTemplate({ workspace }) { calls.push("clone"); if (failAt === "clone") throw new Error("clone failed"); return { databaseName: workspace.databaseName, volumeName: workspace.volumeName }; },
    async createCredential({ workspace }) { calls.push("credential"); if (failAt === "credential") throw new Error("credential failed"); return { credentialSecretRef: workspace.credentialSecretRef }; },
    async createEncryptionKey({ workspace }) { calls.push("key"); if (failAt === "key") throw new Error("key failed"); return { encryptionKeyRef: workspace.encryptionKeyRef }; },
    async applyMigrations() { calls.push("migrations"); if (failAt === "migration") throw new Error("migration failed"); return { schemaRevision: "schema-2026.10.29" }; },
    async rollback() { calls.push("rollback"); },
  };
  return { infra, calls };
}

describe("physical workspace provisioner", () => {
  it("caps access lifetime before any infrastructure side effect", async () => {
    const registry = new InMemoryWorkspaceRegistry();
    const { infra, calls } = fakeInfrastructure();
    const provisioner = new WorkspaceProvisioner(registry, infra, { maxAccessLifetimeSeconds: 3600 });
    await expect(provisioner.provision(request(), "2026-10-29T12:01:00.000Z", "2026-10-29T14:00:01.000Z"))
      .rejects.toMatchObject({ message: expect.stringMatching(/lifetime exceeds/) });
    expect(calls).toEqual([]);
  });

  it("rejects an invalid access lifetime policy", () => {
    const registry = new InMemoryWorkspaceRegistry();
    const { infra } = fakeInfrastructure();
    expect(() => new WorkspaceProvisioner(registry, infra, { maxAccessLifetimeSeconds: 0 })).toThrow(/positive integer/);
  });

  it("provisions once and returns the same workspace on a retry", async () => {
    const registry = new InMemoryWorkspaceRegistry();
    const { infra, calls } = fakeInfrastructure();
    const provisioner = new WorkspaceProvisioner(registry, infra);
    const first = await provisioner.provision(request(), "2026-10-29T12:01:00.000Z", "2026-10-29T13:00:00.000Z");
    const second = await provisioner.provision(request(), "2026-10-29T12:02:00.000Z", "2026-10-29T14:00:00.000Z");
    expect(second.record.workspaceId).toBe(first.record.workspaceId);
    expect(second.record.schemaRevision).toBe("schema-2026.10.29");
    expect(second.access.expiresAt).toBe("2026-10-29T14:00:00.000Z");
    expect(calls).toEqual(["clone", "credential", "key", "migrations"]);
  });

  it("serializes concurrent retries so only one infrastructure run occurs", async () => {
    const registry = new InMemoryWorkspaceRegistry();
    const { infra, calls } = fakeInfrastructure();
    const provisioner = new WorkspaceProvisioner(registry, infra);
    const results = await Promise.all([
      provisioner.provision(request(), "2026-10-29T12:01:00.000Z", "2026-10-29T13:00:00.000Z"),
      provisioner.provision(request(), "2026-10-29T12:01:01.000Z", "2026-10-29T13:00:00.000Z"),
    ]);
    expect(results[0]!.record.workspaceId).toBe(results[1]!.record.workspaceId);
    expect(calls.filter((x) => x === "clone")).toHaveLength(1);
  });

  it("rolls back incomplete resources and records failed state", async () => {
    const registry = new InMemoryWorkspaceRegistry();
    const { infra, calls } = fakeInfrastructure("migration");
    const provisioner = new WorkspaceProvisioner(registry, infra);
    await expect(provisioner.provision(request(), "2026-10-29T12:01:00.000Z", "2026-10-29T13:00:00.000Z")).rejects.toBeInstanceOf(WorkspaceProvisioningError);
    expect(calls).toEqual(["clone", "credential", "key", "migrations", "rollback"]);
    const retryInfra = fakeInfrastructure();
    const retry = new WorkspaceProvisioner(registry, retryInfra.infra);
    const ready = await retry.provision(request(), "2026-10-29T12:02:00.000Z", "2026-10-29T13:00:00.000Z");
    expect(ready.record.state).toBe("ready");
  });

  it("rejects an infrastructure adapter that returns different resources", async () => {
    const registry = new InMemoryWorkspaceRegistry();
    const { infra } = fakeInfrastructure();
    const bad = { ...infra, cloneTemplate: async () => ({ databaseName: "wrong", volumeName: "wrong" }) };
    const provisioner = new WorkspaceProvisioner(registry, bad);
    await expect(provisioner.provision(request(), "2026-10-29T12:01:00.000Z", "2026-10-29T13:00:00.000Z"))
      .rejects.toMatchObject({ cause: expect.objectContaining({ message: expect.stringMatching(/database name/) }) });
  });
});

