import type { Sql } from "postgres";
import type { Cell, CellOptions } from "./cell.ts";
import { assertWorkspaceAccess, type WorkspaceAccess, type WorkspaceConnectionHandle, type WorkspaceResolutionRequest, type WorkspaceResolver } from "@kuber/workspaces";

export type WorkspaceSqlHandle = WorkspaceConnectionHandle & { sql: Sql };

export interface WorkspaceCellConnections {
  access: WorkspaceAccess;
  application: WorkspaceSqlHandle;
  system: WorkspaceSqlHandle;
}

/**
 * Verifies the two privileged pools are for one resolved workspace before Cell.start sees them.
 * The default shared-cell startup path is unchanged; deployment code opts into this factory only
 * after its control-plane resolver has opened both application and system handles.
 */
export function assertWorkspaceCellConnections(connections: WorkspaceCellConnections): void {
  const { access, application, system } = connections;
  assertWorkspaceAccess(access, access.tenantId, access.workspaceId);
  for (const handle of [application, system]) {
    if (handle.workspaceId !== access.workspaceId || handle.databaseName !== access.databaseName) {
      throw new Error("workspace cell connection does not match the resolved workspace");
    }
  }
}

export interface WorkspaceCellRuntime {
  cell: Cell;
  access: WorkspaceAccess;
  close(): Promise<void>;
}

/** Separate application/system credential paths for a physical workspace startup. */
export interface WorkspaceCellConnectionProvider {
  openApplication(access: WorkspaceAccess): Promise<WorkspaceSqlHandle>;
  openSystem(access: WorkspaceAccess): Promise<WorkspaceSqlHandle>;
}

/**
 * Opens both pools from one already-resolved access binding. No caller may substitute a second
 * workspace between the two opens; partial startup closes anything it opened before rethrowing.
 */
export async function openWorkspaceCellConnections(
  access: WorkspaceAccess,
  provider: WorkspaceCellConnectionProvider,
): Promise<WorkspaceCellConnections> {
  assertWorkspaceAccess(access, access.tenantId, access.workspaceId);
  let application: WorkspaceSqlHandle | undefined, system: WorkspaceSqlHandle | undefined;
  try {
    application = await provider.openApplication(access);
    system = await provider.openSystem(access);
    const connections = { access, application, system };
    assertWorkspaceCellConnections(connections);
    return connections;
  } catch (error) {
    await Promise.allSettled([application?.close(), system?.close()]);
    throw error;
  }
}

export async function startWorkspaceCell(
  options: Omit<CellOptions, "databaseUrl" | "databaseSql" | "systemDatabaseUrl" | "systemSql" | "migrationUrl">,
  connections: WorkspaceCellConnections,
): Promise<WorkspaceCellRuntime> {
  assertWorkspaceCellConnections(connections);
  try {
    const cell = await (await import("./cell.ts")).Cell.start({ ...options, databaseSql: connections.application.sql, systemSql: connections.system.sql });
    return { cell, access: connections.access, close: async () => { await cell.close(); await Promise.all([connections.application.close(), connections.system.close()]); } };
  } catch (error) {
    await Promise.allSettled([connections.application.close(), connections.system.close()]);
    throw error;
  }
}

/** Resolve/open/start as one guarded operation for production workspace runtimes. */
export async function startResolvedWorkspaceCell(
  options: Omit<CellOptions, "databaseUrl" | "databaseSql" | "systemDatabaseUrl" | "systemSql" | "migrationUrl">,
  access: WorkspaceAccess,
  provider: WorkspaceCellConnectionProvider,
): Promise<WorkspaceCellRuntime> {
  const connections = await openWorkspaceCellConnections(access, provider);
  return startWorkspaceCell(options, connections);
}

/** Resolve authenticated workspace scope before opening either privileged pool. */
export async function startWorkspaceCellForRequest(
  options: Omit<CellOptions, "databaseUrl" | "databaseSql" | "systemDatabaseUrl" | "systemSql" | "migrationUrl">,
  resolver: Pick<WorkspaceResolver, "resolve">,
  request: WorkspaceResolutionRequest,
  provider: WorkspaceCellConnectionProvider,
): Promise<WorkspaceCellRuntime> {
  const access = await resolver.resolve(request);
  return startResolvedWorkspaceCell(options, access, provider);
}
