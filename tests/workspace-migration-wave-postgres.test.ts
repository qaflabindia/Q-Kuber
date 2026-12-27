import { describe, expect, it } from "vitest";
import { MigrationWaveConflictError, postgresMigrationWaveStore, type WorkspaceMigrationWave } from "../packages/workspaces/src/index.ts";
import { freshDatabase } from "./helpers.ts";

const wave = (): WorkspaceMigrationWave => ({
  waveId: "wave_pg_2026", releaseId: "release-2026.10.29", templateRevision: "template-2026.10.29",
  expectedSchemaRevision: "schema-2026.10.29", migrationChecksum: "sha256:postgres",
  workspaceIds: ["ws_pg_2026"], state: "planned", outcomes: {
    ws_pg_2026: { workspaceId: "ws_pg_2026", tenantId: "ten_pg_2026", state: "pending" },
  }, createdAt: "2026-10-29T14:00:00.000Z", updatedAt: "2026-10-29T14:00:00.000Z", version: 0,
});

describe("PostgreSQL migration-wave store", () => {
  it("persists records and rejects stale compare-and-set updates", async () => {
    const db = await freshDatabase();
    const { store, close } = postgresMigrationWaveStore(db.ownerUrl);
    try {
      await store.ensureSchema();
      const initial = wave(); await store.save(initial);
      const stale = await store.find(initial.waveId); const current = await store.find(initial.waveId);
      expect(stale?.version).toBe(0);
      current!.state = "running"; current!.updatedAt = "2026-10-29T14:01:00.000Z";
      await store.save(current!, current!.version);
      expect(current!.version).toBe(1);
      stale!.state = "paused"; stale!.updatedAt = "2026-10-29T14:02:00.000Z";
      await expect(store.save(stale!, stale!.version)).rejects.toBeInstanceOf(MigrationWaveConflictError);
      await expect(store.find(initial.waveId)).resolves.toMatchObject({ state: "running", version: 1 });
    } finally { await close(); await db.drop(); }
  });
});
