import postgres, { type Sql } from "postgres";
import type { WorkspaceKeyRecoveryAuditSink, WorkspaceKeyRecoveryReceipt } from "./key-recovery.ts";

export class PostgresWorkspaceKeyRecoveryAudit implements WorkspaceKeyRecoveryAuditSink {
  constructor(private readonly sql: Sql) {}
  async ensureSchema(): Promise<void> {
    await this.sql`
      CREATE TABLE IF NOT EXISTS public.workspace_key_recovery_audit (
        receipt_id TEXT NOT NULL,
        phase TEXT NOT NULL CHECK (phase IN ('started', 'completed', 'failed')),
        workspace_id TEXT NOT NULL,
        encryption_key_ref TEXT NOT NULL,
        backup_ref TEXT NOT NULL,
        at TIMESTAMPTZ NOT NULL,
        body JSONB NOT NULL,
        PRIMARY KEY (receipt_id, phase)
      )
    `;
    await this.sql`CREATE INDEX IF NOT EXISTS workspace_key_recovery_audit_workspace_idx ON public.workspace_key_recovery_audit (workspace_id, at)`;
  }
  async append(receipt: WorkspaceKeyRecoveryReceipt): Promise<void> {
    await this.sql`
      INSERT INTO public.workspace_key_recovery_audit (receipt_id, phase, workspace_id, encryption_key_ref, backup_ref, at, body)
      VALUES (${receipt.receiptId}, ${receipt.phase}, ${receipt.context.workspaceId}, ${receipt.context.encryptionKeyRef}, ${receipt.context.backupRef}, ${receipt.at}, ${this.sql.json(receipt as never)})
      ON CONFLICT (receipt_id, phase) DO NOTHING
    `;
  }
  async list(receiptId: string): Promise<WorkspaceKeyRecoveryReceipt[]> {
    const rows = await this.sql<{ body: unknown }[]>`SELECT body FROM public.workspace_key_recovery_audit WHERE receipt_id = ${receiptId} ORDER BY at, CASE phase WHEN 'started' THEN 0 WHEN 'completed' THEN 1 ELSE 2 END`;
    return rows.map((row) => (typeof row.body === "string" ? JSON.parse(row.body) as WorkspaceKeyRecoveryReceipt : row.body as WorkspaceKeyRecoveryReceipt));
  }
}

export function postgresWorkspaceKeyRecoveryAudit(url: string): { audit: PostgresWorkspaceKeyRecoveryAudit; close: () => Promise<void> } {
  const sql = postgres(url, { max: 4, onnotice: () => undefined });
  return { audit: new PostgresWorkspaceKeyRecoveryAudit(sql), close: () => sql.end() };
}
