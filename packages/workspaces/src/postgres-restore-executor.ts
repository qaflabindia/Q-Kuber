import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { MigrationRollbackInput, MigrationRunContext, MigrationRunResult } from "./migration-runner.ts";
import type { VerifiedWorkspaceRestoreExecutor, WorkspaceBackupRecord } from "./backup.ts";

const execFileAsync = promisify(execFile);
const DATABASE = /^[a-z][a-z0-9_-]{0,62}$/;

export interface WorkspaceDatabaseUrlResolver {
  resolve(input: { workspaceId: string; databaseName: string }): Promise<{ databaseUrl: string }>;
}

export interface WorkspaceBackupArtifactSource {
  resolve(backup: WorkspaceBackupRecord): Promise<{ dumpPath: string }>;
}

export interface PgRestoreCommand {
  restore(input: { databaseUrl: string; dumpPath: string }): Promise<void>;
}

/** Executes pg_restore without a shell; credentials remain inside the argv boundary. */
export class ExecFilePgRestoreCommand implements PgRestoreCommand {
  constructor(private readonly executable = "pg_restore") {}
  async restore(input: { databaseUrl: string; dumpPath: string }): Promise<void> {
    await execFileAsync(this.executable, ["--dbname", input.databaseUrl, "--no-owner", "--exit-on-error", input.dumpPath], { maxBuffer: 1024 * 1024 });
  }
}

/** Production-shaped restore adapter; cloud artifact and credential providers remain injected. */
export class PostgresWorkspaceRestoreExecutor implements VerifiedWorkspaceRestoreExecutor {
  constructor(
    private readonly urls: WorkspaceDatabaseUrlResolver,
    private readonly artifacts: WorkspaceBackupArtifactSource,
    private readonly command: PgRestoreCommand,
  ) {}

  async restore(input: MigrationRollbackInput & MigrationRunContext & { backup: WorkspaceBackupRecord }): Promise<MigrationRunResult> {
    if (!DATABASE.test(input.databaseName)) throw new Error("restore database name is unsafe");
    const resolved = await this.urls.resolve({ workspaceId: input.workspaceId, databaseName: input.databaseName });
    const url = new URL(resolved.databaseUrl);
    const databaseName = decodeURIComponent(url.pathname.replace(/^\//, ""));
    if (databaseName !== input.databaseName) throw new Error("restore credential URL targets a different workspace database");
    if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") throw new Error("restore credential URL must be PostgreSQL");
    const artifact = await this.artifacts.resolve(input.backup);
    if (!artifact.dumpPath.trim()) throw new Error("restore artifact path is empty");
    await this.command.restore({ databaseUrl: resolved.databaseUrl, dumpPath: artifact.dumpPath });
    return { databaseName: input.databaseName, schemaRevision: input.expectedSchemaRevision };
  }
}
