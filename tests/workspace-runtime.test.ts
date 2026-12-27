import { describe, expect, it } from "vitest";
import { assertWorkspaceCellConnections, openWorkspaceCellConnections, startResolvedWorkspaceCell, startWorkspaceCellForRequest, type WorkspaceCellConnections, type WorkspaceSqlHandle } from "../apps/core/src/workspace-runtime.ts";
import { WorkspaceResolver } from "../packages/workspaces/src/index.ts";

const access = { tenantId: "ten_runtime_001", workspaceId: "ws_runtime_001", databaseName: "kbr_staging_india-mumbai_runtime", credentialSecretRef: "kbr/staging/workspace/ws_runtime_001/database", expiresAt: "2027-10-29T13:00:00.000Z" };
const handle = (workspaceId = access.workspaceId, databaseName = access.databaseName) => ({ workspaceId, databaseName, sql: {} as never, close: async () => {} });

describe("workspace Cell runtime seam", () => {
  it("accepts application and system handles for the same resolved workspace", () => {
    expect(() => assertWorkspaceCellConnections({ access, application: handle(), system: handle() } as WorkspaceCellConnections)).not.toThrow();
  });

  it("rejects a system handle from another workspace before Cell.start", () => {
    expect(() => assertWorkspaceCellConnections({ access, application: handle(), system: handle("ws_other", "kbr_other") } as WorkspaceCellConnections)).toThrow(/does not match/);
  });

  it("rejects an expired workspace binding before Cell.start", () => {
    expect(() => assertWorkspaceCellConnections({
      access: { ...access, expiresAt: "2026-10-29T13:00:00.000Z" }, application: handle(), system: handle(),
    } as WorkspaceCellConnections)).toThrow(/expired/);
  });

  it("opens application and system handles from one binding and closes partial startup", async () => {
    const opened: string[] = [], closed: string[] = [];
    const make = (kind: string): WorkspaceSqlHandle => ({ ...handle(), sql: {} as never, close: async () => { closed.push(kind); } });
    const connections = await openWorkspaceCellConnections(access, {
      openApplication: async () => { opened.push("application"); return make("application"); },
      openSystem: async () => { opened.push("system"); return make("system"); },
    });
    expect(opened).toEqual(["application", "system"]);
    expect(connections.application.workspaceId).toBe(access.workspaceId);
    expect(connections.system.workspaceId).toBe(access.workspaceId);
    await Promise.all([connections.application.close(), connections.system.close()]);
    expect(closed).toEqual(["application", "system"]);

    const failedClosed: string[] = [];
    await expect(openWorkspaceCellConnections(access, {
      openApplication: async () => ({ ...make("failed-application"), close: async () => { failedClosed.push("application"); } }),
      openSystem: async () => { throw new Error("system unavailable"); },
    })).rejects.toThrow(/system unavailable/);
    expect(failedClosed).toEqual(["application"]);

    const mismatchClosed: string[] = [];
    await expect(openWorkspaceCellConnections(access, {
      openApplication: async () => ({ ...make("mismatch-application"), close: async () => { mismatchClosed.push("application"); } }),
      openSystem: async () => ({ ...make("mismatch-system"), workspaceId: "ws_other", databaseName: "kbr_other", close: async () => { mismatchClosed.push("system"); } }),
    })).rejects.toThrow(/does not match/);
    expect(mismatchClosed.sort()).toEqual(["application", "system"]);
  });

  it("does not open provider handles for an expired binding in resolved startup", async () => {
    let opens = 0;
    await expect(startResolvedWorkspaceCell({ policyDir: ".", kms: {} as never, bus: "memory" }, { ...access, expiresAt: "2026-10-29T13:00:00.000Z" }, {
      openApplication: async () => { opens++; throw new Error("must not open"); },
      openSystem: async () => { opens++; throw new Error("must not open"); },
    })).rejects.toThrow(/expired/);
    expect(opens).toBe(0);
  });

  it("resolves authenticated scope before opening providers", async () => {
    let opens = 0;
    const directory = { listByTenant: async () => [], findByWorkspaceId: async () => null };
    await expect(startWorkspaceCellForRequest({ policyDir: ".", kms: {} as never, bus: "memory" }, new WorkspaceResolver(directory, () => "2026-10-29T12:00:00.000Z"), {
      authenticatedTenantId: "ten_other", requestedWorkspaceId: access.workspaceId, expiresAt: "2027-10-29T13:00:00.000Z",
    }, { openApplication: async () => { opens++; throw new Error("must not open"); }, openSystem: async () => { opens++; throw new Error("must not open"); } })).rejects.toMatchObject({ code: "not_found" });
    expect(opens).toBe(0);
  });
});
