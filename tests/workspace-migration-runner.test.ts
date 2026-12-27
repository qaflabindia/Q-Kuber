import { describe, expect, it } from "vitest";
import {
  AuditedWorkspaceMigrationRollback, AuditedWorkspaceMigrationRunner, InMemoryMigrationAuditSink, noOpMigrationHealthGate,
  type MigrationRunInput, type WorkspaceMigrationHealthGate,
} from "../packages/workspaces/src/index.ts";

const input: MigrationRunInput = {
  workspaceId: "ws_runner_2026", databaseName: "kbr_staging_india-mumbai_runner2026",
  templateRevision: "template-2026.10.29", expectedSchemaRevision: "schema-2026.10.29",
};
const context = { waveId: "wave_runner_2026", releaseId: "release-2026.10.29", operator: "operator:release", reason: "approved canary wave", migrationChecksum: "sha256:runner" };

describe("audited workspace migration runner", () => {
  it("health-gates the exact workspace and emits deterministic start/completion receipts", async () => {
    const calls: string[] = []; const audit = new InMemoryMigrationAuditSink();
    const health: WorkspaceMigrationHealthGate = {
      before: async (value) => { calls.push(`before:${value.databaseName}`); },
      after: async (value) => { calls.push(`after:${value.schemaRevision}`); },
    };
    const runner = new AuditedWorkspaceMigrationRunner({
      apply: async (value) => { calls.push(`apply:${value.workspaceId}`); return { databaseName: value.databaseName, schemaRevision: value.expectedSchemaRevision }; },
    }, health, audit, context, () => "2026-10-29T15:00:00.000Z");
    await expect(runner.apply(input)).resolves.toEqual({ databaseName: input.databaseName, schemaRevision: input.expectedSchemaRevision });
    expect(calls).toEqual([`before:${input.databaseName}`, `apply:${input.workspaceId}`, "after:schema-2026.10.29"]);
    expect(audit.receipts.map((receipt) => receipt.phase)).toEqual(["started", "completed"]);
    expect(audit.receipts[0]!.receiptId).toBe(audit.receipts[1]!.receiptId);
    expect(audit.receipts[1]!.result).toEqual({ databaseName: input.databaseName, schemaRevision: input.expectedSchemaRevision });
  });

  it("fails closed on identity/schema mismatch and records the failure", async () => {
    const audit = new InMemoryMigrationAuditSink(); let after = false;
    const runner = new AuditedWorkspaceMigrationRunner({
      apply: async () => ({ databaseName: "kbr_other_workspace", schemaRevision: "schema-2026.10.29" }),
    }, { ...noOpMigrationHealthGate, after: async () => { after = true; } }, audit, context, () => "2026-10-29T15:01:00.000Z");
    await expect(runner.apply(input)).rejects.toThrow(/different workspace database/);
    expect(after).toBe(false); expect(audit.receipts.map((receipt) => receipt.phase)).toEqual(["started", "failed"]);
  });

  it("requires an operator reason and prevents execution when the preflight gate fails", async () => {
    expect(() => new AuditedWorkspaceMigrationRunner({ apply: async () => ({ databaseName: input.databaseName, schemaRevision: input.expectedSchemaRevision }) }, noOpMigrationHealthGate, new InMemoryMigrationAuditSink(), { ...context, reason: "" })).toThrow(/reason/);
    const audit = new InMemoryMigrationAuditSink(); let executed = false;
    const runner = new AuditedWorkspaceMigrationRunner({ apply: async () => { executed = true; return { databaseName: input.databaseName, schemaRevision: input.expectedSchemaRevision }; } }, {
      before: async () => { throw new Error("connection gate failed"); }, after: async () => {},
    }, audit, context, () => "2026-10-29T15:02:00.000Z");
    await expect(runner.apply(input)).rejects.toThrow(/connection gate failed/);
    expect(executed).toBe(false); expect(audit.receipts.at(-1)?.phase).toBe("failed");
  });

  it("restores only the named workspace backup and audits rollback phases", async () => {
    const audit = new InMemoryMigrationAuditSink(); const restored: string[] = [];
    const rollback = new AuditedWorkspaceMigrationRollback({
      restore: async (value) => { restored.push(`${value.workspaceId}:${value.backupRef}`); return { databaseName: value.databaseName, schemaRevision: value.expectedSchemaRevision }; },
    }, noOpMigrationHealthGate, audit, { ...context, reason: "rollback failed canary" }, () => "2026-10-29T15:03:00.000Z");
    await expect(rollback.restore({ ...input, backupRef: "backup/kbr/ws_runner_2026/2026-10-29T14:00:00Z" })).resolves.toEqual({ databaseName: input.databaseName, schemaRevision: input.expectedSchemaRevision });
    expect(restored).toEqual([`${input.workspaceId}:backup/kbr/ws_runner_2026/2026-10-29T14:00:00Z`]);
    expect(audit.receipts.map((receipt) => `${receipt.operation}:${receipt.phase}`)).toEqual(["rollback:started", "rollback:completed"]);
  });

  it("rejects a missing backup reference before any restore", async () => {
    const audit = new InMemoryMigrationAuditSink(); let restored = false;
    const rollback = new AuditedWorkspaceMigrationRollback({ restore: async () => { restored = true; return { databaseName: input.databaseName, schemaRevision: input.expectedSchemaRevision }; } }, noOpMigrationHealthGate, audit, context, () => "2026-10-29T15:04:00.000Z");
    await expect(rollback.restore({ ...input, backupRef: "" })).rejects.toThrow(/backupRef/);
    expect(restored).toBe(false); expect(audit.receipts).toHaveLength(0);
  });
});
