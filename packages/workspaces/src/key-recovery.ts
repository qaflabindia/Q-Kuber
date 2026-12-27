import { createHash } from "node:crypto";

export interface WorkspaceKeyRecoveryContext {
  tenantId: string;
  workspaceId: string;
  encryptionKeyRef: string;
  backupRef: string;
  operator: string;
  reason: string;
}

export interface WorkspaceKeyRecoveryProvider {
  recover(input: WorkspaceKeyRecoveryContext): Promise<{ encryptionKeyRef: string; keyVersion: number }>;
}

export type WorkspaceKeyRecoveryPhase = "started" | "completed" | "failed";
export interface WorkspaceKeyRecoveryReceipt {
  receiptId: string;
  phase: WorkspaceKeyRecoveryPhase;
  at: string;
  context: WorkspaceKeyRecoveryContext;
  keyVersion?: number;
  error?: string;
}

export interface WorkspaceKeyRecoveryAuditSink {
  append(receipt: WorkspaceKeyRecoveryReceipt): Promise<void>;
}

const TOKEN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const REF = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;
function validContext(context: WorkspaceKeyRecoveryContext): void {
  if (!TOKEN.test(context.tenantId) || !TOKEN.test(context.workspaceId) || !TOKEN.test(context.operator)) throw new Error("key recovery identity is invalid");
  if (!REF.test(context.encryptionKeyRef) || !REF.test(context.backupRef)) throw new Error("key recovery reference is invalid");
  if (!context.reason.trim()) throw new Error("key recovery reason is required");
}
function receiptId(context: WorkspaceKeyRecoveryContext): string {
  return createHash("sha256").update(`${context.workspaceId}\n${context.encryptionKeyRef}\n${context.backupRef}`).digest("hex").slice(0, 32);
}

/** Recovers a KMS key reference only; raw key material never crosses this API. */
export class AuditedWorkspaceKeyRecovery {
  constructor(private readonly provider: WorkspaceKeyRecoveryProvider, private readonly audit: WorkspaceKeyRecoveryAuditSink, private readonly clock: () => string = () => new Date().toISOString()) {}

  async recover(context: WorkspaceKeyRecoveryContext): Promise<{ encryptionKeyRef: string; keyVersion: number }> {
    validContext(context);
    const at = this.clock(); if (!ISO.test(at) || Number.isNaN(Date.parse(at))) throw new Error("key recovery clock must return an ISO-8601 UTC timestamp");
    const id = receiptId(context);
    await this.audit.append({ receiptId: id, phase: "started", at, context });
    try {
      const result = await this.provider.recover(context);
      if (result.encryptionKeyRef !== context.encryptionKeyRef) throw new Error("key recovery returned a different workspace key reference");
      if (!Number.isSafeInteger(result.keyVersion) || result.keyVersion <= 0) throw new Error("key recovery returned an invalid key version");
      await this.audit.append({ receiptId: id, phase: "completed", at: this.clock(), context, keyVersion: result.keyVersion });
      return result;
    } catch (error) {
      await this.audit.append({ receiptId: id, phase: "failed", at: this.clock(), context, error: error instanceof Error ? error.message : String(error) });
      throw error;
    }
  }
}

export class InMemoryWorkspaceKeyRecoveryAudit implements WorkspaceKeyRecoveryAuditSink {
  readonly receipts: WorkspaceKeyRecoveryReceipt[] = [];
  async append(receipt: WorkspaceKeyRecoveryReceipt): Promise<void> { this.receipts.push(structuredClone(receipt)); }
}
