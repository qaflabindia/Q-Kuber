import { createHash } from "node:crypto";
import type { WorkspaceMigrationRunner } from "./infrastructure.ts";

export interface MigrationRunContext {
  waveId: string;
  releaseId: string;
  operator: string;
  reason: string;
  migrationChecksum: string;
}

export interface MigrationRunInput {
  workspaceId: string;
  databaseName: string;
  templateRevision: string;
  expectedSchemaRevision: string;
}

export interface MigrationRollbackInput extends MigrationRunInput {
  backupRef: string;
  encryptionKeyRef?: string;
}

export interface MigrationRunResult {
  databaseName: string;
  schemaRevision: string;
}

export interface WorkspaceMigrationExecutor {
  apply(input: MigrationRunInput & MigrationRunContext): Promise<MigrationRunResult>;
}

export interface WorkspaceMigrationRollbackExecutor {
  restore(input: MigrationRollbackInput & MigrationRunContext): Promise<MigrationRunResult>;
}

export interface WorkspaceMigrationHealthGate {
  before(input: MigrationRunInput & MigrationRunContext): Promise<void>;
  after(input: MigrationRunInput & MigrationRunContext & MigrationRunResult): Promise<void>;
}

export type MigrationAuditPhase = "started" | "completed" | "failed";
export interface MigrationAuditReceipt {
  receiptId: string;
  phase: MigrationAuditPhase;
  at: string;
  context: MigrationRunContext;
  input: MigrationRunInput | MigrationRollbackInput;
  operation?: "migrate" | "rollback";
  result?: MigrationRunResult;
  error?: string;
}

export interface MigrationAuditSink {
  append(receipt: MigrationAuditReceipt): Promise<void>;
}

const TOKEN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const BACKUP_REF = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/;
const DATABASE = /^[a-z][a-z0-9_-]{0,62}$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;
function token(value: string, field: string): void { if (!TOKEN.test(value)) throw new Error(`${field} must be a stable migration token`); }
function inputValid(input: MigrationRunInput): void {
  token(input.workspaceId, "workspaceId");
  if (!DATABASE.test(input.databaseName)) throw new Error("databaseName is not a safe workspace database identifier");
  token(input.templateRevision, "templateRevision"); token(input.expectedSchemaRevision, "expectedSchemaRevision");
}
function rollbackInputValid(input: MigrationRollbackInput): void {
  inputValid(input);
  if (!BACKUP_REF.test(input.backupRef)) throw new Error("backupRef must be a stable backup reference");
}

function receiptId(operation: "migrate" | "rollback", context: MigrationRunContext, workspaceId: string): string {
  return createHash("sha256").update(`${operation}\n${context.waveId}\n${workspaceId}\n${context.releaseId}\n${context.migrationChecksum}`).digest("hex").slice(0, 32);
}

/**
 * Privileged runner boundary. It carries no database credentials; the injected
 * executor owns that privilege. Every attempt is health-gated, identity-bound,
 * schema-checked and represented by durable audit receipts.
 */
export class AuditedWorkspaceMigrationRunner implements WorkspaceMigrationRunner {
  constructor(
    private readonly executor: WorkspaceMigrationExecutor,
    private readonly health: WorkspaceMigrationHealthGate,
    private readonly audit: MigrationAuditSink,
    private readonly context: MigrationRunContext,
    private readonly clock: () => string = () => new Date().toISOString(),
  ) {
    token(context.waveId, "waveId"); token(context.releaseId, "releaseId"); token(context.operator, "operator");
    token(context.migrationChecksum, "migrationChecksum");
    if (!context.reason.trim()) throw new Error("migration reason is required");
  }

  async apply(input: MigrationRunInput): Promise<MigrationRunResult> {
    inputValid(input);
    const at = this.clock();
    if (!ISO.test(at) || Number.isNaN(Date.parse(at))) throw new Error("migration clock must return an ISO-8601 UTC timestamp");
    const bound = { ...input, ...this.context };
    const id = receiptId("migrate", this.context, input.workspaceId);
    await this.audit.append({ receiptId: id, operation: "migrate", phase: "started", at, context: this.context, input });
    try {
      await this.health.before(bound);
      const result = await this.executor.apply(bound);
      if (result.databaseName !== input.databaseName) throw new Error("migration executor used a different workspace database");
      if (result.schemaRevision !== input.expectedSchemaRevision) throw new Error("migration executor returned an unapproved schema revision");
      await this.health.after({ ...bound, ...result });
      await this.audit.append({ receiptId: id, operation: "migrate", phase: "completed", at: this.clock(), context: this.context, input, result });
      return result;
    } catch (error) {
      await this.audit.append({ receiptId: id, operation: "migrate", phase: "failed", at: this.clock(), context: this.context, input, error: error instanceof Error ? error.message : String(error) });
      throw error;
    }
  }
}

/** Restores one explicitly named workspace from one approved backup reference. */
export class AuditedWorkspaceMigrationRollback {
  constructor(
    private readonly executor: WorkspaceMigrationRollbackExecutor,
    private readonly health: WorkspaceMigrationHealthGate,
    private readonly audit: MigrationAuditSink,
    private readonly context: MigrationRunContext,
    private readonly clock: () => string = () => new Date().toISOString(),
  ) {
    token(context.waveId, "waveId"); token(context.releaseId, "releaseId"); token(context.operator, "operator");
    token(context.migrationChecksum, "migrationChecksum");
    if (!context.reason.trim()) throw new Error("rollback reason is required");
  }

  async restore(input: MigrationRollbackInput): Promise<MigrationRunResult> {
    rollbackInputValid(input);
    const at = this.clock();
    if (!ISO.test(at) || Number.isNaN(Date.parse(at))) throw new Error("rollback clock must return an ISO-8601 UTC timestamp");
    const bound = { ...input, ...this.context };
    const id = receiptId("rollback", this.context, input.workspaceId);
    await this.audit.append({ receiptId: id, operation: "rollback", phase: "started", at, context: this.context, input });
    try {
      await this.health.before(bound);
      const result = await this.executor.restore(bound);
      if (result.databaseName !== input.databaseName) throw new Error("rollback executor used a different workspace database");
      if (result.schemaRevision !== input.expectedSchemaRevision) throw new Error("rollback executor returned an unapproved schema revision");
      await this.health.after({ ...bound, ...result });
      await this.audit.append({ receiptId: id, operation: "rollback", phase: "completed", at: this.clock(), context: this.context, input, result });
      return result;
    } catch (error) {
      await this.audit.append({ receiptId: id, operation: "rollback", phase: "failed", at: this.clock(), context: this.context, input, error: error instanceof Error ? error.message : String(error) });
      throw error;
    }
  }
}

export class InMemoryMigrationAuditSink implements MigrationAuditSink {
  readonly receipts: MigrationAuditReceipt[] = [];
  async append(receipt: MigrationAuditReceipt): Promise<void> { this.receipts.push(structuredClone(receipt)); }
}

export const noOpMigrationHealthGate: WorkspaceMigrationHealthGate = { before: async () => {}, after: async () => {} };
