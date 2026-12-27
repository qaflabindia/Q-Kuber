import { afterAll, beforeAll, describe, expect, it } from "vitest";
import postgres, { type Sql } from "postgres";
import { randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PostgresTemplateDatabase, postgresDatabaseAdmin, postgresWorkspaceConnectionProvider, provisionRecord,
  type OnboardingRequest, type WorkspaceAccess,
} from "../packages/workspaces/src/index.ts";
import { freshDatabase } from "./helpers.ts";

const adminUrl = process.env.TEST_DATABASE_ADMIN_URL ?? "postgres://kuber@localhost:5433/postgres";
const suffix = randomBytes(3).toString("hex");
const request = (tenantId: string, id: string): OnboardingRequest => ({
  requestId: `req_physical_${id}_${suffix}`, idempotencyKey: `idem_physical_${id}_${suffix}`, tenantId,
  region: "india-mumbai", environment: "staging", templateRevision: "template-physical-2026.10.29",
  requestedOwner: `owner:${id}`, requestedAt: "2026-10-29T12:00:00.000Z",
});

let template: Awaited<ReturnType<typeof freshDatabase>>;
let admin: Sql;
let targetA: Awaited<ReturnType<typeof freshDatabase>> | undefined;
let targetB: Awaited<ReturnType<typeof freshDatabase>> | undefined;
let accessA: WorkspaceAccess, accessB: WorkspaceAccess;
let sourceAUrl = "";
let restoreName = "";
let restoreUrl = "";
const hasPgTools = (() => { try { execFileSync("pg_dump", ["--version"], { stdio: "ignore" }); execFileSync("pg_restore", ["--version"], { stdio: "ignore" }); return true; } catch { return false; } })();
const runPgTool = (command: "pg_dump" | "pg_restore", args: string[]) => {
  try { execFileSync(command, args, { stdio: ["ignore", "pipe", "pipe"] }); }
  catch (error) {
    const detail = error as { stderr?: Buffer; status?: number };
    throw new Error(`${command} failed (exit ${detail.status ?? "unknown"}): ${detail.stderr?.toString().trim() ?? "no stderr"}`);
  }
};

beforeAll(async () => {
  template = await freshDatabase();
  const templateSql = postgres(template.ownerUrl, { max: 1, onnotice: () => undefined });
  await templateSql`CREATE TABLE workspace_probe (value TEXT NOT NULL)`;
  await templateSql`INSERT INTO workspace_probe (value) VALUES ('template')`;
  await templateSql.end();

  admin = postgres(adminUrl, { max: 2, onnotice: () => undefined });
  const templateName = new URL(template.ownerUrl).pathname.slice(1);
  const database = new PostgresTemplateDatabase(postgresDatabaseAdmin(admin), templateName, "template-physical-2026.10.29");
  const a = provisionRecord(request("ten_physical_a", "a"), "2026-10-29T12:01:00.000Z");
  const b = provisionRecord(request("ten_physical_b", "b"), "2026-10-29T12:01:00.000Z");
  await database.cloneTemplate({ workspace: a, templateRevision: a.templateRevision });
  await database.cloneTemplate({ workspace: b, templateRevision: b.templateRevision });

  const urlFor = (databaseName: string) => { const u = new URL(template.ownerUrl); u.pathname = `/${databaseName}`; return u.toString(); };
  sourceAUrl = urlFor(a.databaseName);
  accessA = { tenantId: a.tenantId, workspaceId: a.workspaceId, databaseName: a.databaseName, credentialSecretRef: a.credentialSecretRef, expiresAt: "2027-10-29T13:00:00.000Z" };
  accessB = { tenantId: b.tenantId, workspaceId: b.workspaceId, databaseName: b.databaseName, credentialSecretRef: b.credentialSecretRef, expiresAt: "2027-10-29T13:00:00.000Z" };
  const provider = postgresWorkspaceConnectionProvider({ resolve: async (ref) => ({ databaseUrl: ref === accessA.credentialSecretRef ? urlFor(a.databaseName) : urlFor(b.databaseName) }) }, { requireTls: false });
  const [ha, hb] = await Promise.all([provider.open(accessA), provider.open(accessB)]);
  const sqlA = ha.sql!, sqlB = hb.sql!;
  await sqlA`INSERT INTO workspace_probe (value) VALUES ('A')`;
  await sqlB`INSERT INTO workspace_probe (value) VALUES ('B')`;
  const aName = new URL(urlFor(a.databaseName)).pathname.slice(1);
  const bName = new URL(urlFor(b.databaseName)).pathname.slice(1);
  targetA = { url: urlFor(a.databaseName), ownerUrl: urlFor(a.databaseName), systemUrl: urlFor(a.databaseName), drop: async () => { await admin.unsafe(`DROP DATABASE IF EXISTS "${aName}" WITH (FORCE)`); } };
  targetB = { url: urlFor(b.databaseName), ownerUrl: urlFor(b.databaseName), systemUrl: urlFor(b.databaseName), drop: async () => { await admin.unsafe(`DROP DATABASE IF EXISTS "${bName}" WITH (FORCE)`); } };
  await ha.close(); await hb.close();
});

afterAll(async () => {
  if (restoreName) await admin?.unsafe(`DROP DATABASE IF EXISTS "${restoreName}" WITH (FORCE)`);
  await targetA?.drop();
  await targetB?.drop();
  await admin?.end();
  await template?.drop();
});

describe("physical workspace isolation rehearsal", () => {
  it("clones two databases and keeps their business data separate", async () => {
    const templateName = new URL(template.ownerUrl).pathname.slice(1);
    expect(accessA.databaseName).not.toBe(accessB.databaseName);
    expect(accessA.databaseName).not.toBe(templateName);
    const names = new Map([[accessA.credentialSecretRef, accessA.databaseName], [accessB.credentialSecretRef, accessB.databaseName]]);
    const provider = postgresWorkspaceConnectionProvider({ resolve: async (ref) => { const u = new URL(template.ownerUrl); u.pathname = `/${names.get(ref)!}`; return { databaseUrl: u.toString() }; } }, { requireTls: false });
    const [ha, hb] = await Promise.all([provider.open(accessA), provider.open(accessB)]);
    try {
      const aRows = await ha.sql!<{ value: string }[]>`SELECT value FROM workspace_probe ORDER BY value`;
      const bRows = await hb.sql!<{ value: string }[]>`SELECT value FROM workspace_probe ORDER BY value`;
      expect(aRows.map((row) => row.value)).toEqual(["A", "template"]);
      expect(bRows.map((row) => row.value)).toEqual(["B", "template"]);
    } finally { await ha.close(); await hb.close(); }
  });

  it.skipIf(!hasPgTools)("restores one workspace backup without importing the other workspace", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kuber-workspace-restore-"));
    const dump = join(dir, "workspace.dump");
    restoreName = `kbr_restore_${suffix}`;
    const restore = new URL(sourceAUrl);
    restore.pathname = `/${restoreName}`;
    restoreUrl = restore.toString();
    try {
      runPgTool("pg_dump", ["--format=custom", `--file=${dump}`, `--dbname=${sourceAUrl}`]);
      await admin.unsafe(`CREATE DATABASE "${restoreName}"`);
      runPgTool("pg_restore", ["--dbname", restoreUrl, "--no-owner", "--exit-on-error", dump]);
      const restored = postgres(restoreUrl, { max: 1, onnotice: () => undefined });
      try {
        const rows = await restored<{ value: string }[]>`SELECT value FROM workspace_probe ORDER BY value`;
        expect(rows.map((row) => row.value)).toEqual(["A", "template"]);
        expect(rows.map((row) => row.value)).not.toContain("B");
      } finally { await restored.end(); }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
