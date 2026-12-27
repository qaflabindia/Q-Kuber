import { AsyncLocalStorage } from "node:async_hooks";
import postgres, { type Sql, type TransactionSql } from "postgres";
import type { WorkspaceRecord } from "./index.ts";
import type { WorkspaceRegistry } from "./provisioner.ts";

/**
 * Control-plane registry backed by PostgreSQL. The database passed here must
 * be the control-plane database, never a tenant financial workspace. The
 * table contains routing and lifecycle metadata only; it has no journals,
 * evidence or other tenant business data.
 */
export class PostgresWorkspaceRegistry implements WorkspaceRegistry {
  private readonly transaction = new AsyncLocalStorage<TransactionSql>();

  constructor(private readonly sql: Sql) {}

  async ensureSchema(): Promise<void> {
    await this.sql`
      CREATE TABLE IF NOT EXISTS public.workspace_registry (
        idempotency_digest TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL UNIQUE,
        body JSONB NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `;
    await this.sql`CREATE INDEX IF NOT EXISTS workspace_registry_tenant_idx ON public.workspace_registry (tenant_id)`;
  }

  /**
   * A transaction-scoped advisory lock prevents two application instances
   * from cloning the same workspace concurrently. Registry reads/writes made
   * by the provisioner run on the same reserved connection and transaction.
   */
  async withIdempotencyLock<T>(digest: string, task: () => Promise<T>): Promise<T> {
    // `Sql.begin` owns the connection for the full callback. A reserved
    // postgres handle is callable but does not expose `begin()` in the
    // current driver, so using it here would fail at runtime before any
    // onboarding side effect could start.
    return this.sql.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtextextended(${digest}, 0))`;
      return this.transaction.run(tx, task);
    }) as Promise<T>;
  }

  private executor(): Sql | TransactionSql { return this.transaction.getStore() ?? this.sql; }

  async findByDigest(digest: string): Promise<WorkspaceRecord | null> {
    const [row] = await this.executor()<[{ body: unknown }]>`SELECT body FROM public.workspace_registry WHERE idempotency_digest = ${digest}`;
    if (!row) return null;
    return decodeRecord(row.body);
  }

  async listByTenant(tenantId: string): Promise<WorkspaceRecord[]> {
    const rows = await this.executor()<[{ body: unknown }]>`SELECT body FROM public.workspace_registry WHERE tenant_id = ${tenantId} ORDER BY updated_at, workspace_id`;
    return rows.map((row) => decodeRecord(row.body));
  }

  async findByWorkspaceId(workspaceId: string): Promise<WorkspaceRecord | null> {
    const [row] = await this.executor()<[{ body: unknown }]>`SELECT body FROM public.workspace_registry WHERE workspace_id = ${workspaceId}`;
    return row ? decodeRecord(row.body) : null;
  }

  async save(record: WorkspaceRecord): Promise<void> {
    const body = JSON.parse(JSON.stringify(record)) as Record<string, string>;
    await this.executor()`
      INSERT INTO public.workspace_registry (idempotency_digest, tenant_id, workspace_id, body)
      VALUES (${record.idempotencyDigest}, ${record.tenantId}, ${record.workspaceId}, ${this.executor().json(body)})
      ON CONFLICT (idempotency_digest) DO UPDATE SET
        tenant_id = EXCLUDED.tenant_id,
        workspace_id = EXCLUDED.workspace_id,
        body = EXCLUDED.body,
        updated_at = now()
    `;
  }
}

function decodeRecord(body: unknown): WorkspaceRecord {
  const record = typeof body === "string" ? JSON.parse(body) as unknown : body;
  if (!record || typeof record !== "object" || typeof (record as { workspaceId?: unknown }).workspaceId !== "string") {
    throw new Error("workspace registry contains an invalid workspace record");
  }
  return record as WorkspaceRecord;
}

/** Creates a control-plane registry from a PostgreSQL connection string. */
export function postgresWorkspaceRegistry(url: string): PostgresWorkspaceRegistry {
  return new PostgresWorkspaceRegistry(postgres(url, { max: 4, onnotice: () => undefined }));
}

