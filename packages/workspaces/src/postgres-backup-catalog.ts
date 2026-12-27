import postgres, { type Sql } from "postgres";
import { validateWorkspaceBackupRecord, type WorkspaceBackupCatalog, type WorkspaceBackupRecord } from "./backup.ts";

export class PostgresWorkspaceBackupCatalog implements WorkspaceBackupCatalog {
  constructor(private readonly sql: Sql) {}

  async ensureSchema(): Promise<void> {
    await this.sql`
      CREATE TABLE IF NOT EXISTS public.workspace_backup_catalog (
        backup_ref TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        database_name TEXT NOT NULL,
        encryption_key_ref TEXT NOT NULL,
        completed_at TIMESTAMPTZ NOT NULL,
        retention_until TIMESTAMPTZ NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('completed', 'expired', 'revoked')),
        body JSONB NOT NULL
      )
    `;
    await this.sql`CREATE INDEX IF NOT EXISTS workspace_backup_catalog_workspace_idx ON public.workspace_backup_catalog (workspace_id, completed_at)`;
  }

  async find(backupRef: string): Promise<WorkspaceBackupRecord | null> {
    const [row] = await this.sql<{ body: unknown }[]>`SELECT body FROM public.workspace_backup_catalog WHERE backup_ref = ${backupRef}`;
    if (!row) return null;
    return (typeof row.body === "string" ? JSON.parse(row.body) : row.body) as WorkspaceBackupRecord;
  }

  async save(record: WorkspaceBackupRecord): Promise<void> {
    validateWorkspaceBackupRecord(record);
    await this.sql`
      INSERT INTO public.workspace_backup_catalog (backup_ref, workspace_id, database_name, encryption_key_ref, completed_at, retention_until, status, body)
      VALUES (${record.backupRef}, ${record.workspaceId}, ${record.databaseName}, ${record.encryptionKeyRef}, ${record.completedAt}, ${record.retentionUntil}, ${record.status}, ${this.sql.json(record as never)})
      ON CONFLICT (backup_ref) DO UPDATE SET
        workspace_id = EXCLUDED.workspace_id, database_name = EXCLUDED.database_name,
        encryption_key_ref = EXCLUDED.encryption_key_ref, completed_at = EXCLUDED.completed_at,
        retention_until = EXCLUDED.retention_until, status = EXCLUDED.status, body = EXCLUDED.body
    `;
  }
}

export function postgresWorkspaceBackupCatalog(url: string): { catalog: PostgresWorkspaceBackupCatalog; close: () => Promise<void> } {
  const sql = postgres(url, { max: 4, onnotice: () => undefined });
  return { catalog: new PostgresWorkspaceBackupCatalog(sql), close: () => sql.end() };
}
