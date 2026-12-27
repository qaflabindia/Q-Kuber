export interface RecoveryObjectivePolicy {
  maxRpoSeconds: number;
  maxRtoSeconds: number;
}

export interface RecoveryDrillObservation {
  drillId: string;
  workspaceId: string;
  backupRef: string;
  operator: string;
  observedAt: string;
  incidentAt: string;
  backupCompletedAt: string;
  restoreStartedAt: string;
  restoreCompletedAt: string;
}

export interface RecoveryAssessment {
  drillId: string;
  workspaceId: string;
  backupRef: string;
  rpoSeconds: number;
  rtoSeconds: number;
  passed: boolean;
  failures: string[];
}

export interface RecoveryEvidenceStore {
  save(observation: RecoveryDrillObservation, assessment: RecoveryAssessment): Promise<void>;
  find(drillId: string): Promise<{ observation: RecoveryDrillObservation; assessment: RecoveryAssessment } | null>;
}

const TOKEN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const REF = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;
function timestamp(value: string, field: string): number {
  if (!ISO.test(value) || Number.isNaN(Date.parse(value))) throw new Error(`${field} must be ISO-8601 UTC`);
  return Date.parse(value);
}

export class RecoveryObjectiveEvaluator {
  constructor(private readonly policy: RecoveryObjectivePolicy) {
    if (!Number.isFinite(policy.maxRpoSeconds) || policy.maxRpoSeconds < 0) throw new Error("maxRpoSeconds must be non-negative");
    if (!Number.isFinite(policy.maxRtoSeconds) || policy.maxRtoSeconds < 0) throw new Error("maxRtoSeconds must be non-negative");
  }

  evaluate(observation: RecoveryDrillObservation): RecoveryAssessment {
    if (!TOKEN.test(observation.drillId) || !TOKEN.test(observation.workspaceId) || !REF.test(observation.backupRef) || !TOKEN.test(observation.operator)) throw new Error("recovery drill identity is invalid");
    const incident = timestamp(observation.incidentAt, "incidentAt");
    const backup = timestamp(observation.backupCompletedAt, "backupCompletedAt");
    const started = timestamp(observation.restoreStartedAt, "restoreStartedAt");
    const completed = timestamp(observation.restoreCompletedAt, "restoreCompletedAt");
    timestamp(observation.observedAt, "observedAt");
    if (backup > started || started > completed) throw new Error("recovery timestamps are not monotonic");
    const rpoSeconds = (incident - backup) / 1000;
    const rtoSeconds = (completed - started) / 1000;
    const failures: string[] = [];
    if (rpoSeconds < 0) failures.push("backup_completed_after_incident");
    if (rpoSeconds > this.policy.maxRpoSeconds) failures.push("rpo_exceeded");
    if (rtoSeconds > this.policy.maxRtoSeconds) failures.push("rto_exceeded");
    return { drillId: observation.drillId, workspaceId: observation.workspaceId, backupRef: observation.backupRef, rpoSeconds, rtoSeconds, passed: failures.length === 0, failures };
  }
}

export class InMemoryRecoveryEvidenceStore implements RecoveryEvidenceStore {
  private readonly values = new Map<string, { observation: RecoveryDrillObservation; assessment: RecoveryAssessment }>();
  async save(observation: RecoveryDrillObservation, assessment: RecoveryAssessment): Promise<void> { this.values.set(observation.drillId, { observation: { ...observation }, assessment: { ...assessment, failures: [...assessment.failures] } }); }
  async find(drillId: string): Promise<{ observation: RecoveryDrillObservation; assessment: RecoveryAssessment } | null> {
    const value = this.values.get(drillId); return value ? { observation: { ...value.observation }, assessment: { ...value.assessment, failures: [...value.assessment.failures] } } : null;
  }
}
