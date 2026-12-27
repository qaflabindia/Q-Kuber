import { describe, expect, it } from "vitest";
import { postgresOperationalOwnershipCatalog, type WorkspaceOperationalOwnership } from "../packages/workspaces/src/index.ts";
import { freshDatabase } from "./helpers.ts";

describe("PostgreSQL operational ownership catalog", () => {
  it("persists and resolves responsibility ownership by workspace", async () => {
    const db = await freshDatabase(); const { catalog, close } = postgresOperationalOwnershipCatalog(db.ownerUrl);
    const record: WorkspaceOperationalOwnership = { ownershipId: "owner_backup_pg", workspaceId: "ws_ops_pg", responsibility: "backup", ownerId: "operator:backup", teamId: "team:sre", escalationPolicyRef: "policy:sre-p1", runbookRef: "runbook:backup", activeFrom: "2026-10-29T00:00:00.000Z", acknowledgedAt: "2026-10-29T00:01:00.000Z" };
    try {
      await catalog.ensureSchema(); await catalog.save(record);
      await expect(catalog.find({ workspaceId: record.workspaceId, responsibility: record.responsibility })).resolves.toEqual(record);
    } finally { await close(); await db.drop(); }
  });
});
