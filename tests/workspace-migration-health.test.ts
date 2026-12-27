import { describe, expect, it } from "vitest";
import { ThresholdMigrationHealthGate, type MigrationHealthSnapshot, type MigrationRunInput } from "../packages/workspaces/src/index.ts";

const input: MigrationRunInput & { waveId: string; releaseId: string; operator: string; reason: string; migrationChecksum: string } = {
  workspaceId: "ws_health_2026", databaseName: "kbr_staging_india-mumbai_health2026", templateRevision: "template-2026.10.29",
  expectedSchemaRevision: "schema-2026.10.29", waveId: "wave_health_2026", releaseId: "release-2026.10.29",
  operator: "operator:health", reason: "health rehearsal", migrationChecksum: "sha256:health",
};
const healthy: MigrationHealthSnapshot = { databaseName: input.databaseName, schemaRevision: "schema-2026.10.28", writable: true, activeConnections: 2, projectionLag: 0 };

describe("threshold migration health gate", () => {
  it("checks exact identity and enforces postflight target schema", async () => {
    const snapshots = [healthy, { ...healthy, schemaRevision: input.expectedSchemaRevision }];
    const gate = new ThresholdMigrationHealthGate({ probe: async () => snapshots.shift()! }, { maxActiveConnections: 5, maxProjectionLag: 10, requireWritable: true });
    await expect(gate.before(input)).resolves.toBeUndefined();
    await expect(gate.after({ ...input, databaseName: input.databaseName, schemaRevision: input.expectedSchemaRevision })).resolves.toBeUndefined();
  });

  it("fails closed on lag, connection pressure, read-only state and database substitution", async () => {
    const run = async (snapshot: MigrationHealthSnapshot, phase: "before" | "after") => {
      const gate = new ThresholdMigrationHealthGate({ probe: async () => snapshot }, { maxActiveConnections: 5, maxProjectionLag: 10, requireWritable: true });
      return phase === "before" ? gate.before(input) : gate.after({ ...input, databaseName: input.databaseName, schemaRevision: input.expectedSchemaRevision });
    };
    await expect(run({ ...healthy, projectionLag: 11 }, "before")).rejects.toThrow(/projection lag/);
    await expect(run({ ...healthy, activeConnections: 6 }, "before")).rejects.toThrow(/connection limit/);
    await expect(run({ ...healthy, writable: false }, "before")).rejects.toThrow(/writable/);
    await expect(run({ ...healthy, databaseName: "kbr_other_workspace", schemaRevision: input.expectedSchemaRevision }, "after")).rejects.toThrow(/different workspace/);
    await expect(run({ ...healthy, schemaRevision: "schema-old" }, "after")).rejects.toThrow(/unexpected schema/);
  });
});
