import type { Environment, Region, WorkspaceAccess, WorkspaceRecord } from "./index.ts";
import { accessFor } from "./provisioner.ts";

export interface WorkspaceDirectory {
  listByTenant(tenantId: string): Promise<WorkspaceRecord[]>;
  findByWorkspaceId(workspaceId: string): Promise<WorkspaceRecord | null>;
}

export interface WorkspaceResolutionRequest {
  /** Comes from the authenticated control-plane assertion, never from a URL alone. */
  authenticatedTenantId: string;
  /** Optional client route hint; it is checked against the authenticated tenant. */
  requestedWorkspaceId?: string;
  environment?: Environment;
  region?: Region;
  expiresAt: string;
}

export interface WorkspaceResolverOptions {
  /** Maximum lifetime of an issued access binding, in seconds. Omit only for compatibility mode. */
  maxAccessLifetimeSeconds?: number;
}

export class WorkspaceRoutingError extends Error {
  constructor(readonly code: "not_found" | "not_ready" | "ambiguous" | "mismatch" | "expiry_too_long", message: string) {
    super(message);
    this.name = "WorkspaceRoutingError";
  }
}

/** Resolves a short-lived workspace binding before a tenant transaction is opened. */
export class WorkspaceResolver {
  private readonly maxAccessLifetimeMs?: number;

  constructor(private readonly directory: WorkspaceDirectory, private readonly now: () => string = () => new Date().toISOString(), options: WorkspaceResolverOptions = {}) {
    if (options.maxAccessLifetimeSeconds !== undefined && (!Number.isSafeInteger(options.maxAccessLifetimeSeconds) || options.maxAccessLifetimeSeconds <= 0)) {
      throw new Error("maxAccessLifetimeSeconds must be a positive integer");
    }
    this.maxAccessLifetimeMs = options.maxAccessLifetimeSeconds === undefined ? undefined : options.maxAccessLifetimeSeconds * 1000;
  }

  async resolve(request: WorkspaceResolutionRequest): Promise<WorkspaceAccess> {
    const candidates = request.requestedWorkspaceId
      ? [await this.directory.findByWorkspaceId(request.requestedWorkspaceId)].filter((record): record is WorkspaceRecord => record !== null)
      : await this.directory.listByTenant(request.authenticatedTenantId);
    const scoped = candidates.filter((record) => record.tenantId === request.authenticatedTenantId
      && (!request.environment || record.environment === request.environment)
      && (!request.region || record.region === request.region));
    if (request.requestedWorkspaceId && candidates.length && scoped.length === 0) {
      throw new WorkspaceRoutingError("mismatch", "requested workspace does not belong to the authenticated tenant or scope");
    }
    if (!scoped.length) throw new WorkspaceRoutingError("not_found", "no workspace is registered for the authenticated tenant and scope");
    if (scoped.length > 1) throw new WorkspaceRoutingError("ambiguous", "multiple workspaces match; an explicit workspace id is required");
    const record = scoped[0]!;
    if (record.state !== "ready") throw new WorkspaceRoutingError("not_ready", `workspace ${record.workspaceId} is ${record.state}`);
    const now = this.now();
    const access = accessFor(record, request.expiresAt, now);
    if (this.maxAccessLifetimeMs !== undefined && Date.parse(access.expiresAt) - Date.parse(now) > this.maxAccessLifetimeMs) {
      throw new WorkspaceRoutingError("expiry_too_long", "workspace access lifetime exceeds the configured maximum");
    }
    return access;
  }
}
