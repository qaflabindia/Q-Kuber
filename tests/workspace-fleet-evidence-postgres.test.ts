import { describe, expect, it } from "vitest";
import { postgresFleetEvidenceStore, FleetMigrationGate, type FleetMigrationObservation } from "../packages/workspaces/src/index.ts";
import { freshDatabase } from "./helpers.ts";

describe("PostgreSQL fleet migration evidence", () => {
  it("persists the wave assessment and per-workspace observation", async () => {
    const db = await freshDatabase(); const { store, close } = postgresFleetEvidenceStore(db.ownerUrl);
    const observation: FleetMigrationObservation = { waveId: "wave_fleet_pg", releaseId: "release-2026.10.29", observedAt: "2026-10-29T17:00:00.000Z", outcomes: [{ workspaceId: "ws_fleet_pg", state: "completed", durationSeconds: 20, projectionLag: 0, activeConnections: 2 }] };
    try {
      await store.ensureSchema(); const assessment = new FleetMigrationGate({ maxFailureRate: 0, maxProjectionLag: 1, maxActiveConnections: 3, requireAllCompleted: true }).evaluate(observation);
      await store.save(observation, assessment);
      await expect(store.find(observation.waveId)).resolves.toMatchObject({ observation: { waveId: observation.waveId }, assessment: { passed: true, completedCount: 1 } });
    } finally { await close(); await db.drop(); }
  });
});
