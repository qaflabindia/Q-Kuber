import { describe, expect, it } from "vitest";
import { InMemoryOperationalOwnershipCatalog, OperationalOwnershipGate, type WorkspaceOperationalOwnership } from "../packages/workspaces/src/index.ts";

const ownership = (overrides: Partial<WorkspaceOperationalOwnership> = {}): WorkspaceOperationalOwnership => ({
  ownershipId: "owner_migration_2026", workspaceId: "ws_ops_2026", responsibility: "migration", ownerId: "operator:release", teamId: "team:platform",
  escalationPolicyRef: "policy:platform-p1", runbookRef: "runbook:workspace-migration", activeFrom: "2026-10-29T00:00:00.000Z", activeUntil: "2026-10-30T00:00:00.000Z", acknowledgedAt: "2026-10-29T00:01:00.000Z", ...overrides,
});

describe("operational ownership gate", () => {
  it("requires an acknowledged owner inside the active window", async () => {
    const catalog = new InMemoryOperationalOwnershipCatalog(); await catalog.save(ownership());
    const gate = new OperationalOwnershipGate(catalog);
    await expect(gate.require({ workspaceId: "ws_ops_2026", responsibility: "migration", now: "2026-10-29T12:00:00.000Z" })).resolves.toMatchObject({ ownerId: "operator:release", runbookRef: "runbook:workspace-migration" });
    await expect(gate.require({ workspaceId: "ws_ops_2026", responsibility: "migration", now: "2026-10-30T00:00:00.000Z" })).rejects.toThrow(/outside the active window/);
    await expect(gate.require({ workspaceId: "ws_ops_2026", responsibility: "backup", now: "2026-10-29T12:00:00.000Z" })).rejects.toThrow(/no operational owner/);
  });

  it("rejects incomplete ownership records before persistence", async () => {
    const catalog = new InMemoryOperationalOwnershipCatalog();
    await expect(catalog.save(ownership({ escalationPolicyRef: "" }))).rejects.toThrow(/escalationPolicyRef/);
    await expect(catalog.save(ownership({ acknowledgedAt: "2026-10-28T00:00:00.000Z" }))).rejects.toThrow(/precedes activation/);
  });
});
