import { describe, expect, it } from "vitest";
import { FleetMigrationGate, InMemoryFleetEvidenceStore, type FleetMigrationObservation } from "../packages/workspaces/src/index.ts";

const observation = (overrides: Partial<FleetMigrationObservation> = {}): FleetMigrationObservation => ({
  waveId: "wave_fleet_2026", releaseId: "release-2026.10.29", observedAt: "2026-10-29T17:00:00.000Z",
  outcomes: [
    { workspaceId: "ws_fleet_a", state: "completed", durationSeconds: 30, projectionLag: 0, activeConnections: 3 },
    { workspaceId: "ws_fleet_b", state: "completed", durationSeconds: 45, projectionLag: 2, activeConnections: 4 },
  ], ...overrides,
});

describe("fleet migration gate", () => {
  it("aggregates workspace outcomes and persists a passing assessment", async () => {
    const result = new FleetMigrationGate({ maxFailureRate: 0, maxProjectionLag: 5, maxActiveConnections: 5, requireAllCompleted: true }).evaluate(observation());
    expect(result).toMatchObject({ completedCount: 2, failedCount: 0, failureRate: 0, maxProjectionLag: 2, maxActiveConnections: 4, passed: true, failures: [] });
    const store = new InMemoryFleetEvidenceStore(); await store.save(observation(), result);
    await expect(store.find("wave_fleet_2026")).resolves.toMatchObject({ assessment: { passed: true, completedCount: 2 } });
  });

  it("fails closed on fleet failure rate, lag, connections and incomplete waves", () => {
    const gate = new FleetMigrationGate({ maxFailureRate: 0.1, maxProjectionLag: 5, maxActiveConnections: 5, requireAllCompleted: true });
    const result = gate.evaluate(observation({ outcomes: [
      { workspaceId: "ws_fleet_a", state: "failed", durationSeconds: 30, projectionLag: 6, activeConnections: 6 },
      { workspaceId: "ws_fleet_b", state: "paused", durationSeconds: 45, projectionLag: 0, activeConnections: 2 },
    ] }));
    expect(result.passed).toBe(false); expect(result.failures).toEqual(expect.arrayContaining(["failure_rate_exceeded", "projection_lag_exceeded", "connection_pressure_exceeded", "not_all_completed"]));
    expect(() => gate.evaluate(observation({ outcomes: [] }))).toThrow(/at least one/);
  });
});
