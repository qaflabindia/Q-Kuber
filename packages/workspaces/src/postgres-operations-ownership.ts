import postgres, { type Sql } from "postgres";
import { validateOperationalOwnership, type OperationalOwnershipCatalog, type OperationalResponsibility, type WorkspaceOperationalOwnership } from "./operations-ownership.ts";

export class PostgresOperationalOwnershipCatalog implements OperationalOwnershipCatalog {
  constructor(private readonly sql: Sql) {}
  async ensureSchema(): Promise<void> {
    await this.sql`
      CREATE TABLE IF NOT EXISTS public.workspace_operational_ownership (
        ownership_id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        responsibility TEXT NOT NULL CHECK (responsibility IN ('migration', 'backup', 'key-recovery', 'incident')),
        owner_id TEXT NOT NULL,
        team_id TEXT NOT NULL,
        escalation_policy_ref TEXT NOT NULL,
        runbook_ref TEXT NOT NULL,
        active_from TIMESTAMPTZ NOT NULL,
        active_until TIMESTAMPTZ,
        acknowledged_at TIMESTAMPTZ NOT NULL,
        body JSONB NOT NULL,
        UNIQUE (workspace_id, responsibility)
      )
    `;
  }
  async find(input: { workspaceId: string; responsibility: OperationalResponsibility }): Promise<WorkspaceOperationalOwnership | null> {
    const [row] = await this.sql<{ body: unknown }[]>`SELECT body FROM public.workspace_operational_ownership WHERE workspace_id = ${input.workspaceId} AND responsibility = ${input.responsibility}`;
    if (!row) return null;
    return (typeof row.body === "string" ? JSON.parse(row.body) : row.body) as WorkspaceOperationalOwnership;
  }
  async save(record: WorkspaceOperationalOwnership): Promise<void> {
    validateOperationalOwnership(record);
    await this.sql`
      INSERT INTO public.workspace_operational_ownership (ownership_id, workspace_id, responsibility, owner_id, team_id, escalation_policy_ref, runbook_ref, active_from, active_until, acknowledged_at, body)
      VALUES (${record.ownershipId}, ${record.workspaceId}, ${record.responsibility}, ${record.ownerId}, ${record.teamId}, ${record.escalationPolicyRef}, ${record.runbookRef}, ${record.activeFrom}, ${record.activeUntil ?? null}, ${record.acknowledgedAt}, ${this.sql.json(record as never)})
      ON CONFLICT (workspace_id, responsibility) DO UPDATE SET
        ownership_id = EXCLUDED.ownership_id, owner_id = EXCLUDED.owner_id, team_id = EXCLUDED.team_id,
        escalation_policy_ref = EXCLUDED.escalation_policy_ref, runbook_ref = EXCLUDED.runbook_ref,
        active_from = EXCLUDED.active_from, active_until = EXCLUDED.active_until,
        acknowledged_at = EXCLUDED.acknowledged_at, body = EXCLUDED.body
    `;
  }
}

export function postgresOperationalOwnershipCatalog(url: string): { catalog: PostgresOperationalOwnershipCatalog; close: () => Promise<void> } {
  const sql = postgres(url, { max: 4, onnotice: () => undefined });
  return { catalog: new PostgresOperationalOwnershipCatalog(sql), close: () => sql.end() };
}
