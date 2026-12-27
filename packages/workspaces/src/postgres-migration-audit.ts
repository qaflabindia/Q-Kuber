import postgres, { type Sql } from "postgres";
import type { MigrationAuditReceipt, MigrationAuditSink } from "./migration-runner.ts";

/** Durable append-only audit sink for privileged migration attempts. */
export class PostgresMigrationAuditSink implements MigrationAuditSink {
  constructor(private readonly sql: Sql) {}

  async ensureSchema(): Promise<void> {
    await this.sql`
      CREATE TABLE IF NOT EXISTS public.workspace_migration_audit (
        receipt_id TEXT NOT NULL,
        phase TEXT NOT NULL CHECK (phase IN ('started', 'completed', 'failed')),
        wave_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        at TIMESTAMPTZ NOT NULL,
        body JSONB NOT NULL,
        PRIMARY KEY (receipt_id, phase)
      )
    `;
    await this.sql`CREATE INDEX IF NOT EXISTS workspace_migration_audit_workspace_idx ON public.workspace_migration_audit (workspace_id, at)`;
  }

  async append(receipt: MigrationAuditReceipt): Promise<void> {
    await this.sql`
      INSERT INTO public.workspace_migration_audit (receipt_id, phase, wave_id, workspace_id, at, body)
      VALUES (${receipt.receiptId}, ${receipt.phase}, ${receipt.context.waveId}, ${receipt.input.workspaceId}, ${receipt.at}, ${this.sql.json(receipt as never)})
      ON CONFLICT (receipt_id, phase) DO NOTHING
    `;
  }

  async list(receiptId: string): Promise<MigrationAuditReceipt[]> {
    const rows = await this.sql<{ body: unknown }[]>`
      SELECT body FROM public.workspace_migration_audit WHERE receipt_id = ${receiptId}
      ORDER BY at, CASE phase WHEN 'started' THEN 0 WHEN 'completed' THEN 1 ELSE 2 END
    `;
    return rows.map((row) => (typeof row.body === "string" ? JSON.parse(row.body) as MigrationAuditReceipt : row.body as MigrationAuditReceipt));
  }
}

export function postgresMigrationAuditSink(url: string): { sink: PostgresMigrationAuditSink; close: () => Promise<void> } {
  const sql = postgres(url, { max: 4, onnotice: () => undefined });
  return { sink: new PostgresMigrationAuditSink(sql), close: () => sql.end() };
}
