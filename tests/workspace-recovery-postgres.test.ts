import { describe, expect, it } from "vitest";
import { postgresRecoveryEvidenceStore, RecoveryObjectiveEvaluator } from "../packages/workspaces/src/index.ts";
import { freshDatabase } from "./helpers.ts";

describe("PostgreSQL recovery evidence store", () => {
  it("persists objective results with workspace and backup identity", async () => {
    const db = await freshDatabase(); const { store, close } = postgresRecoveryEvidenceStore(db.ownerUrl);
    const observation = { drillId: "drill_recovery_pg", workspaceId: "ws_recovery_pg", backupRef: "backup/recovery/ws_recovery_pg/2026-10-29T14:59:00Z", operator: "operator:recovery",
      observedAt: "2026-10-29T15:01:00.000Z", incidentAt: "2026-10-29T15:00:00.000Z", backupCompletedAt: "2026-10-29T14:59:00.000Z", restoreStartedAt: "2026-10-29T15:00:10.000Z", restoreCompletedAt: "2026-10-29T15:00:40.000Z" };
    try {
      await store.ensureSchema(); const assessment = new RecoveryObjectiveEvaluator({ maxRpoSeconds: 120, maxRtoSeconds: 60 }).evaluate(observation);
      await store.save(observation, assessment);
      await expect(store.find(observation.drillId)).resolves.toMatchObject({ observation: { workspaceId: observation.workspaceId }, assessment: { passed: true, rpoSeconds: 60, rtoSeconds: 30 } });
    } finally { await close(); await db.drop(); }
  });
});
