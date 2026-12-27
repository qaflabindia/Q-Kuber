import { describe, expect, it } from "vitest";
import {
  ApprovedWorkspaceMigrations, BoundWorkspaceCredentials, BoundWorkspaceDatabase, BoundWorkspaceEncryption, BoundWorkspaceVolume, ComposedWorkspaceInfrastructure, PostgresTemplateDatabase, provisionRecord,
  type OnboardingRequest, type WorkspaceInfrastructureProviders, type WorkspaceRecord,
} from "../packages/workspaces/src/index.ts";

const request: OnboardingRequest = {
  requestId: "req_20261029_002", idempotencyKey: "idem_20261029_002", tenantId: "ten_beta_002",
  region: "india-mumbai", environment: "staging", templateRevision: "template-2026.10.29",
  requestedOwner: "owner:beta", requestedAt: "2026-10-29T12:00:00.000Z",
};
const workspace = provisionRecord(request, "2026-10-29T12:01:00.000Z");

function providers(log: string[], failAt?: string): WorkspaceInfrastructureProviders {
  return {
    volumes: { create: async ({ workspace: w }) => { log.push("volume"); if (failAt === "volume") throw new Error("volume failed"); return { volumeName: w.volumeName }; }, remove: async () => { log.push("remove-volume"); } },
    databases: { cloneTemplate: async ({ workspace: w }) => { log.push("database"); if (failAt === "database") throw new Error("database failed"); return { databaseName: w.databaseName }; }, remove: async () => { log.push("remove-database"); } },
    credentials: { create: async ({ workspace: w }) => { log.push("credential"); if (failAt === "credential") throw new Error("credential failed"); return { credentialSecretRef: w.credentialSecretRef }; }, remove: async () => { log.push("remove-credential"); } },
    encryption: { create: async ({ workspace: w }) => { log.push("encryption"); if (failAt === "encryption") throw new Error("encryption failed"); return { encryptionKeyRef: w.encryptionKeyRef }; }, remove: async () => { log.push("remove-encryption"); } },
    migrations: { apply: async () => { log.push("migrations"); if (failAt === "migrations") throw new Error("migrations failed"); return { schemaRevision: "schema-2026.10.29" }; } },
  };
}

describe("physical workspace infrastructure boundary", () => {
  it("fails closed before provisioning when a privileged adapter is missing", () => {
    const incomplete = providers([]);
    incomplete.credentials = undefined as never;
    expect(() => new ComposedWorkspaceInfrastructure(incomplete)).toThrow(/credentials.*not configured/);
  });

  it("creates storage before the database and cleans partial clone failures", async () => {
    const log: string[] = [];
    const infrastructure = new ComposedWorkspaceInfrastructure(providers(log, "database"));
    await expect(infrastructure.cloneTemplate({ workspace, templateRevision: request.templateRevision })).rejects.toThrow("database failed");
    expect(log).toEqual(["volume", "database", "remove-volume"]);
  });

  it("rolls back every provider in reverse privilege order even when one cleanup fails", async () => {
    const log: string[] = [];
    const p = providers(log);
    p.credentials.remove = async () => { log.push("remove-credential"); throw new Error("secret cleanup failed"); };
    const infrastructure = new ComposedWorkspaceInfrastructure(p);
    await expect(infrastructure.rollback({ workspace })).rejects.toBeInstanceOf(AggregateError);
    expect(log).toEqual(["remove-encryption", "remove-credential", "remove-database", "remove-volume"]);
  });

  it("does not clone an unapproved template revision and is idempotent for an existing database", async () => {
    const calls: string[] = [];
    const admin = {
      exists: async () => { calls.push("exists"); return true; },
      createFromTemplate: async () => { calls.push("create"); },
      drop: async () => { calls.push("drop"); },
    };
    const database = new PostgresTemplateDatabase(admin, "kbr_template_20261029", "template-2026.10.29");
    await expect(database.cloneTemplate({ workspace, templateRevision: "template-2026.10.30" })).rejects.toThrow(/not approved/);
    await expect(database.cloneTemplate({ workspace, templateRevision: request.templateRevision })).resolves.toEqual({ databaseName: workspace.databaseName });
    expect(calls).toEqual(["exists"]);
  });

  it("rejects a template revision that does not belong to the workspace", async () => {
    const database = new BoundWorkspaceDatabase({
      cloneTemplate: async () => ({ databaseName: workspace.databaseName }),
      remove: async () => {},
    });
    await expect(database.cloneTemplate({ workspace, templateRevision: "template-2026.10.30" })).rejects.toThrow(/does not match the workspace/);
    const admin = { exists: async () => false, createFromTemplate: async () => {}, drop: async () => {} };
    const postgresDatabase = new PostgresTemplateDatabase(admin, "kbr_template_20261029", request.templateRevision);
    const differentlyVersionedWorkspace = { ...workspace, templateRevision: "template-2026.10.30" };
    await expect(postgresDatabase.cloneTemplate({ workspace: differentlyVersionedWorkspace, templateRevision: request.templateRevision })).rejects.toThrow(/does not match the workspace/);
  });

  it("rejects unsafe template identifiers before any SQL can run", () => {
    expect(() => new PostgresTemplateDatabase({} as never, "kbr_template;drop", "template-2026.10.29")).toThrow(/safe PostgreSQL identifier/);
  });

  it("runs only an approved template/schema pair against the resolved workspace database", async () => {
    const calls: unknown[] = [];
    const migrations = new ApprovedWorkspaceMigrations({
      apply: async (input) => { calls.push(input); return { databaseName: input.databaseName, schemaRevision: input.expectedSchemaRevision }; },
    }, new Map([["template-2026.10.29", "schema-2026.10.29"]]));
    await expect(migrations.apply({ workspace, templateRevision: "template-2026.10.29" })).resolves.toEqual({ schemaRevision: "schema-2026.10.29" });
    await expect(migrations.apply({ workspace: { ...workspace, templateRevision: "template-2026.10.30" }, templateRevision: "template-2026.10.30" })).rejects.toThrow(/no approved schema/);
    await expect(migrations.apply({ workspace: { ...workspace, templateRevision: "template-2026.10.30" }, templateRevision: "template-2026.10.29" })).rejects.toThrow(/does not match the workspace/);
    expect(calls).toEqual([expect.objectContaining({ workspaceId: workspace.workspaceId, databaseName: workspace.databaseName, expectedSchemaRevision: "schema-2026.10.29" })]);
  });

  it("rejects a migration runner that crosses the workspace boundary", async () => {
    const migrations = new ApprovedWorkspaceMigrations({
      apply: async (input) => ({ databaseName: `${input.databaseName}-other`, schemaRevision: input.expectedSchemaRevision }),
    }, new Map([["template-2026.10.29", "schema-2026.10.29"]]));
    await expect(migrations.apply({ workspace, templateRevision: "template-2026.10.29" })).rejects.toThrow(/different workspace database/);
  });

  it("binds create, rotate and remove to the workspace key reference", async () => {
    const calls: string[] = [];
    const encryption = new BoundWorkspaceEncryption({
      create: async (input) => { calls.push(`create:${input.workspaceId}`); return { encryptionKeyRef: input.encryptionKeyRef }; },
      rotate: async (input) => { calls.push(`rotate:${input.workspaceId}`); return { encryptionKeyRef: input.encryptionKeyRef }; },
      remove: async (input) => { calls.push(`remove:${input.workspaceId}`); },
    });
    await expect(encryption.create({ workspace })).resolves.toEqual({ encryptionKeyRef: workspace.encryptionKeyRef });
    await expect(encryption.rotate({ workspace })).resolves.toEqual({ encryptionKeyRef: workspace.encryptionKeyRef });
    await encryption.remove({ workspace });
    expect(calls).toEqual([`create:${workspace.workspaceId}`, `rotate:${workspace.workspaceId}`, `remove:${workspace.workspaceId}`]);
  });

  it("rejects a KMS adapter that returns another workspace key reference", async () => {
    const encryption = new BoundWorkspaceEncryption({
      create: async () => ({ encryptionKeyRef: "kbr/staging/workspace/ws_other/encryption" }),
      rotate: async () => ({ encryptionKeyRef: "kbr/staging/workspace/ws_other/encryption" }),
      remove: async () => {},
    });
    await expect(encryption.create({ workspace })).rejects.toThrow(/different workspace key/);
  });

  it("binds secret-manager lifecycle to the workspace credential reference", async () => {
    const calls: string[] = [];
    const credentials = new BoundWorkspaceCredentials({
      create: async (input) => { calls.push(`create:${input.workspaceId}:${input.databaseName}`); return { credentialSecretRef: input.credentialSecretRef }; },
      remove: async (input) => { calls.push(`remove:${input.workspaceId}:${input.databaseName}`); },
    });
    await expect(credentials.create({ workspace })).resolves.toEqual({ credentialSecretRef: workspace.credentialSecretRef });
    await credentials.remove({ workspace });
    expect(calls).toEqual([`create:${workspace.workspaceId}:${workspace.databaseName}`, `remove:${workspace.workspaceId}:${workspace.databaseName}`]);
  });

  it("rejects a secret manager that returns another workspace reference", async () => {
    const credentials = new BoundWorkspaceCredentials({
      create: async () => ({ credentialSecretRef: "kbr/staging/workspace/ws_other/database" }),
      remove: async () => {},
    });
    await expect(credentials.create({ workspace })).rejects.toThrow(/different workspace credential/);
  });

  it("binds volume lifecycle to the workspace volume reference", async () => {
    const calls: string[] = [];
    const volume = new BoundWorkspaceVolume({
      create: async (input) => { calls.push(`create:${input.workspaceId}:${input.volumeName}`); return { volumeName: input.volumeName }; },
      remove: async (input) => { calls.push(`remove:${input.workspaceId}:${input.volumeName}`); },
    });
    await expect(volume.create({ workspace })).resolves.toEqual({ volumeName: workspace.volumeName });
    await volume.remove({ workspace });
    expect(calls).toEqual([`create:${workspace.workspaceId}:${workspace.volumeName}`, `remove:${workspace.workspaceId}:${workspace.volumeName}`]);
  });

  it("rejects a volume manager that returns another workspace volume", async () => {
    const volume = new BoundWorkspaceVolume({
      create: async () => ({ volumeName: "kbr/staging/workspace/ws_other_pgdata" }),
      remove: async () => {},
    });
    await expect(volume.create({ workspace })).rejects.toThrow(/different workspace volume/);
  });

  it("binds database lifecycle to the workspace and template revision", async () => {
    const calls: string[] = [];
    const database = new BoundWorkspaceDatabase({
      cloneTemplate: async (input) => { calls.push(`clone:${input.workspaceId}:${input.databaseName}:${input.templateRevision}`); return { databaseName: input.databaseName }; },
      remove: async (input) => { calls.push(`remove:${input.workspaceId}:${input.databaseName}`); },
    });
    await expect(database.cloneTemplate({ workspace, templateRevision: request.templateRevision })).resolves.toEqual({ databaseName: workspace.databaseName });
    await database.remove({ workspace });
    expect(calls).toEqual([`clone:${workspace.workspaceId}:${workspace.databaseName}:${request.templateRevision}`, `remove:${workspace.workspaceId}:${workspace.databaseName}`]);
  });

  it("rejects a database manager that returns another workspace database", async () => {
    const database = new BoundWorkspaceDatabase({
      cloneTemplate: async () => ({ databaseName: "kbr_other" }),
      remove: async () => {},
    });
    await expect(database.cloneTemplate({ workspace, templateRevision: request.templateRevision })).rejects.toThrow(/different workspace database/);
  });
});
