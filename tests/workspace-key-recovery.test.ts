import { describe, expect, it } from "vitest";
import { AuditedWorkspaceKeyRecovery, InMemoryWorkspaceKeyRecoveryAudit, type WorkspaceKeyRecoveryContext } from "../packages/workspaces/src/index.ts";

const context: WorkspaceKeyRecoveryContext = {
  tenantId: "ten_key_2026", workspaceId: "ws_key_2026", encryptionKeyRef: "kbr/staging/workspace/ws_key_2026/encryption",
  backupRef: "backup/key/ws_key_2026/2026-10-29T14:00:00Z", operator: "operator:key", reason: "restore rehearsal",
};

describe("audited workspace key recovery", () => {
  it("returns only the exact KMS reference and records completion without raw key material", async () => {
    const audit = new InMemoryWorkspaceKeyRecoveryAudit();
    const recovery = new AuditedWorkspaceKeyRecovery({ recover: async (input) => ({ encryptionKeyRef: input.encryptionKeyRef, keyVersion: 4 }) }, audit, () => "2026-10-29T16:00:00.000Z");
    await expect(recovery.recover(context)).resolves.toEqual({ encryptionKeyRef: context.encryptionKeyRef, keyVersion: 4 });
    expect(audit.receipts.map((receipt) => receipt.phase)).toEqual(["started", "completed"]);
    expect(JSON.stringify(audit.receipts)).not.toContain("plaintext");
  });

  it("fails closed on mismatched references, invalid versions and missing reason", async () => {
    const audit = new InMemoryWorkspaceKeyRecoveryAudit();
    await expect(new AuditedWorkspaceKeyRecovery({ recover: async () => ({ encryptionKeyRef: "kbr/other", keyVersion: 1 }) }, audit, () => "2026-10-29T16:00:00.000Z").recover(context)).rejects.toThrow(/different workspace key/);
    await expect(new AuditedWorkspaceKeyRecovery({ recover: async (input) => ({ encryptionKeyRef: input.encryptionKeyRef, keyVersion: 0 }) }, audit, () => "2026-10-29T16:00:00.000Z").recover(context)).rejects.toThrow(/invalid key version/);
    await expect(new AuditedWorkspaceKeyRecovery({ recover: async () => ({ encryptionKeyRef: context.encryptionKeyRef, keyVersion: 1 }) }, audit).recover({ ...context, reason: "" })).rejects.toThrow(/reason/);
    expect(audit.receipts.at(-1)?.phase).toBe("failed");
  });
});

