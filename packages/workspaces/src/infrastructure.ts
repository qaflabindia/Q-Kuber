import postgres, { type Sql } from "postgres";
import type { WorkspaceRecord } from "./index.ts";
import type { WorkspaceInfrastructure } from "./provisioner.ts";

/** A provider owns one resource class and must make create/delete idempotent. */
export interface WorkspaceVolumeProvider {
  create(input: { workspace: WorkspaceRecord }): Promise<{ volumeName: string }>;
  remove(input: { workspace: WorkspaceRecord }): Promise<void>;
}

/** Storage-provider contract: volumes are addressed by an opaque workspace-derived name. */
export interface WorkspaceVolumeManager {
  create(input: { tenantId: string; workspaceId: string; volumeName: string }): Promise<{ volumeName: string }>;
  remove(input: { tenantId: string; workspaceId: string; volumeName: string }): Promise<void>;
}

/** Binds volume lifecycle to the workspace identity and prevents cross-workspace allocation. */
export class BoundWorkspaceVolume implements WorkspaceVolumeProvider {
  constructor(private readonly manager: WorkspaceVolumeManager) {}

  async create(input: { workspace: WorkspaceRecord }): Promise<{ volumeName: string }> {
    const workspace = input.workspace;
    const result = await this.manager.create({
      tenantId: workspace.tenantId,
      workspaceId: workspace.workspaceId,
      volumeName: workspace.volumeName,
    });
    if (result.volumeName !== workspace.volumeName) throw new Error("volume manager returned a different workspace volume");
    return result;
  }

  remove(input: { workspace: WorkspaceRecord }): Promise<void> {
    const workspace = input.workspace;
    return this.manager.remove({ tenantId: workspace.tenantId, workspaceId: workspace.workspaceId, volumeName: workspace.volumeName });
  }
}

export interface WorkspaceDatabaseProvider {
  cloneTemplate(input: { workspace: WorkspaceRecord; templateRevision: string }): Promise<{ databaseName: string }>;
  remove(input: { workspace: WorkspaceRecord }): Promise<void>;
}

/** Database-provider contract with the complete resolved workspace scope. */
export interface WorkspaceDatabaseManager {
  cloneTemplate(input: { tenantId: string; workspaceId: string; databaseName: string; templateRevision: string }): Promise<{ databaseName: string }>;
  remove(input: { tenantId: string; workspaceId: string; databaseName: string }): Promise<void>;
}

/** Binds database lifecycle to the workspace identity and approved template revision. */
export class BoundWorkspaceDatabase implements WorkspaceDatabaseProvider {
  constructor(private readonly manager: WorkspaceDatabaseManager) {}

  async cloneTemplate(input: { workspace: WorkspaceRecord; templateRevision: string }): Promise<{ databaseName: string }> {
    const workspace = input.workspace;
    if (input.templateRevision !== workspace.templateRevision) throw new Error("template revision does not match the workspace");
    const result = await this.manager.cloneTemplate({
      tenantId: workspace.tenantId,
      workspaceId: workspace.workspaceId,
      databaseName: workspace.databaseName,
      templateRevision: input.templateRevision,
    });
    if (result.databaseName !== workspace.databaseName) throw new Error("database manager returned a different workspace database");
    return result;
  }

  remove(input: { workspace: WorkspaceRecord }): Promise<void> {
    const workspace = input.workspace;
    return this.manager.remove({ tenantId: workspace.tenantId, workspaceId: workspace.workspaceId, databaseName: workspace.databaseName });
  }
}

export interface WorkspaceCredentialProvider {
  create(input: { workspace: WorkspaceRecord }): Promise<{ credentialSecretRef: string }>;
  remove(input: { workspace: WorkspaceRecord }): Promise<void>;
}

/** Secret-manager contract: the application receives only the opaque reference, never the URL. */
export interface WorkspaceCredentialManager {
  create(input: { tenantId: string; workspaceId: string; databaseName: string; credentialSecretRef: string }): Promise<{ credentialSecretRef: string }>;
  remove(input: { tenantId: string; workspaceId: string; databaseName: string; credentialSecretRef: string }): Promise<void>;
}

/** Binds secret-manager lifecycle calls to one workspace's immutable control-plane references. */
export class BoundWorkspaceCredentials implements WorkspaceCredentialProvider {
  constructor(private readonly manager: WorkspaceCredentialManager) {}

  async create(input: { workspace: WorkspaceRecord }): Promise<{ credentialSecretRef: string }> {
    const workspace = input.workspace;
    const result = await this.manager.create({
      tenantId: workspace.tenantId,
      workspaceId: workspace.workspaceId,
      databaseName: workspace.databaseName,
      credentialSecretRef: workspace.credentialSecretRef,
    });
    if (result.credentialSecretRef !== workspace.credentialSecretRef) throw new Error("secret manager returned a different workspace credential reference");
    return result;
  }

  remove(input: { workspace: WorkspaceRecord }): Promise<void> {
    const workspace = input.workspace;
    return this.manager.remove({
      tenantId: workspace.tenantId,
      workspaceId: workspace.workspaceId,
      databaseName: workspace.databaseName,
      credentialSecretRef: workspace.credentialSecretRef,
    });
  }
}

export interface WorkspaceEncryptionProvider {
  create(input: { workspace: WorkspaceRecord }): Promise<{ encryptionKeyRef: string }>;
  remove(input: { workspace: WorkspaceRecord }): Promise<void>;
}

/** KMS adapter contract. Raw key material never crosses this boundary. */
export interface WorkspaceKeyManager {
  create(input: { tenantId: string; workspaceId: string; encryptionKeyRef: string }): Promise<{ encryptionKeyRef: string }>;
  rotate(input: { tenantId: string; workspaceId: string; encryptionKeyRef: string }): Promise<{ encryptionKeyRef: string }>;
  remove(input: { tenantId: string; workspaceId: string; encryptionKeyRef: string }): Promise<void>;
}

/** Binds KMS operations to the control-plane workspace identity and reference. */
export class BoundWorkspaceEncryption implements WorkspaceEncryptionProvider {
  constructor(private readonly manager: WorkspaceKeyManager) {}

  async create(input: { workspace: WorkspaceRecord }): Promise<{ encryptionKeyRef: string }> {
    const result = await this.manager.create({ tenantId: input.workspace.tenantId, workspaceId: input.workspace.workspaceId, encryptionKeyRef: input.workspace.encryptionKeyRef });
    if (result.encryptionKeyRef !== input.workspace.encryptionKeyRef) throw new Error("KMS returned a different workspace key reference");
    return result;
  }

  async rotate(input: { workspace: WorkspaceRecord }): Promise<{ encryptionKeyRef: string }> {
    const result = await this.manager.rotate({ tenantId: input.workspace.tenantId, workspaceId: input.workspace.workspaceId, encryptionKeyRef: input.workspace.encryptionKeyRef });
    if (result.encryptionKeyRef !== input.workspace.encryptionKeyRef) throw new Error("KMS rotated a different workspace key reference");
    return result;
  }

  remove(input: { workspace: WorkspaceRecord }): Promise<void> {
    return this.manager.remove({ tenantId: input.workspace.tenantId, workspaceId: input.workspace.workspaceId, encryptionKeyRef: input.workspace.encryptionKeyRef });
  }
}

export interface WorkspaceMigrationProvider {
  apply(input: { workspace: WorkspaceRecord; templateRevision: string }): Promise<{ schemaRevision: string }>;
}

/** The privileged migration runner receives the resolved workspace database, never a tenant hint. */
export interface WorkspaceMigrationRunner {
  apply(input: { workspaceId: string; databaseName: string; templateRevision: string; expectedSchemaRevision: string }): Promise<{ databaseName: string; schemaRevision: string }>;
}

/** Prevents a workspace from being migrated with an unapproved template/schema pair. */
export class ApprovedWorkspaceMigrations implements WorkspaceMigrationProvider {
  constructor(private readonly runner: WorkspaceMigrationRunner, approved: ReadonlyMap<string, string>) {
    if (!approved.size) throw new Error("at least one approved template/schema pair is required");
    this.approved = new Map(approved);
  }

  private readonly approved: ReadonlyMap<string, string>;

  async apply(input: { workspace: WorkspaceRecord; templateRevision: string }): Promise<{ schemaRevision: string }> {
    if (input.templateRevision !== input.workspace.templateRevision) throw new Error("template revision does not match the workspace");
    const expectedSchemaRevision = this.approved.get(input.templateRevision);
    if (!expectedSchemaRevision) throw new Error(`template revision ${input.templateRevision} has no approved schema revision`);
    const result = await this.runner.apply({
      workspaceId: input.workspace.workspaceId,
      databaseName: input.workspace.databaseName,
      templateRevision: input.templateRevision,
      expectedSchemaRevision,
    });
    if (result.databaseName !== input.workspace.databaseName) throw new Error("migration runner used a different workspace database");
    if (result.schemaRevision !== expectedSchemaRevision) throw new Error("migration runner returned an unapproved schema revision");
    return { schemaRevision: result.schemaRevision };
  }
}

export interface WorkspaceInfrastructureProviders {
  volumes: WorkspaceVolumeProvider;
  databases: WorkspaceDatabaseProvider;
  credentials: WorkspaceCredentialProvider;
  encryption: WorkspaceEncryptionProvider;
  migrations: WorkspaceMigrationProvider;
}

function requireProvider(name: string, provider: unknown, methods: readonly string[]): void {
  if (!provider || typeof provider !== "object") throw new Error(`workspace infrastructure provider ${name} is not configured`);
  const missing = methods.filter((method) => typeof (provider as Record<string, unknown>)[method] !== "function");
  if (missing.length) throw new Error(`workspace infrastructure provider ${name} is missing ${missing.join(", ")}`);
}

/**
 * Validate the complete privileged provider graph before any onboarding side effect can run.
 * A deployment that forgets one adapter must fail at composition time rather than after a
 * database/volume has already been created.
 */
export function assertWorkspaceInfrastructureProviders(providers: WorkspaceInfrastructureProviders): void {
  requireProvider("volumes", providers?.volumes, ["create", "remove"]);
  requireProvider("databases", providers?.databases, ["cloneTemplate", "remove"]);
  requireProvider("credentials", providers?.credentials, ["create", "remove"]);
  requireProvider("encryption", providers?.encryption, ["create", "remove"]);
  requireProvider("migrations", providers?.migrations, ["apply"]);
}

/**
 * Composes independently privileged providers behind the provisioner's one boundary.
 * The order is intentional: storage before database, and cleanup in reverse order. Every
 * provider's remove operation is required to be idempotent because failures can happen after
 * any individual side effect.
 */
export class ComposedWorkspaceInfrastructure implements WorkspaceInfrastructure {
  constructor(private readonly providers: WorkspaceInfrastructureProviders) {
    assertWorkspaceInfrastructureProviders(providers);
  }

  async cloneTemplate(input: { workspace: WorkspaceRecord; templateRevision: string }) {
    const volume = await this.providers.volumes.create({ workspace: input.workspace });
    if (volume.volumeName !== input.workspace.volumeName) {
      await this.providers.volumes.remove({ workspace: input.workspace });
      throw new Error("volume provider returned a different workspace volume");
    }
    try {
      const database = await this.providers.databases.cloneTemplate(input);
      if (database.databaseName !== input.workspace.databaseName) throw new Error("database provider returned a different workspace database");
      return { databaseName: database.databaseName, volumeName: volume.volumeName };
    } catch (error) {
      await this.providers.volumes.remove({ workspace: input.workspace });
      throw error;
    }
  }

  createCredential(input: { workspace: WorkspaceRecord }) { return this.providers.credentials.create(input); }
  createEncryptionKey(input: { workspace: WorkspaceRecord }) { return this.providers.encryption.create(input); }
  applyMigrations(input: { workspace: WorkspaceRecord; templateRevision: string }) { return this.providers.migrations.apply(input); }

  async rollback(input: { workspace: WorkspaceRecord }): Promise<void> {
    const errors: unknown[] = [];
    for (const remove of [
      () => this.providers.encryption.remove(input),
      () => this.providers.credentials.remove(input),
      () => this.providers.databases.remove(input),
      () => this.providers.volumes.remove(input),
    ]) {
      try { await remove(); } catch (error) { errors.push(error); }
    }
    if (errors.length) throw new AggregateError(errors, `workspace ${input.workspace.workspaceId} rollback failed`);
  }
}

const IDENTIFIER = /^[a-z][a-z0-9_-]{0,62}$/;
function identifier(value: string, label: string): string {
  if (!IDENTIFIER.test(value)) throw new Error(`${label} is not a safe PostgreSQL identifier`);
  return value;
}

/**
 * The only SQL implementation in this package. It clones a database from an approved template;
 * secret, KMS, volume and migration providers remain separate privileges. `CREATE DATABASE` is
 * deliberately issued through an admin connection and never from an application transaction.
 */
export interface PostgresDatabaseAdmin {
  exists(databaseName: string): Promise<boolean>;
  createFromTemplate(databaseName: string, templateDatabase: string): Promise<void>;
  drop(databaseName: string): Promise<void>;
}

export function postgresDatabaseAdmin(sql: Sql): PostgresDatabaseAdmin {
  return {
    async exists(databaseName) {
      const [row] = await sql<{ n: number }[]>`SELECT 1 AS n FROM pg_database WHERE datname = ${databaseName}`;
      return Boolean(row);
    },
    async createFromTemplate(databaseName, templateDatabase) {
      const target = identifier(databaseName, "database name");
      const template = identifier(templateDatabase, "template database");
      await sql.unsafe(`CREATE DATABASE "${target.replaceAll('"', '""')}" TEMPLATE "${template.replaceAll('"', '""')}"`);
    },
    async drop(databaseName) {
      const target = identifier(databaseName, "database name");
      await sql.unsafe(`DROP DATABASE IF EXISTS "${target.replaceAll('"', '""')}" WITH (FORCE)`);
    },
  };
}

export class PostgresTemplateDatabase implements WorkspaceDatabaseProvider {
  constructor(private readonly admin: PostgresDatabaseAdmin, private readonly templateDatabase: string, private readonly approvedTemplateRevision: string) {
    identifier(templateDatabase, "template database");
    if (!approvedTemplateRevision.trim()) throw new Error("approved template revision is required");
  }

  async cloneTemplate(input: { workspace: WorkspaceRecord; templateRevision: string }): Promise<{ databaseName: string }> {
    if (input.templateRevision !== this.approvedTemplateRevision) throw new Error(`template revision ${input.templateRevision} is not approved`);
    if (input.templateRevision !== input.workspace.templateRevision) throw new Error("template revision does not match the workspace");
    identifier(input.workspace.databaseName, "workspace database");
    if (!(await this.admin.exists(input.workspace.databaseName))) await this.admin.createFromTemplate(input.workspace.databaseName, this.templateDatabase);
    return { databaseName: input.workspace.databaseName };
  }

  remove(input: { workspace: WorkspaceRecord }): Promise<void> { return this.admin.drop(input.workspace.databaseName); }
}

/** Keeps the dependency available to callers that do not need to construct a second postgres pool. */
export function closePostgresDatabaseAdmin(sql: Sql): Promise<void> { return sql.end(); }

/** Explicit factory for the SQL admin boundary; callers must pass a control-plane/admin URL. */
export function postgresDatabaseAdminFromUrl(url: string): { admin: PostgresDatabaseAdmin; close: () => Promise<void> } {
  const sql = postgres(url, { max: 1, onnotice: () => undefined });
  return { admin: postgresDatabaseAdmin(sql), close: () => closePostgresDatabaseAdmin(sql) };
}
