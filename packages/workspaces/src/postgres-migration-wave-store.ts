import postgres, { type Sql } from "postgres";
import { MigrationWaveConflictError, type WorkspaceMigrationWave, type WorkspaceMigrationWaveStore } from "./migration-wave.ts";

/** Durable control-plane persistence for migration waves. No tenant business data is stored here. */
export class PostgresMigrationWaveStore implements WorkspaceMigrationWaveStore {
  constructor(private readonly sql: Sql) {}

  async ensureSchema(): Promise<void> {
    await this.sql`
      CREATE TABLE IF NOT EXISTS public.workspace_migration_waves (
        wave_id TEXT PRIMARY KEY,
        state TEXT NOT NULL CHECK (state IN ('planned', 'running', 'paused', 'completed', 'failed')),
        version BIGINT NOT NULL,
        body JSONB NOT NULL,
        created_at TIMESTAMPTZ NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL
      )
    `;
    await this.sql`CREATE INDEX IF NOT EXISTS workspace_migration_waves_state_idx ON public.workspace_migration_waves (state, updated_at)`;
  }

  async find(waveId: string): Promise<WorkspaceMigrationWave | null> {
    const [row] = await this.sql<{ body: unknown; version: number | string }[]>`
      SELECT body, version FROM public.workspace_migration_waves WHERE wave_id = ${waveId}
    `;
    if (!row) return null;
    const wave = decodeWave(row.body);
    const version = Number(row.version);
    if (!Number.isSafeInteger(version) || wave.version !== version) throw new Error(`migration wave ${waveId} has an invalid persisted revision`);
    return wave;
  }

  async save(wave: WorkspaceMigrationWave, expectedVersion?: number): Promise<void> {
    if (expectedVersion === undefined) {
      const body = JSON.parse(JSON.stringify(wave)) as Record<string, unknown>;
      await this.sql`
        INSERT INTO public.workspace_migration_waves (wave_id, state, version, body, created_at, updated_at)
        VALUES (${wave.waveId}, ${wave.state}, ${wave.version}, ${this.sql.json(body as never)}, ${wave.createdAt}, ${wave.updatedAt})
      `;
      return;
    }
    if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 0) throw new Error("migration wave revision is invalid");
    const nextVersion = expectedVersion + 1;
    const body = JSON.parse(JSON.stringify({ ...wave, version: nextVersion })) as Record<string, unknown>;
    const result = await this.sql`
      UPDATE public.workspace_migration_waves
      SET state = ${wave.state}, version = ${nextVersion}, body = ${this.sql.json(body as never)}, updated_at = ${wave.updatedAt}
      WHERE wave_id = ${wave.waveId} AND version = ${expectedVersion}
    `;
    if (result.count !== 1) throw new MigrationWaveConflictError(wave.waveId);
    wave.version = nextVersion;
  }
}

function decodeWave(body: unknown): WorkspaceMigrationWave {
  const wave = typeof body === "string" ? JSON.parse(body) as unknown : body;
  if (!wave || typeof wave !== "object" || typeof (wave as { waveId?: unknown }).waveId !== "string") throw new Error("migration wave store contains an invalid record");
  return wave as WorkspaceMigrationWave;
}

export function postgresMigrationWaveStore(url: string): { store: PostgresMigrationWaveStore; close: () => Promise<void> } {
  const sql = postgres(url, { max: 4, onnotice: () => undefined });
  return { store: new PostgresMigrationWaveStore(sql), close: () => sql.end() };
}
