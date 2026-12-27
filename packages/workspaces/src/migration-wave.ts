import {
  transitionWorkspace,
  type WorkspaceRecord,
  type WorkspaceRegistry,
} from "./index.ts";
import type { WorkspaceMigrationProvider } from "./infrastructure.ts";

export const MIGRATION_WAVE_STATES = ["planned", "running", "paused", "completed", "failed"] as const;
export type MigrationWaveState = (typeof MIGRATION_WAVE_STATES)[number];

export interface WorkspaceMigrationOutcome {
  workspaceId: string;
  tenantId: string;
  state: "pending" | "applied" | "failed";
  startedAt?: string;
  finishedAt?: string;
  schemaRevision?: string;
  error?: string;
}

export interface WorkspaceMigrationWave {
  waveId: string;
  releaseId: string;
  templateRevision: string;
  expectedSchemaRevision: string;
  migrationChecksum: string;
  workspaceIds: string[];
  state: MigrationWaveState;
  outcomes: Record<string, WorkspaceMigrationOutcome>;
  createdAt: string;
  updatedAt: string;
  pauseReason?: string;
  /** Monotonic control-plane revision used for compare-and-set updates. */
  version: number;
}

export interface WorkspaceMigrationWaveStore {
  find(waveId: string): Promise<WorkspaceMigrationWave | null>;
  save(wave: WorkspaceMigrationWave, expectedVersion?: number): Promise<void>;
}

export class MigrationWaveConflictError extends Error {
  constructor(waveId: string) { super(`migration wave ${waveId} changed concurrently`); this.name = "MigrationWaveConflictError"; }
}

function clone(wave: WorkspaceMigrationWave): WorkspaceMigrationWave {
  return { ...wave, workspaceIds: [...wave.workspaceIds], outcomes: Object.fromEntries(Object.entries(wave.outcomes).map(([id, outcome]) => [id, { ...outcome }])) };
}

function token(value: string, field: string): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value)) throw new Error(`${field} must be a stable release token`);
  return value;
}

function timestamp(value: string): string {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value) || Number.isNaN(Date.parse(value))) throw new Error("migration wave timestamp must be ISO-8601 UTC");
  return value;
}

/**
 * Auditable, bounded migration rollout over explicitly named workspaces. The
 * controller never discovers databases by tenant input: every target is
 * resolved through the control-plane registry and the provider receives the
 * resolved WorkspaceRecord.
 */
export class WorkspaceMigrationWaveController {
  private readonly runLocks = new Map<string, Promise<void>>();

  constructor(
    private readonly registry: WorkspaceRegistry,
    private readonly migrations: WorkspaceMigrationProvider,
    private readonly store: WorkspaceMigrationWaveStore,
  ) {}

  async create(input: {
    waveId: string;
    releaseId: string;
    templateRevision: string;
    expectedSchemaRevision: string;
    migrationChecksum: string;
    workspaceIds: string[];
    now: string;
  }): Promise<WorkspaceMigrationWave> {
    token(input.waveId, "waveId"); token(input.releaseId, "releaseId"); token(input.templateRevision, "templateRevision");
    token(input.expectedSchemaRevision, "expectedSchemaRevision"); token(input.migrationChecksum, "migrationChecksum"); timestamp(input.now);
    if (!input.workspaceIds.length || new Set(input.workspaceIds).size !== input.workspaceIds.length) throw new Error("migration wave requires unique workspace ids");
    const records = await Promise.all(input.workspaceIds.map((id) => this.registry.findByWorkspaceId(id)));
    if (records.some((record) => !record)) throw new Error("migration wave contains an unknown workspace");
    if (records.some((record) => record!.state !== "ready" && record!.state !== "upgrade_required")) throw new Error("migration wave contains a workspace that is not migratable");
    if (await this.store.find(input.waveId)) throw new Error(`migration wave ${input.waveId} already exists`);
    const outcomes = Object.fromEntries(records.map((record) => [record!.workspaceId, {
      workspaceId: record!.workspaceId, tenantId: record!.tenantId, state: "pending" as const,
    }]));
    const wave: WorkspaceMigrationWave = { waveId: input.waveId, releaseId: input.releaseId, templateRevision: input.templateRevision,
      expectedSchemaRevision: input.expectedSchemaRevision, migrationChecksum: input.migrationChecksum, workspaceIds: [...input.workspaceIds],
      state: "planned", outcomes, createdAt: input.now, updatedAt: input.now, version: 0 };
    await this.store.save(wave);
    return clone(wave);
  }

  async pause(waveId: string, reason: string, now: string): Promise<WorkspaceMigrationWave> {
    timestamp(now); if (!reason.trim()) throw new Error("pause reason is required");
    const wave = await this.require(waveId);
    if (wave.state === "completed" || wave.state === "failed") throw new Error(`cannot pause a ${wave.state} migration wave`);
    const expectedVersion = wave.version;
    wave.state = "paused"; wave.pauseReason = reason; wave.updatedAt = now;
    await this.store.save(wave, expectedVersion); return clone(wave);
  }

  async resume(waveId: string, now: string): Promise<WorkspaceMigrationWave> {
    timestamp(now); const wave = await this.require(waveId);
    if (wave.state !== "paused") throw new Error(`migration wave ${waveId} is not paused`);
    const expectedVersion = wave.version;
    wave.state = "planned"; wave.pauseReason = undefined; wave.updatedAt = now;
    await this.store.save(wave, expectedVersion); return clone(wave);
  }

  async run(waveId: string, now: string): Promise<WorkspaceMigrationWave> {
    const previous = this.runLocks.get(waveId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => { release = resolve; });
    this.runLocks.set(waveId, current);
    await previous;
    try { return await this.runOnce(waveId, now); }
    finally { release(); if (this.runLocks.get(waveId) === current) this.runLocks.delete(waveId); }
  }

  private async runOnce(waveId: string, now: string): Promise<WorkspaceMigrationWave> {
    timestamp(now); let wave = await this.require(waveId);
    if (wave.state === "completed") return clone(wave);
    if (wave.state === "paused") return clone(wave);
    if (wave.state === "failed") throw new Error(`migration wave ${waveId} failed; create a new wave after review`);
    const startingVersion = wave.version;
    wave.state = "running"; wave.updatedAt = now; await this.store.save(wave, startingVersion);

    for (const workspaceId of wave.workspaceIds) {
      wave = await this.require(waveId);
      if (wave.state === "paused") return clone(wave);
      const outcome = wave.outcomes[workspaceId]!;
      if (outcome.state === "applied") continue;
      const record = await this.registry.findByWorkspaceId(workspaceId);
      if (!record || (record.state !== "ready" && record.state !== "upgrade_required")) {
        outcome.state = "failed"; outcome.error = "workspace is no longer migratable"; outcome.finishedAt = now;
        const expectedVersion = wave.version;
        wave.state = "failed"; wave.updatedAt = now; await this.store.save(wave, expectedVersion); return clone(wave);
      }
      outcome.state = "pending"; outcome.startedAt = now;
      try {
        const migrating = record.state === "ready" ? transitionWorkspace(record, "upgrade_required", now) : record;
        if (migrating !== record) await this.registry.save(migrating);
        const result = await this.migrations.apply({ workspace: migrating, templateRevision: wave.templateRevision });
        if (result.schemaRevision !== wave.expectedSchemaRevision) throw new Error("migration returned an unapproved schema revision");
        const current = await this.registry.findByWorkspaceId(workspaceId);
        if (!current) throw new Error("workspace disappeared during migration");
        await this.registry.save(transitionWorkspace(current, "ready", now, result.schemaRevision));
        outcome.state = "applied"; outcome.schemaRevision = result.schemaRevision; outcome.finishedAt = now;
      } catch (error) {
        outcome.state = "failed"; outcome.error = error instanceof Error ? error.message : String(error); outcome.finishedAt = now;
        const expectedVersion = wave.version;
        wave.state = "failed"; wave.updatedAt = now; await this.store.save(wave, expectedVersion); return clone(wave);
      }
      const latest = await this.require(waveId);
      latest.outcomes[workspaceId] = { ...outcome };
      latest.updatedAt = now;
      const latestVersion = latest.version;
      if (latest.state === "paused") { await this.store.save(latest, latestVersion); return clone(latest); }
      wave = latest;
      await this.store.save(wave, latestVersion);
    }
    const expectedVersion = wave.version;
    wave.state = "completed"; wave.updatedAt = now; await this.store.save(wave, expectedVersion); return clone(wave);
  }

  private async require(waveId: string): Promise<WorkspaceMigrationWave> {
    token(waveId, "waveId"); const wave = await this.store.find(waveId);
    if (!wave) throw new Error(`migration wave ${waveId} not found`);
    return clone(wave);
  }
}

export class InMemoryMigrationWaveStore implements WorkspaceMigrationWaveStore {
  private readonly waves = new Map<string, WorkspaceMigrationWave>();
  async find(waveId: string): Promise<WorkspaceMigrationWave | null> { const wave = this.waves.get(waveId); return wave ? clone(wave) : null; }
  async save(wave: WorkspaceMigrationWave, expectedVersion?: number): Promise<void> {
    const current = this.waves.get(wave.waveId);
    if (!current) { if (expectedVersion !== undefined) throw new MigrationWaveConflictError(wave.waveId); this.waves.set(wave.waveId, clone(wave)); return; }
    if (expectedVersion !== current.version) throw new MigrationWaveConflictError(wave.waveId);
    wave.version = current.version + 1;
    this.waves.set(wave.waveId, clone(wave));
  }
}
