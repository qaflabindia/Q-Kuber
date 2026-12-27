import {
  provisionRecord,
  transitionWorkspace,
  assertWorkspaceAccess,
  type OnboardingRequest,
  type WorkspaceAccess,
  type WorkspaceRecord,
} from "./index.ts";

/**
 * Privileged infrastructure boundary for T01.
 *
 * Implementations must be idempotent on the derived names. They run outside
 * the application role and must never return a connection string or secret
 * value to the application; only the control-plane references are recorded.
 */
export interface WorkspaceInfrastructure {
  cloneTemplate(input: {
    workspace: WorkspaceRecord;
    templateRevision: string;
  }): Promise<{ databaseName: string; volumeName: string }>;
  createCredential(input: { workspace: WorkspaceRecord }): Promise<{ credentialSecretRef: string }>;
  createEncryptionKey(input: { workspace: WorkspaceRecord }): Promise<{ encryptionKeyRef: string }>;
  applyMigrations(input: { workspace: WorkspaceRecord; templateRevision: string }): Promise<{ schemaRevision: string }>;
  /** Remove only resources belonging to this incomplete workspace. Must be idempotent. */
  rollback(input: { workspace: WorkspaceRecord }): Promise<void>;
}

export interface WorkspaceRegistry {
  /** Serialises retries for one onboarding digest across workers/instances. */
  withIdempotencyLock<T>(digest: string, task: () => Promise<T>): Promise<T>;
  findByDigest(digest: string): Promise<WorkspaceRecord | null>;
  listByTenant(tenantId: string): Promise<WorkspaceRecord[]>;
  findByWorkspaceId(workspaceId: string): Promise<WorkspaceRecord | null>;
  save(record: WorkspaceRecord): Promise<void>;
}

export interface ProvisionedWorkspace {
  record: WorkspaceRecord;
  access: WorkspaceAccess;
}

export interface WorkspaceProvisionerOptions {
  /** Maximum lifetime for returned access bindings, in seconds. Omit only for compatibility mode. */
  maxAccessLifetimeSeconds?: number;
}

export class WorkspaceProvisioningError extends Error {
  constructor(message: string, readonly failedRecord: WorkspaceRecord, override readonly cause?: unknown) {
    super(message);
    this.name = "WorkspaceProvisioningError";
  }
}

function assertReference(expected: string, actual: string, label: string): void {
  if (expected !== actual) throw new Error(`${label} does not match the control-plane reference`);
}

/** Issue a short-lived binding only after the workspace is ready. */
export function accessFor(record: WorkspaceRecord, expiresAt: string, now = new Date().toISOString()): WorkspaceAccess {
  if (record.state !== "ready") throw new Error(`workspace ${record.workspaceId} is not ready`);
  const access = {
    tenantId: record.tenantId,
    workspaceId: record.workspaceId,
    databaseName: record.databaseName,
    credentialSecretRef: record.credentialSecretRef,
    expiresAt,
  };
  assertWorkspaceAccess(access, record.tenantId, record.workspaceId, now);
  return access;
}

/**
 * Idempotent onboarding orchestration. This is deliberately small: database
 * cloning, key management and migrations remain replaceable infrastructure
 * adapters, while lifecycle and retry semantics stay in one tested boundary.
 */
export class WorkspaceProvisioner {
  private readonly maxAccessLifetimeMs?: number;

  constructor(readonly registry: WorkspaceRegistry, readonly infrastructure: WorkspaceInfrastructure, options: WorkspaceProvisionerOptions = {}) {
    if (options.maxAccessLifetimeSeconds !== undefined && (!Number.isSafeInteger(options.maxAccessLifetimeSeconds) || options.maxAccessLifetimeSeconds <= 0)) {
      throw new Error("maxAccessLifetimeSeconds must be a positive integer");
    }
    this.maxAccessLifetimeMs = options.maxAccessLifetimeSeconds === undefined ? undefined : options.maxAccessLifetimeSeconds * 1000;
  }

  async provision(request: OnboardingRequest, now: string, accessExpiresAt: string): Promise<ProvisionedWorkspace> {
    if (this.maxAccessLifetimeMs !== undefined && Date.parse(accessExpiresAt) - Date.parse(now) > this.maxAccessLifetimeMs) {
      throw new WorkspaceProvisioningError("workspace access lifetime exceeds the configured maximum", provisionRecord(request, now));
    }
    const draft = provisionRecord(request, now);
    try {
      return await this.registry.withIdempotencyLock(draft.idempotencyDigest, async () => {
        let record = await this.registry.findByDigest(draft.idempotencyDigest);
        if (record) {
          // A digest collision must never be treated as a retry of another tenant.
          if (record.tenantId !== request.tenantId || record.environment !== request.environment || record.region !== request.region || record.templateRevision !== request.templateRevision) {
            throw new WorkspaceProvisioningError("onboarding idempotency digest is bound to another request", record);
          }
          if (record.state === "ready") return { record, access: accessFor(record, accessExpiresAt, now) };
          if (record.state === "retired") throw new WorkspaceProvisioningError("retired workspaces cannot be reprovisioned", record);
        } else {
          record = draft;
          await this.registry.save(record);
        }

        if (record.state === "pending" || record.state === "failed") {
          record = transitionWorkspace(record, "provisioning", now);
          await this.registry.save(record);
        } else if (record.state !== "provisioning") {
          throw new WorkspaceProvisioningError(`workspace ${record.workspaceId} cannot be provisioned from ${record.state}`, record);
        }

        try {
          const cloned = await this.infrastructure.cloneTemplate({ workspace: record, templateRevision: request.templateRevision });
          assertReference(record.databaseName, cloned.databaseName, "database name");
          assertReference(record.volumeName, cloned.volumeName, "volume name");

          const credential = await this.infrastructure.createCredential({ workspace: record });
          assertReference(record.credentialSecretRef, credential.credentialSecretRef, "credential secret reference");
          const key = await this.infrastructure.createEncryptionKey({ workspace: record });
          assertReference(record.encryptionKeyRef, key.encryptionKeyRef, "encryption key reference");
          const migrated = await this.infrastructure.applyMigrations({ workspace: record, templateRevision: request.templateRevision });
          record = transitionWorkspace(record, "ready", now, migrated.schemaRevision);
          await this.registry.save(record);
          return { record, access: accessFor(record, accessExpiresAt, now) };
        } catch (error) {
          try { await this.infrastructure.rollback({ workspace: record }); }
          catch (rollbackError) { error = new Error(`${error instanceof Error ? error.message : String(error)}; rollback failed: ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`); }
          const failed = transitionWorkspace(record, "failed", now);
          await this.registry.save(failed);
          throw new WorkspaceProvisioningError(`workspace ${record.workspaceId} provisioning failed`, failed, error);
        }
      });
    } catch (error) {
      // PostgreSQL advisory-lock registries run the orchestration inside a transaction. A thrown
      // provisioning error aborts that transaction, so persist the failed lifecycle state on a
      // fresh connection before rethrowing; otherwise retries lose the audit/recovery checkpoint.
      if (error instanceof WorkspaceProvisioningError && error.failedRecord.state === "failed") {
        try { await this.registry.save(error.failedRecord); }
        catch (persistenceError) {
          throw new WorkspaceProvisioningError(`${error.message}; failed-state persistence failed`, error.failedRecord, persistenceError);
        }
      }
      throw error;
    }
  }
}

/** Deterministic registry for contract tests; production uses a transactional control-plane store. */
export class InMemoryWorkspaceRegistry implements WorkspaceRegistry {
  private readonly records = new Map<string, WorkspaceRecord>();
  private readonly locks = new Map<string, Promise<void>>();

  async withIdempotencyLock<T>(digest: string, task: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(digest) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => { release = resolve; });
    this.locks.set(digest, current);
    await previous;
    try { return await task(); }
    finally {
      release();
      if (this.locks.get(digest) === current) this.locks.delete(digest);
    }
  }

  async findByDigest(digest: string): Promise<WorkspaceRecord | null> {
    const record = this.records.get(digest);
    return record ? { ...record } : null;
  }

  async listByTenant(tenantId: string): Promise<WorkspaceRecord[]> {
    return [...this.records.values()].filter((record) => record.tenantId === tenantId).map((record) => ({ ...record }));
  }

  async findByWorkspaceId(workspaceId: string): Promise<WorkspaceRecord | null> {
    const record = [...this.records.values()].find((candidate) => candidate.workspaceId === workspaceId);
    return record ? { ...record } : null;
  }

  async save(record: WorkspaceRecord): Promise<void> { this.records.set(record.idempotencyDigest, { ...record }); }
}

