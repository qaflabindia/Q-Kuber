import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { postgresWorkspaceKeyRecoveryAudit, type WorkspaceKeyRecoveryContext } from "../packages/workspaces/src/index.ts";
import { freshDatabase } from "./helpers.ts";

describe("PostgreSQL key recovery audit", () => {
  it("persists idempotent key recovery phases without key material", async () => {
    const db = await freshDatabase(); const { audit, close } = postgresWorkspaceKeyRecoveryAudit(db.ownerUrl);
    const context: WorkspaceKeyRecoveryContext = { tenantId: "ten_key_pg", workspaceId: "ws_key_pg", encryptionKeyRef: "kbr/staging/workspace/ws_key_pg/encryption", backupRef: "backup/key/ws_key_pg/2026-10-29T14:00:00Z", operator: "operator:key", reason: "key drill" };
    const receiptId = createHash("sha256").update(`${context.workspaceId}\n${context.encryptionKeyRef}\n${context.backupRef}`).digest("hex").slice(0, 32);
    const start = { receiptId, phase: "started" as const, at: "2026-10-29T16:00:00.000Z", context };
    const done = { receiptId, phase: "completed" as const, at: "2026-10-29T16:00:01.000Z", context, keyVersion: 5 };
    try {
      await audit.ensureSchema(); await audit.append(start); await audit.append(done); await audit.append(start);
      await expect(audit.list(receiptId)).resolves.toHaveLength(2);
    } finally { await close(); await db.drop(); }
  });
});
