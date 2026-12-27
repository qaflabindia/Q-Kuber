import { afterEach, describe, expect, it } from "vitest";
import postgres from "postgres";
import {
  PostgresWorkspaceRegistry,
  WorkspaceProvisioner,
  type OnboardingRequest,
  type WorkspaceInfrastructure,
} from "../packages/workspaces/src/index.ts";
import { freshDatabase } from "./helpers.ts";

const request = (overrides: Partial<OnboardingRequest> = {}): OnboardingRequest => ({
  requestId: "req_registry_20261030_001",
  idempotencyKey: "idem_registry_20261030_001",
  tenantId: "ten_registry_001",
  region: "india-mumbai",
  environment: "staging",
  templateRevision: "template-2026.10.30",
  requestedOwner: "owner:registry",
  requestedAt: "2026-10-30T09:00:00.000Z",
  ...overrides,
});

function infrastructure(calls: string[]): WorkspaceInfrastructure {
  return {
    async cloneTemplate({ workspace }) {
      calls.push("clone");
      return { databaseName: workspace.databaseName, volumeName: workspace.volumeName };
    },
    async createCredential({ workspace }) {
      calls.push("credential");
      return { credentialSecretRef: workspace.credentialSecretRef };
    },
    async createEncryptionKey({ workspace }) {
      calls.push("key");
      return { encryptionKeyRef: workspace.encryptionKeyRef };
    },
    async applyMigrations() {
      calls.push("migrations");
      return { schemaRevision: "schema-2026.10.30" };
    },
    async rollback({ workspace }) {
      calls.push(`rollback:${workspace.workspaceId}`);
    },
  };
}

describe("PostgreSQL workspace control-plane registry", () => {
  let drop: (() => Promise<void>) | undefined;

  afterEach(async () => { await drop?.(); drop = undefined; });

  it("persists a provisioned workspace and returns the durable binding on retry", async () => {
    const db = await freshDatabase(); drop = db.drop;
    const sql = postgres(db.ownerUrl, { max: 4, onnotice: () => undefined });
    const registry = new PostgresWorkspaceRegistry(sql);
    await registry.ensureSchema();
    const calls: string[] = [];
    const provisioner = new WorkspaceProvisioner(registry, infrastructure(calls));
    const first = await provisioner.provision(request(), "2026-10-30T09:01:00.000Z", "2026-10-30T10:00:00.000Z");
    const second = await provisioner.provision(request(), "2026-10-30T09:02:00.000Z", "2026-10-30T11:00:00.000Z");

    expect(first.record.state).toBe("ready");
    expect(second.record.workspaceId).toBe(first.record.workspaceId);
    expect(second.access.expiresAt).toBe("2026-10-30T11:00:00.000Z");
    expect(calls).toEqual(["clone", "credential", "key", "migrations"]);
    await expect(registry.findByWorkspaceId(first.record.workspaceId)).resolves.toMatchObject({
      tenantId: "ten_registry_001", state: "ready", schemaRevision: "schema-2026.10.30",
    });
    await sql.end();
  });

  it("serializes concurrent onboarding retries across provisioner instances", async () => {
    const db = await freshDatabase(); drop = db.drop;
    const sql = postgres(db.ownerUrl, { max: 8, onnotice: () => undefined });
    const registry = new PostgresWorkspaceRegistry(sql);
    await registry.ensureSchema();
    const calls: string[] = [];
    const a = new WorkspaceProvisioner(registry, infrastructure(calls));
    const b = new WorkspaceProvisioner(registry, infrastructure(calls));
    const [first, second] = await Promise.all([
      a.provision(request(), "2026-10-30T09:01:00.000Z", "2026-10-30T10:00:00.000Z"),
      b.provision(request(), "2026-10-30T09:01:01.000Z", "2026-10-30T10:00:00.000Z"),
    ]);

    expect(first.record.workspaceId).toBe(second.record.workspaceId);
    expect(calls.filter((call) => call === "clone")).toHaveLength(1);
    expect(calls).toEqual(["clone", "credential", "key", "migrations"]);
    await sql.end();
  });

  it("rejects a registry record whose tenant binding no longer matches the request", async () => {
    const db = await freshDatabase(); drop = db.drop;
    const sql = postgres(db.ownerUrl, { max: 4, onnotice: () => undefined });
    const registry = new PostgresWorkspaceRegistry(sql);
    await registry.ensureSchema();
    const provisioner = new WorkspaceProvisioner(registry, infrastructure([]));
    const first = await provisioner.provision(request(), "2026-10-30T09:01:00.000Z", "2026-10-30T10:00:00.000Z");
    // Simulate a stale or manually-corrupted control-plane row. The provisioner
    // must fail closed instead of issuing access for the wrong tenant.
    await registry.save({ ...first.record, tenantId: "ten_other_001" });
    await expect(provisioner.provision(request(), "2026-10-30T09:02:00.000Z", "2026-10-30T10:00:00.000Z"))
      .rejects.toThrow(/digest is bound to another request/);
    await sql.end();
  });
});
