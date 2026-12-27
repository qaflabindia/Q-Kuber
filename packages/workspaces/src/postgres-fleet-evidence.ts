import postgres, { type Sql } from "postgres";
import type { FleetEvidenceStore, FleetMigrationAssessment, FleetMigrationObservation } from "./fleet-gate.ts";

export class PostgresFleetEvidenceStore implements FleetEvidenceStore {
  constructor(private readonly sql: Sql) {}
  async ensureSchema(): Promise<void> {
    await this.sql`
      CREATE TABLE IF NOT EXISTS public.workspace_fleet_migration_evidence (
        wave_id TEXT PRIMARY KEY,
        release_id TEXT NOT NULL,
        observed_at TIMESTAMPTZ NOT NULL,
        passed BOOLEAN NOT NULL,
        failure_rate DOUBLE PRECISION NOT NULL,
        observation JSONB NOT NULL,
        assessment JSONB NOT NULL,
        recorded_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `;
  }
  async save(observation: FleetMigrationObservation, assessment: FleetMigrationAssessment): Promise<void> {
    await this.sql`
      INSERT INTO public.workspace_fleet_migration_evidence (wave_id, release_id, observed_at, passed, failure_rate, observation, assessment)
      VALUES (${observation.waveId}, ${observation.releaseId}, ${observation.observedAt}, ${assessment.passed}, ${assessment.failureRate}, ${this.sql.json(observation as never)}, ${this.sql.json(assessment as never)})
      ON CONFLICT (wave_id) DO UPDATE SET release_id = EXCLUDED.release_id, observed_at = EXCLUDED.observed_at,
        passed = EXCLUDED.passed, failure_rate = EXCLUDED.failure_rate, observation = EXCLUDED.observation,
        assessment = EXCLUDED.assessment, recorded_at = now()
    `;
  }
  async find(waveId: string): Promise<{ observation: FleetMigrationObservation; assessment: FleetMigrationAssessment } | null> {
    const [row] = await this.sql<{ observation: unknown; assessment: unknown }[]>`SELECT observation, assessment FROM public.workspace_fleet_migration_evidence WHERE wave_id = ${waveId}`;
    if (!row) return null;
    return { observation: (typeof row.observation === "string" ? JSON.parse(row.observation) : row.observation) as FleetMigrationObservation,
      assessment: (typeof row.assessment === "string" ? JSON.parse(row.assessment) : row.assessment) as FleetMigrationAssessment };
  }
}

export function postgresFleetEvidenceStore(url: string): { store: PostgresFleetEvidenceStore; close: () => Promise<void> } {
  const sql = postgres(url, { max: 4, onnotice: () => undefined });
  return { store: new PostgresFleetEvidenceStore(sql), close: () => sql.end() };
}
