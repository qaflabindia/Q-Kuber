import { afterAll, beforeAll, describe, expect, it } from "vitest";
import postgres, { type Sql } from "postgres";
import {
  ComposedWorkspaceInfrastructure, PostgresTemplateDatabase, PostgresWorkspaceRegistry, WorkspaceConnectionRouter, WorkspaceProvisioner,
  WorkspaceResolver, postgresDatabaseAdmin, postgresWorkspaceConnectionProvider, provisionRecord, type OnboardingRequest, type WorkspaceInfrastructureProviders,
} from "../packages/workspaces/src/index.ts";
import { freshDatabase } from "./helpers.ts";

const adminUrl = process.env.TEST_DATABASE_ADMIN_URL ?? "postgres://kuber@localhost:5433/postgres";
const revision = "template-onboarding-2026.10.31";
const request = (tenantId: string, id: string): OnboardingRequest => ({
  requestId: `req_onboarding_${id}`, idempotencyKey: `idem_onboarding_${id}`, tenantId,
  region: "india-mumbai", environment: "staging", templateRevision: revision,
  requestedOwner: `owner:${id}`, requestedAt: "2026-10-31T06:00:00.000Z",
});

describe("physical workspace onboarding rehearsal", () => {
  let control: Awaited<ReturnType<typeof freshDatabase>>;
  let template: Awaited<ReturnType<typeof freshDatabase>>;
  let admin: Sql;
  let controlSql: Sql;
  let registry: PostgresWorkspaceRegistry;
  let database: PostgresTemplateDatabase;
  let provisioner: WorkspaceProvisioner;
  let targetNames: string[] = [];

  beforeAll(async () => {
    control = await freshDatabase();
    template = await freshDatabase();
    const templateSql = postgres(template.ownerUrl, { max: 1, onnotice: () => undefined });
    await templateSql`CREATE TABLE workspace_probe (value TEXT NOT NULL)`;
    await templateSql`INSERT INTO workspace_probe (value) VALUES ('template')`;
    await templateSql.end();

    admin = postgres(adminUrl, { max: 4, onnotice: () => undefined });
    const templateName = new URL(template.ownerUrl).pathname.slice(1);
    database = new PostgresTemplateDatabase(postgresDatabaseAdmin(admin), templateName, revision);
    controlSql = postgres(control.ownerUrl, { max: 4, onnotice: () => undefined });
    registry = new PostgresWorkspaceRegistry(controlSql);
    await registry.ensureSchema();

    const volumeNames = new Set<string>();
    const providers: WorkspaceInfrastructureProviders = {
      volumes: {
        create: async ({ workspace }) => { volumeNames.add(workspace.volumeName); return { volumeName: workspace.volumeName }; },
        remove: async ({ workspace }) => { volumeNames.delete(workspace.volumeName); },
      },
      databases: database,
      credentials: {
        create: async ({ workspace }) => ({ credentialSecretRef: workspace.credentialSecretRef }),
        remove: async () => {},
      },
      encryption: {
        create: async ({ workspace }) => ({ encryptionKeyRef: workspace.encryptionKeyRef }),
        remove: async () => {},
      },
      migrations: { apply: async () => ({ schemaRevision: "schema-onboarding-2026.10.31" }) },
    };
    provisioner = new WorkspaceProvisioner(registry, new ComposedWorkspaceInfrastructure(providers));
  });

  afterAll(async () => {
    for (const name of targetNames) await admin?.unsafe(`DROP DATABASE IF EXISTS "${name.replaceAll('"', '""')}" WITH (FORCE)`);
    await admin?.end();
    await controlSql?.end();
    await control?.drop();
    await template?.drop();
  });

  it("provisions and routes two physical workspaces without cross-tenant data", async () => {
    const a = await provisioner.provision(request("ten_onboarding_a", "a"), "2026-10-31T06:01:00.000Z", "2027-10-31T06:01:00.000Z");
    const b = await provisioner.provision(request("ten_onboarding_b", "b"), "2026-10-31T06:01:00.000Z", "2027-10-31T06:01:00.000Z");
    targetNames = [a.record.databaseName, b.record.databaseName];
    expect(a.record.state).toBe("ready");
    expect(b.record.state).toBe("ready");
    expect(a.record.databaseName).not.toBe(b.record.databaseName);
    expect(a.record.volumeName).not.toBe(b.record.volumeName);

    const urlFor = (databaseName: string) => { const url = new URL(template.ownerUrl); url.pathname = `/${databaseName}`; return url.toString(); };
    const connectionProvider = postgresWorkspaceConnectionProvider({
      resolve: async (ref) => ref === a.record.credentialSecretRef ? { databaseUrl: urlFor(a.record.databaseName) } : { databaseUrl: urlFor(b.record.databaseName) },
    }, { requireTls: false });
    const router = new WorkspaceConnectionRouter(new WorkspaceResolver(registry, () => "2026-10-31T06:02:00.000Z"), connectionProvider);
    const [openedA, openedB] = await Promise.all([
      router.open({ authenticatedTenantId: a.record.tenantId, requestedWorkspaceId: a.record.workspaceId, expiresAt: "2027-10-31T06:01:00.000Z" }),
      router.open({ authenticatedTenantId: b.record.tenantId, requestedWorkspaceId: b.record.workspaceId, expiresAt: "2027-10-31T06:01:00.000Z" }),
    ]);
    try {
      await openedA.connection.sql!`INSERT INTO workspace_probe (value) VALUES ('A')`;
      await openedB.connection.sql!`INSERT INTO workspace_probe (value) VALUES ('B')`;
      const [rowsA, rowsB] = await Promise.all([
        openedA.connection.sql!<{ value: string }[]>`SELECT value FROM workspace_probe ORDER BY value`,
        openedB.connection.sql!<{ value: string }[]>`SELECT value FROM workspace_probe ORDER BY value`,
      ]);
      expect(rowsA.map((row) => row.value)).toEqual(["A", "template"]);
      expect(rowsB.map((row) => row.value)).toEqual(["B", "template"]);
    } finally {
      await openedA.connection.close();
      await openedB.connection.close();
    }
  });

  it("rolls back a real clone after migration failure and retries idempotently", async () => {
    const failedRequest = request("ten_onboarding_failure", "failure");
    const volumeNames = new Set<string>();
    const failingProviders: WorkspaceInfrastructureProviders = {
      volumes: {
        create: async ({ workspace }) => { volumeNames.add(workspace.volumeName); return { volumeName: workspace.volumeName }; },
        remove: async ({ workspace }) => { volumeNames.delete(workspace.volumeName); },
      },
      databases: database,
      credentials: { create: async ({ workspace }) => ({ credentialSecretRef: workspace.credentialSecretRef }), remove: async () => {} },
      encryption: { create: async ({ workspace }) => ({ encryptionKeyRef: workspace.encryptionKeyRef }), remove: async () => {} },
      migrations: { apply: async () => { throw new Error("synthetic migration failure"); } },
    };
    const failingProvisioner = new WorkspaceProvisioner(registry, new ComposedWorkspaceInfrastructure(failingProviders));
    const failedRecord = provisionRecord(failedRequest, "2026-10-31T06:10:00.000Z");
    await expect(failingProvisioner.provision(failedRequest, "2026-10-31T06:10:00.000Z", "2027-10-31T06:10:00.000Z"))
      .rejects.toMatchObject({ message: expect.stringContaining("provisioning failed") });
    expect(await registry.findByWorkspaceId(failedRecord.workspaceId)).toMatchObject({ state: "failed", workspaceId: failedRecord.workspaceId });
    const [databaseRow] = await admin<{ datname: string }[]>`SELECT datname FROM pg_database WHERE datname = ${failedRecord.databaseName}`;
    expect(databaseRow).toBeUndefined();
    expect(volumeNames.size).toBe(0);

    const retried = await provisioner.provision(failedRequest, "2026-10-31T06:11:00.000Z", "2027-10-31T06:11:00.000Z");
    targetNames.push(retried.record.databaseName);
    expect(retried.record.state).toBe("ready");
    expect(retried.record.workspaceId).toBe(failedRecord.workspaceId);
  });
});
