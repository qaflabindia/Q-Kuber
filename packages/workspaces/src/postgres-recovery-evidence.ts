import postgres, { type Sql } from "postgres";
import type { RecoveryAssessment, RecoveryDrillObservation, RecoveryEvidenceStore } from "./recovery.ts";

export class PostgresRecoveryEvidenceStore implements RecoveryEvidenceStore {
  constructor(private readonly sql: Sql) {}

  async ensureSchema(): Promise<void> {
    await this.sql`
      CREATE TABLE IF NOT EXISTS public.workspace_recovery_evidence (
        drill_id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        backup_ref TEXT NOT NULL,
        passed BOOLEAN NOT NULL,
        rpo_seconds DOUBLE PRECISION NOT NULL,
        rto_seconds DOUBLE PRECISION NOT NULL,
        observation JSONB NOT NULL,
        assessment JSONB NOT NULL,
        recorded_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `;
    await this.sql`CREATE INDEX IF NOT EXISTS workspace_recovery_evidence_workspace_idx ON public.workspace_recovery_evidence (workspace_id, recorded_at)`;
  }

  async save(observation: RecoveryDrillObservation, assessment: RecoveryAssessment): Promise<void> {
    await this.sql`
      INSERT INTO public.workspace_recovery_evidence (drill_id, workspace_id, backup_ref, passed, rpo_seconds, rto_seconds, observation, assessment)
      VALUES (${observation.drillId}, ${observation.workspaceId}, ${observation.backupRef}, ${assessment.passed}, ${assessment.rpoSeconds}, ${assessment.rtoSeconds}, ${this.sql.json(observation as never)}, ${this.sql.json(assessment as never)})
      ON CONFLICT (drill_id) DO UPDATE SET
        workspace_id = EXCLUDED.workspace_id, backup_ref = EXCLUDED.backup_ref, passed = EXCLUDED.passed,
        rpo_seconds = EXCLUDED.rpo_seconds, rto_seconds = EXCLUDED.rto_seconds,
        observation = EXCLUDED.observation, assessment = EXCLUDED.assessment, recorded_at = now()
    `;
  }

  async find(drillId: string): Promise<{ observation: RecoveryDrillObservation; assessment: RecoveryAssessment } | null> {
    const [row] = await this.sql<{ observation: unknown; assessment: unknown }[]>`SELECT observation, assessment FROM public.workspace_recovery_evidence WHERE drill_id = ${drillId}`;
    if (!row) return null;
    return { observation: (typeof row.observation === "string" ? JSON.parse(row.observation) : row.observation) as RecoveryDrillObservation,
      assessment: (typeof row.assessment === "string" ? JSON.parse(row.assessment) : row.assessment) as RecoveryAssessment };
  }
}

export function postgresRecoveryEvidenceStore(url: string): { store: PostgresRecoveryEvidenceStore; close: () => Promise<void> } {
  const sql = postgres(url, { max: 4, onnotice: () => undefined });
  return { store: new PostgresRecoveryEvidenceStore(sql), close: () => sql.end() };
}
