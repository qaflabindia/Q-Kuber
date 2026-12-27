import { describe, expect, it } from "vitest";
import { postgresWorkspaceBackupCatalog } from "../packages/workspaces/src/index.ts";
import { freshDatabase } from "./helpers.ts";

describe("PostgreSQL workspace backup catalog", () => {
  it("persists the immutable workspace backup identity and retention metadata", async () => {
    const db = await freshDatabase(); const { catalog, close } = postgresWorkspaceBackupCatalog(db.ownerUrl);
    const record = {
      backupRef: "backup/catalog/ws_backup_pg/2026-10-29T14:00:00Z", workspaceId: "ws_backup_pg",
      databaseName: "kbr_staging_india-mumbai_backup_pg", encryptionKeyRef: "kbr/staging/workspace/ws_backup_pg/encryption",
      createdAt: "2026-10-29T13:59:00.000Z", completedAt: "2026-10-29T14:00:00.000Z", retentionUntil: "2026-10-30T14:00:00.000Z",
      sizeBytes: 2048, checksum: `sha256:${"b".repeat(64)}`, status: "completed" as const,
    };
    try {
      await catalog.ensureSchema(); await catalog.save(record);
      await expect(catalog.find(record.backupRef)).resolves.toEqual(record);
    } finally { await close(); await db.drop(); }
  });
});
