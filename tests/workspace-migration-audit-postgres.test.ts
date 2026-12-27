import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import {
  AuditedWorkspaceMigrationRunner, postgresMigrationAuditSink, type MigrationRunInput,
} from "../packages/workspaces/src/index.ts";
import { freshDatabase } from "./helpers.ts";

const input: MigrationRunInput = {
  workspaceId: "ws_audit_2026", databaseName: "kbr_staging_india-mumbai_audit2026",
  templateRevision: "template-2026.10.29", expectedSchemaRevision: "schema-2026.10.29",
};

describe("PostgreSQL migration audit sink", () => {
  it("persists ordered start/completion receipts and is idempotent per phase", async () => {
    const db = await freshDatabase(); const { sink, close } = postgresMigrationAuditSink(db.ownerUrl);
    try {
      await sink.ensureSchema();
      const runner = new AuditedWorkspaceMigrationRunner({
        apply: async (value) => ({ databaseName: value.databaseName, schemaRevision: value.expectedSchemaRevision }),
      }, { before: async () => {}, after: async () => {} }, sink,
      { waveId: "wave_audit_2026", releaseId: "release-2026.10.29", operator: "operator:audit", reason: "audit rehearsal", migrationChecksum: "sha256:audit" },
      () => "2026-10-29T15:30:00.000Z");
      await runner.apply(input);
      const receiptId = createHash("sha256").update("migrate\nwave_audit_2026\nws_audit_2026\nrelease-2026.10.29\nsha256:audit").digest("hex").slice(0, 32);
      const receipts = await sink.list(receiptId);
      expect(receipts.map((receipt) => receipt.phase)).toEqual(["started", "completed"]);
      expect(receipts[1]!.context.operator).toBe("operator:audit");
      await sink.append(receipts[0]!);
      expect((await sink.list(receiptId)).length).toBe(2);
    } finally { await close(); await db.drop(); }
  });
});
