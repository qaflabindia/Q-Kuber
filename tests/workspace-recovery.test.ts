import { describe, expect, it } from "vitest";
import { InMemoryRecoveryEvidenceStore, RecoveryObjectiveEvaluator, type RecoveryDrillObservation } from "../packages/workspaces/src/index.ts";

const observation = (overrides: Partial<RecoveryDrillObservation> = {}): RecoveryDrillObservation => ({
  drillId: "drill_recovery_2026", workspaceId: "ws_recovery_2026", backupRef: "backup/recovery/ws_recovery_2026/2026-10-29T14:59:00Z", operator: "operator:recovery",
  observedAt: "2026-10-29T15:01:00.000Z", incidentAt: "2026-10-29T15:00:00.000Z", backupCompletedAt: "2026-10-29T14:59:00.000Z",
  restoreStartedAt: "2026-10-29T15:00:10.000Z", restoreCompletedAt: "2026-10-29T15:00:40.000Z", ...overrides,
});

describe("recovery objective evidence", () => {
  it("calculates and persists a passing RPO/RTO assessment", async () => {
    const evaluator = new RecoveryObjectiveEvaluator({ maxRpoSeconds: 120, maxRtoSeconds: 60 });
    const result = evaluator.evaluate(observation());
    expect(result).toMatchObject({ rpoSeconds: 60, rtoSeconds: 30, passed: true, failures: [] });
    const store = new InMemoryRecoveryEvidenceStore(); await store.save(observation(), result);
    await expect(store.find("drill_recovery_2026")).resolves.toMatchObject({ assessment: { passed: true, rtoSeconds: 30 } });
  });

  it("reports objective failures and rejects impossible timelines", () => {
    const evaluator = new RecoveryObjectiveEvaluator({ maxRpoSeconds: 30, maxRtoSeconds: 10 });
    expect(evaluator.evaluate(observation())).toMatchObject({ passed: false, failures: ["rpo_exceeded", "rto_exceeded"] });
    expect(() => evaluator.evaluate(observation({ restoreCompletedAt: "2026-10-29T15:00:05.000Z" }))).toThrow(/monotonic/);
    expect(evaluator.evaluate(observation({ incidentAt: "2026-10-29T14:58:00.000Z" }))).toMatchObject({ passed: false, failures: ["backup_completed_after_incident", "rto_exceeded"] });
  });
});
