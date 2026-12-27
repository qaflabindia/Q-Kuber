import { describe, expect, it } from "vitest";
import { postgresWorkspaceConnectionProvider, WorkspaceConnectionError, type WorkspaceAccess } from "../packages/workspaces/src/index.ts";

const access: WorkspaceAccess = {
  tenantId: "ten_conn_001", workspaceId: "ws_1234567890abcdef1234567890", databaseName: "kbr_staging_india-mumbai_1234567890abcdef",
  credentialSecretRef: "kbr/staging/workspace/ws_1234567890abcdef1234567890/database", expiresAt: "2027-10-29T13:00:00.000Z",
};

describe("PostgreSQL workspace connection provider", () => {
  it("resolves the exact credential reference and returns a workspace-bound closable SQL handle", async () => {
    const refs: string[] = [];
    const provider = postgresWorkspaceConnectionProvider({ resolve: async (ref) => { refs.push(ref); return { databaseUrl: "postgres://kuber:secret@localhost:5432/kbr_staging_india-mumbai_1234567890abcdef?sslmode=verify-full" }; } });
    const handle = await provider.open(access);
    expect(refs).toEqual([access.credentialSecretRef]);
    expect(handle).toMatchObject({ workspaceId: access.workspaceId, databaseName: access.databaseName, sql: expect.anything() });
    await handle.close();
  });

  it("rejects a credential URL that targets another database before opening a pool", async () => {
    const provider = postgresWorkspaceConnectionProvider({ resolve: async () => ({ databaseUrl: "postgres://kuber:secret@localhost:5432/kbr_other?sslmode=verify-full" }) });
    await expect(provider.open(access)).rejects.toBeInstanceOf(WorkspaceConnectionError);
  });

  it("rejects an unverified database URL by default", async () => {
    const provider = postgresWorkspaceConnectionProvider({ resolve: async () => ({ databaseUrl: "postgres://kuber:secret@localhost:5432/kbr_staging_india-mumbai_1234567890abcdef" }) });
    await expect(provider.open(access)).rejects.toMatchObject({ message: expect.stringMatching(/TLS/) });
  });

  it("rejects an expired binding before resolving its secret", async () => {
    let resolved = false;
    const provider = postgresWorkspaceConnectionProvider({ resolve: async () => { resolved = true; return { databaseUrl: "unreachable" }; } });
    await expect(provider.open({ ...access, expiresAt: "2026-10-29T13:00:00.000Z" })).rejects.toThrow(/expired/);
    expect(resolved).toBe(false);
  });
});
