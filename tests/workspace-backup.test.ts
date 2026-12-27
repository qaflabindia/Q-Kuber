import { describe, expect, it } from "vitest";
import {
  InMemoryWorkspaceBackupCatalog, VerifiedWorkspaceBackupResolver, VerifiedWorkspaceMigrationRollbackExecutor,
  type MigrationRollbackInput, type WorkspaceBackupRecord,
} from "../packages/workspaces/src/index.ts";

const record = (overrides: Partial<WorkspaceBackupRecord> = {}): WorkspaceBackupRecord => ({
  backupRef: "backup/kbr/ws_backup_2026/2026-10-29T14:00:00Z", workspaceId: "ws_backup_2026",
  databaseName: "kbr_staging_india-mumbai_backup2026", encryptionKeyRef: "kbr/staging/workspace/ws_backup_2026/encryption",
  createdAt: "2026-10-29T13:59:00.000Z", completedAt: "2026-10-29T14:00:00.000Z", retentionUntil: "2026-10-30T14:00:00.000Z",
  sizeBytes: 1024, checksum: `sha256:${"a".repeat(64)}`, status: "completed", ...overrides,
});
const input: MigrationRollbackInput = {
  workspaceId: "ws_backup_2026", databaseName: "kbr_staging_india-mumbai_backup2026", templateRevision: "template-2026.10.29",
  expectedSchemaRevision: "schema-2026.10.29", backupRef: record().backupRef, encryptionKeyRef: record().encryptionKeyRef,
};

describe("verified workspace backup references", () => {
  it("accepts only a completed, retained, fresh backup bound to the workspace and key", async () => {
    const catalog = new InMemoryWorkspaceBackupCatalog(); await catalog.save(record());
    const resolver = new VerifiedWorkspaceBackupResolver(catalog, { maxAgeSeconds: 7200, now: "2026-10-29T15:00:00.000Z" });
    await expect(resolver.resolve({ ...input })).resolves.toMatchObject({ backupRef: input.backupRef, workspaceId: input.workspaceId });
    await expect(resolver.resolve({ ...input, databaseName: "kbr_other_workspace" })).rejects.toThrow(/different workspace/);
    await expect(resolver.resolve({ ...input, encryptionKeyRef: "kbr/other-key" })).rejects.toThrow(/encryption key/);
  });

  it("rejects expired, revoked, stale and malformed backups", async () => {
    const catalog = new InMemoryWorkspaceBackupCatalog();
    await expect(catalog.save(record({ checksum: "bad" }))).rejects.toThrow(/checksum/);
    await catalog.save(record({ backupRef: "backup/expired", retentionUntil: "2026-10-29T14:30:00.000Z" }));
    await catalog.save(record({ backupRef: "backup/revoked", status: "revoked" }));
    const resolver = new VerifiedWorkspaceBackupResolver(catalog, { maxAgeSeconds: 3600, now: "2026-10-29T15:00:00.000Z" });
    await expect(resolver.resolve({ ...input, backupRef: "backup/expired" })).rejects.toThrow(/retention/);
    await expect(resolver.resolve({ ...input, backupRef: "backup/revoked" })).rejects.toThrow(/revoked/);
    await expect(resolver.resolve({ ...input, backupRef: record().backupRef })).rejects.toThrow(/not found/);
  });

  it("passes the verified backup record to the privileged restore executor", async () => {
    const catalog = new InMemoryWorkspaceBackupCatalog(); await catalog.save(record()); const seen: string[] = [];
    const executor = new VerifiedWorkspaceMigrationRollbackExecutor(new VerifiedWorkspaceBackupResolver(catalog, { maxAgeSeconds: 7200, now: "2026-10-29T15:00:00.000Z" }), {
      restore: async (value) => { seen.push(`${value.workspaceId}:${value.backup.backupRef}:${value.backup.encryptionKeyRef}`); return { databaseName: value.databaseName, schemaRevision: value.expectedSchemaRevision }; },
    });
    await expect(executor.restore({ ...input, waveId: "wave_backup_2026", releaseId: "release-2026.10.29", operator: "operator:backup", reason: "restore rehearsal", migrationChecksum: "sha256:backup" })).resolves.toEqual({ databaseName: input.databaseName, schemaRevision: input.expectedSchemaRevision });
    expect(seen).toEqual([`${input.workspaceId}:${input.backupRef}:${input.encryptionKeyRef}`]);
  });
});
