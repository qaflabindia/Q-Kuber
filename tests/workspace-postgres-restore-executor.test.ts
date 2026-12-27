import { describe, expect, it } from "vitest";
import { PostgresWorkspaceRestoreExecutor, type MigrationRollbackInput, type WorkspaceBackupRecord } from "../packages/workspaces/src/index.ts";

const backup: WorkspaceBackupRecord = {
  backupRef: "backup/restore/ws_restore_2026/2026-10-29T14:00:00Z", workspaceId: "ws_restore_2026", databaseName: "kbr_staging_india-mumbai_restore2026", encryptionKeyRef: "kbr/staging/workspace/ws_restore_2026/encryption",
  createdAt: "2026-10-29T13:59:00.000Z", completedAt: "2026-10-29T14:00:00.000Z", retentionUntil: "2026-10-30T14:00:00.000Z", sizeBytes: 100, checksum: `sha256:${"a".repeat(64)}`, status: "completed",
};
const input: MigrationRollbackInput & { waveId: string; releaseId: string; operator: string; reason: string; migrationChecksum: string; backup: WorkspaceBackupRecord } = {
  workspaceId: backup.workspaceId, databaseName: backup.databaseName, templateRevision: "template-2026.10.29", expectedSchemaRevision: "schema-2026.10.29", backupRef: backup.backupRef, encryptionKeyRef: backup.encryptionKeyRef,
  waveId: "wave_restore_2026", releaseId: "release-2026.10.29", operator: "operator:restore", reason: "restore adapter rehearsal", migrationChecksum: "sha256:restore", backup,
};

describe("PostgreSQL restore executor", () => {
  it("binds the credential URL and artifact to the exact workspace before pg_restore", async () => {
    const calls: Array<{ databaseUrl: string; dumpPath: string }> = [];
    const executor = new PostgresWorkspaceRestoreExecutor(
      { resolve: async () => ({ databaseUrl: `postgres://kuber:secret@postgres:5432/${backup.databaseName}?sslmode=verify-full` }) },
      { resolve: async (value) => { expect(value.backupRef).toBe(backup.backupRef); return { dumpPath: "/kuber/backups/restore.dump" }; } },
      { restore: async (value) => { calls.push(value); } },
    );
    await expect(executor.restore(input)).resolves.toEqual({ databaseName: backup.databaseName, schemaRevision: input.expectedSchemaRevision });
    expect(calls).toEqual([{ databaseUrl: `postgres://kuber:secret@postgres:5432/${backup.databaseName}?sslmode=verify-full`, dumpPath: "/kuber/backups/restore.dump" }]);
  });

  it("rejects a credential URL targeting another database before touching the artifact or command", async () => {
    let artifact = false; let command = false;
    const executor = new PostgresWorkspaceRestoreExecutor(
      { resolve: async () => ({ databaseUrl: "postgres://kuber:secret@postgres:5432/kbr_other?sslmode=verify-full" }) },
      { resolve: async () => { artifact = true; return { dumpPath: "/tmp/x" }; } },
      { restore: async () => { command = true; } },
    );
    await expect(executor.restore(input)).rejects.toThrow(/different workspace database/);
    expect(artifact).toBe(false); expect(command).toBe(false);
  });
});
