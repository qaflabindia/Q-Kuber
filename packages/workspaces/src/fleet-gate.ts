export interface FleetWorkspaceOutcome {
  workspaceId: string;
  state: "completed" | "failed" | "paused";
  durationSeconds: number;
  projectionLag: number;
  activeConnections: number;
}

export interface FleetMigrationObservation {
  waveId: string;
  releaseId: string;
  observedAt: string;
  outcomes: FleetWorkspaceOutcome[];
}

export interface FleetMigrationPolicy {
  maxFailureRate: number;
  maxProjectionLag: number;
  maxActiveConnections: number;
  requireAllCompleted: boolean;
}

export interface FleetMigrationAssessment {
  waveId: string;
  releaseId: string;
  completedCount: number;
  failedCount: number;
  pausedCount: number;
  failureRate: number;
  maxProjectionLag: number;
  maxActiveConnections: number;
  passed: boolean;
  failures: string[];
}

export interface FleetEvidenceStore {
  save(observation: FleetMigrationObservation, assessment: FleetMigrationAssessment): Promise<void>;
  find(waveId: string): Promise<{ observation: FleetMigrationObservation; assessment: FleetMigrationAssessment } | null>;
}

const TOKEN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;
function nonNegative(value: number, field: string): void { if (!Number.isFinite(value) || value < 0) throw new Error(`${field} must be non-negative`); }

export class FleetMigrationGate {
  constructor(private readonly policy: FleetMigrationPolicy) {
    if (!Number.isFinite(policy.maxFailureRate) || policy.maxFailureRate < 0 || policy.maxFailureRate > 1) throw new Error("maxFailureRate must be between 0 and 1");
    nonNegative(policy.maxProjectionLag, "maxProjectionLag"); nonNegative(policy.maxActiveConnections, "maxActiveConnections");
  }
  evaluate(observation: FleetMigrationObservation): FleetMigrationAssessment {
    if (!TOKEN.test(observation.waveId) || !TOKEN.test(observation.releaseId) || !ISO.test(observation.observedAt) || Number.isNaN(Date.parse(observation.observedAt))) throw new Error("fleet observation identity or timestamp is invalid");
    if (!observation.outcomes.length) throw new Error("fleet observation requires at least one workspace");
    const ids = new Set<string>();
    for (const outcome of observation.outcomes) {
      if (!TOKEN.test(outcome.workspaceId) || ids.has(outcome.workspaceId)) throw new Error("fleet observation requires unique workspace ids");
      ids.add(outcome.workspaceId); nonNegative(outcome.durationSeconds, "durationSeconds"); nonNegative(outcome.projectionLag, "projectionLag"); nonNegative(outcome.activeConnections, "activeConnections");
    }
    const completedCount = observation.outcomes.filter((outcome) => outcome.state === "completed").length;
    const failedCount = observation.outcomes.filter((outcome) => outcome.state === "failed").length;
    const pausedCount = observation.outcomes.filter((outcome) => outcome.state === "paused").length;
    const failureRate = failedCount / observation.outcomes.length;
    const maxProjectionLag = Math.max(...observation.outcomes.map((outcome) => outcome.projectionLag));
    const maxActiveConnections = Math.max(...observation.outcomes.map((outcome) => outcome.activeConnections));
    const failures: string[] = [];
    if (failureRate > this.policy.maxFailureRate) failures.push("failure_rate_exceeded");
    if (maxProjectionLag > this.policy.maxProjectionLag) failures.push("projection_lag_exceeded");
    if (maxActiveConnections > this.policy.maxActiveConnections) failures.push("connection_pressure_exceeded");
    if (this.policy.requireAllCompleted && (failedCount > 0 || pausedCount > 0)) failures.push("not_all_completed");
    return { waveId: observation.waveId, releaseId: observation.releaseId, completedCount, failedCount, pausedCount, failureRate, maxProjectionLag, maxActiveConnections, passed: failures.length === 0, failures };
  }
}

export class InMemoryFleetEvidenceStore implements FleetEvidenceStore {
  private readonly values = new Map<string, { observation: FleetMigrationObservation; assessment: FleetMigrationAssessment }>();
  async save(observation: FleetMigrationObservation, assessment: FleetMigrationAssessment): Promise<void> { this.values.set(observation.waveId, { observation: structuredClone(observation), assessment: structuredClone(assessment) }); }
  async find(waveId: string): Promise<{ observation: FleetMigrationObservation; assessment: FleetMigrationAssessment } | null> { const value = this.values.get(waveId); return value ? structuredClone(value) : null; }
}
