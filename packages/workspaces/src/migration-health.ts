import type { MigrationRunContext, MigrationRunInput, MigrationRunResult, WorkspaceMigrationHealthGate } from "./migration-runner.ts";

export interface MigrationHealthSnapshot {
  databaseName: string;
  schemaRevision: string;
  writable: boolean;
  activeConnections: number;
  projectionLag: number;
}

export interface MigrationHealthProbe {
  probe(input: MigrationRunInput & MigrationRunContext): Promise<MigrationHealthSnapshot>;
}

export interface MigrationHealthPolicy {
  maxActiveConnections: number;
  maxProjectionLag: number;
  requireWritable: boolean;
}

function nonNegative(value: number, field: string): void {
  if (!Number.isFinite(value) || value < 0) throw new Error(`${field} must be a non-negative finite number`);
}

/**
 * Enforces migration safety limits around a cloud-specific health probe. The
 * probe supplies telemetry; this class owns the release policy and refuses to
 * silently continue on an identity, capacity, lag, or writability violation.
 */
export class ThresholdMigrationHealthGate implements WorkspaceMigrationHealthGate {
  constructor(private readonly probe: MigrationHealthProbe, private readonly policy: MigrationHealthPolicy) {
    nonNegative(policy.maxActiveConnections, "maxActiveConnections");
    nonNegative(policy.maxProjectionLag, "maxProjectionLag");
  }

  async before(input: MigrationRunInput & MigrationRunContext): Promise<void> {
    const snapshot = await this.probe.probe(input);
    this.checkCommon(input, snapshot);
    if (this.policy.requireWritable && !snapshot.writable) throw new Error("migration preflight requires a writable workspace");
  }

  async after(input: MigrationRunInput & MigrationRunContext & MigrationRunResult): Promise<void> {
    const snapshot = await this.probe.probe(input);
    this.checkCommon(input, snapshot);
    if (snapshot.schemaRevision !== input.expectedSchemaRevision) throw new Error("migration health probe returned an unexpected schema revision");
    if (this.policy.requireWritable && !snapshot.writable) throw new Error("migration postflight requires a writable workspace");
  }

  private checkCommon(input: MigrationRunInput & MigrationRunContext, snapshot: MigrationHealthSnapshot): void {
    if (snapshot.databaseName !== input.databaseName) throw new Error("migration health probe used a different workspace database");
    nonNegative(snapshot.activeConnections, "activeConnections");
    nonNegative(snapshot.projectionLag, "projectionLag");
    if (snapshot.activeConnections > this.policy.maxActiveConnections) throw new Error(`migration health connection limit exceeded (${snapshot.activeConnections} > ${this.policy.maxActiveConnections})`);
    if (snapshot.projectionLag > this.policy.maxProjectionLag) throw new Error(`migration health projection lag exceeded (${snapshot.projectionLag} > ${this.policy.maxProjectionLag})`);
  }
}
