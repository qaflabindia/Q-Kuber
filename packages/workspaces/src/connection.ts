import postgres, { type Sql } from "postgres";
import { assertWorkspaceAccess, type WorkspaceAccess } from "./index.ts";
import { WorkspaceResolver, type WorkspaceResolutionRequest } from "./routing.ts";

/** A tenant database handle must carry its resolved workspace identity for every operation. */
export interface WorkspaceConnectionHandle {
  workspaceId: string;
  databaseName: string;
  /** Optional native SQL resource; callers must use `close()` and never persist the URL. */
  sql?: Sql;
  close(): Promise<void>;
}

/** Secret managers and pool factories implement this outside the application role. */
export interface WorkspaceConnectionProvider {
  open(access: WorkspaceAccess): Promise<WorkspaceConnectionHandle>;
}

export interface WorkspaceCredentialResolver {
  resolve(credentialSecretRef: string): Promise<{ databaseUrl: string }>;
}

export interface PostgresWorkspaceConnectionOptions {
  poolSize?: number;
  requireTls?: boolean;
}

/** Resolves a short-lived secret reference into one workspace-scoped PostgreSQL pool. */
export function postgresWorkspaceConnectionProvider(
  credentials: WorkspaceCredentialResolver,
  options: PostgresWorkspaceConnectionOptions = {},
): WorkspaceConnectionProvider {
  const poolSize = options.poolSize ?? 10;
  const requireTls = options.requireTls ?? true;
  if (!Number.isInteger(poolSize) || poolSize < 1) throw new Error("poolSize must be a positive integer");
  return {
    async open(access) {
      assertWorkspaceAccess(access, access.tenantId, access.workspaceId);
      const resolved = await credentials.resolve(access.credentialSecretRef);
      let url: URL;
      try { url = new URL(resolved.databaseUrl); } catch { throw new WorkspaceConnectionError("workspace credential did not contain a valid database URL"); }
      const databaseName = decodeURIComponent(url.pathname.replace(/^\//, ""));
      if (databaseName !== access.databaseName) throw new WorkspaceConnectionError("workspace credential targets a different database");
      if (requireTls && url.searchParams.get("sslmode") !== "verify-full") throw new WorkspaceConnectionError("workspace database connection must require TLS verification");
      const sql = postgres(url.toString(), { max: poolSize, onnotice: () => undefined });
      return { workspaceId: access.workspaceId, databaseName: access.databaseName, sql, close: () => sql.end() };
    },
  };
}

export class WorkspaceConnectionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkspaceConnectionError";
  }
}

/** Resolves control-plane authority before opening a tenant database connection. */
export class WorkspaceConnectionRouter {
  constructor(private readonly resolver: WorkspaceResolver, private readonly provider: WorkspaceConnectionProvider) {}

  resolve(request: WorkspaceResolutionRequest): Promise<WorkspaceAccess> { return this.resolver.resolve(request); }

  async open(request: WorkspaceResolutionRequest): Promise<{ access: WorkspaceAccess; connection: WorkspaceConnectionHandle }> {
    return this.openResolved(await this.resolver.resolve(request));
  }

  async openResolved(access: WorkspaceAccess): Promise<{ access: WorkspaceAccess; connection: WorkspaceConnectionHandle }> {
    // This public seam is also used by the bounded pool; do not let callers bypass the
    // resolver's tenant and expiry checks by supplying a forged or stale binding directly.
    assertWorkspaceAccess(access, access.tenantId, access.workspaceId);
    const connection = await this.provider.open(access);
    if (connection.workspaceId !== access.workspaceId || connection.databaseName !== access.databaseName) {
      try { await connection.close(); } finally {
        throw new WorkspaceConnectionError("connection provider returned a different workspace");
      }
    }
    return { access, connection };
  }

  async withConnection<T>(request: WorkspaceResolutionRequest, task: (connection: WorkspaceConnectionHandle) => Promise<T>): Promise<T> {
    const opened = await this.open(request);
    try { return await task(opened.connection); }
    finally { await opened.connection.close(); }
  }
}

export interface WorkspaceConnectionLease {
  readonly access: WorkspaceAccess;
  readonly connection: WorkspaceConnectionHandle;
  release(): Promise<void>;
}

export class WorkspaceConnectionCapacityError extends Error {
  constructor(readonly maxOpen: number) {
    super(`workspace connection capacity (${maxOpen}) is exhausted`);
    this.name = "WorkspaceConnectionCapacityError";
  }
}

interface PoolEntry {
  access: WorkspaceAccess;
  connection: WorkspaceConnectionHandle;
  refs: number;
  lastUsed: number;
}

/** Bounded, per-workspace handle reuse with explicit leases and idle eviction. */
export class WorkspaceConnectionPool {
  private readonly entries = new Map<string, PoolEntry>();
  private readonly opening = new Map<string, Promise<PoolEntry>>();
  private readonly maxOpen: number;
  private readonly idleMs: number;
  private readonly now: () => number;

  constructor(private readonly router: WorkspaceConnectionRouter, options: { maxOpen: number; idleMs: number; now?: () => number }) {
    if (!Number.isInteger(options.maxOpen) || options.maxOpen < 1) throw new Error("maxOpen must be a positive integer");
    if (!Number.isFinite(options.idleMs) || options.idleMs < 0) throw new Error("idleMs must be non-negative");
    this.maxOpen = options.maxOpen;
    this.idleMs = options.idleMs;
    this.now = options.now ?? Date.now;
  }

  async acquire(request: WorkspaceResolutionRequest): Promise<WorkspaceConnectionLease> {
    const access = await this.router.resolve(request);
    const key = access.workspaceId;
    let entry = this.entries.get(key);
    if (entry && (entry.access.databaseName !== access.databaseName || entry.access.credentialSecretRef !== access.credentialSecretRef)) {
      if (entry.refs > 0) throw new WorkspaceConnectionError("workspace binding changed while connection is active");
      this.entries.delete(key);
      await entry.connection.close();
      entry = undefined;
    }
    if (!entry) {
      let opening = this.opening.get(key);
      if (!opening) {
        await this.reap();
        opening = this.opening.get(key);
        if (!opening) {
          if (this.entries.size + this.opening.size >= this.maxOpen) throw new WorkspaceConnectionCapacityError(this.maxOpen);
          opening = this.router.openResolved(access).then(({ access: openedAccess, connection }) => {
            const created: PoolEntry = { access: openedAccess, connection, refs: 0, lastUsed: this.now() };
            this.entries.set(key, created);
            return created;
          }).finally(() => { this.opening.delete(key); });
          this.opening.set(key, opening);
        }
      }
      entry = await opening;
    }
    // Refresh the lease metadata after the resolver has revalidated expiry and scope. The native
    // handle is safe to reuse only when its immutable database and credential references matched.
    entry.access = access;
    entry.refs++;
    let released = false;
    return {
      access: entry.access,
      connection: entry.connection,
      release: async () => {
        if (released) return;
        released = true;
        entry!.refs--;
        entry!.lastUsed = this.now();
      },
    };
  }

  async reap(): Promise<number> {
    const cutoff = this.now() - this.idleMs;
    const stale = [...this.entries.values()].filter((entry) => entry.refs === 0 && entry.lastUsed <= cutoff);
    for (const entry of stale) { this.entries.delete(entry.access.workspaceId); await entry.connection.close(); }
    return stale.length;
  }

  async close(): Promise<void> {
    const entries = [...this.entries.values()];
    this.entries.clear();
    await Promise.all(entries.map((entry) => entry.connection.close()));
  }
}
