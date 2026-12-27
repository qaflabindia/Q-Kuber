import type {
  MigrationRollbackInput, MigrationRunContext, MigrationRunResult, WorkspaceMigrationRollbackExecutor,
} from "./migration-runner.ts";

export type WorkspaceBackupStatus = "completed" | "expired" | "revoked";

export interface WorkspaceBackupRecord {
  backupRef: string;
  workspaceId: string;
  databaseName: string;
  encryptionKeyRef: string;
  createdAt: string;
  completedAt: string;
  retentionUntil: string;
  sizeBytes: number;
  checksum: string;
  status: WorkspaceBackupStatus;
}

export interface WorkspaceBackupCatalog {
  find(backupRef: string): Promise<WorkspaceBackupRecord | null>;
  save(record: WorkspaceBackupRecord): Promise<void>;
}

export interface BackupVerificationPolicy {
  maxAgeSeconds: number;
  now: string;
}

const REF = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/;
const TOKEN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const DATABASE = /^[a-z][a-z0-9_-]{0,62}$/;
const SHA256 = /^sha256:[a-f0-9]{64}$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;
function time(value: string, field: string): number {
  if (!ISO.test(value) || Number.isNaN(Date.parse(value))) throw new Error(`${field} must be ISO-8601 UTC`);
  return Date.parse(value);
}
export function validateWorkspaceBackupRecord(record: WorkspaceBackupRecord): void {
  if (!REF.test(record.backupRef)) throw new Error("backupRef is invalid");
  if (!TOKEN.test(record.workspaceId) || !DATABASE.test(record.databaseName) || !REF.test(record.encryptionKeyRef)) throw new Error("backup identity is invalid");
  const created = time(record.createdAt, "createdAt"); const completed = time(record.completedAt, "completedAt"); const retention = time(record.retentionUntil, "retentionUntil");
  if (completed < created || retention <= completed) throw new Error("backup timestamps are inconsistent");
  if (!Number.isSafeInteger(record.sizeBytes) || record.sizeBytes <= 0) throw new Error("backup size must be positive");
  if (!SHA256.test(record.checksum)) throw new Error("backup checksum must be sha256 hex");
  if (!["completed", "expired", "revoked"].includes(record.status)) throw new Error("backup status is invalid");
}

/** Verifies a backup is complete, retained, fresh enough and bound to one workspace. */
export class VerifiedWorkspaceBackupResolver {
  constructor(private readonly catalog: WorkspaceBackupCatalog, private readonly policy: BackupVerificationPolicy) {
    if (!Number.isFinite(policy.maxAgeSeconds) || policy.maxAgeSeconds < 0) throw new Error("maxAgeSeconds must be non-negative");
    time(policy.now, "backup policy now");
  }

  async resolve(input: { backupRef: string; workspaceId: string; databaseName: string; encryptionKeyRef?: string }): Promise<WorkspaceBackupRecord> {
    if (!REF.test(input.backupRef)) throw new Error("backupRef is invalid");
    const record = await this.catalog.find(input.backupRef);
    if (!record) throw new Error("backup reference was not found");
    validateWorkspaceBackupRecord(record);
    if (record.status !== "completed") throw new Error(`backup is ${record.status}`);
    if (record.workspaceId !== input.workspaceId || record.databaseName !== input.databaseName) throw new Error("backup is bound to a different workspace");
    if (input.encryptionKeyRef !== undefined && record.encryptionKeyRef !== input.encryptionKeyRef) throw new Error("backup uses a different encryption key reference");
    const now = time(this.policy.now, "backup policy now");
    if (now < time(record.completedAt, "completedAt") || now >= time(record.retentionUntil, "retentionUntil")) throw new Error("backup is outside its retention window");
    if (now - time(record.completedAt, "completedAt") > this.policy.maxAgeSeconds * 1000) throw new Error("backup exceeds the maximum restore age");
    return { ...record };
  }
}

export interface VerifiedWorkspaceRestoreExecutor {
  restore(input: MigrationRollbackInput & MigrationRunContext & { backup: WorkspaceBackupRecord }): Promise<MigrationRunResult>;
}

/** Adds catalog verification immediately before the privileged restore executor. */
export class VerifiedWorkspaceMigrationRollbackExecutor implements WorkspaceMigrationRollbackExecutor {
  constructor(private readonly resolver: VerifiedWorkspaceBackupResolver, private readonly executor: VerifiedWorkspaceRestoreExecutor) {}
  async restore(input: MigrationRollbackInput & MigrationRunContext): Promise<MigrationRunResult> {
    const backup = await this.resolver.resolve({ backupRef: input.backupRef, workspaceId: input.workspaceId, databaseName: input.databaseName, encryptionKeyRef: input.encryptionKeyRef });
    return this.executor.restore({ ...input, backup });
  }
}

export class InMemoryWorkspaceBackupCatalog implements WorkspaceBackupCatalog {
  private readonly records = new Map<string, WorkspaceBackupRecord>();
  async find(backupRef: string): Promise<WorkspaceBackupRecord | null> { const record = this.records.get(backupRef); return record ? { ...record } : null; }
  async save(record: WorkspaceBackupRecord): Promise<void> { validateWorkspaceBackupRecord(record); this.records.set(record.backupRef, { ...record }); }
}
