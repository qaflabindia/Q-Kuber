/**
 * The work memory's rows (AGT-40), as erasure sees them. The memory engine keeps them in its own database under
 * its own keys (engine.json), not the tenant's, so deleting a tenant's keys leaves them readable: a shredded
 * tenant's rows have to be deleted. See agent/work-memory.ts for how they are written.
 */
import postgres from "postgres";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** How the rows are named in purge results and in what `keys verify` reports. */
export const MEMORY_TABLE = "kuber_memory.amc_records";
const DATABASE = "kuber_memory";                    // used only when engine.json cannot be read (KUBER_MEMORY_DATABASE)

export interface MemoryRecords {
  count(tenant: string): Promise<number>;
  /** Delete a tenant's rows (idempotent); returns how many there were. */
  purge(tenant: string): Promise<number>;
  close(): Promise<void>;
}

/**
 * The engine's database URL, with only what the Node driver understands (it would send sslrootcert to the server;
 * the CA comes from NODE_EXTRA_CA_CERTS). engine.json holds keys and a password: errors must not echo it.
 */
function engineDatabase(config: string): string {
  let u: URL;
  try { u = new URL((JSON.parse(readFileSync(config, "utf8")) as { url: string }).url); }
  catch { throw new Error(`cannot read a database URL from ${config}`); }
  if (u.protocol !== "postgres:" && u.protocol !== "postgresql:")
    throw new Error(`work memory is kept in ${u.protocol.replace(":", "")}, which these commands cannot erase`);
  for (const k of [...u.searchParams.keys()]) if (k !== "sslmode") u.searchParams.delete(k);
  return u.toString();
}

/**
 * The work memory database is the one engine.json names (KUBER_MEMORY_CONFIG, or memory/engine.json beside the
 * master key file). Without a readable engine.json, a `kuber_memory` database on the owner's server is still
 * checked, so a missing mount never passes for "nothing to erase". Neither: this instance has no work memory.
 */
export function workMemoryRecords(ownerUrl: string, env: NodeJS.ProcessEnv = process.env): MemoryRecords {
  let opened: Promise<postgres.Sql | null> | undefined;
  const connect = (url: string) => postgres(url, { max: 1, onnotice: () => undefined, connect_timeout: 10 });

  async function open(): Promise<postgres.Sql | null> {
    const keyFile = env.KUBER_MASTER_KEY_FILE;
    const config = [env.KUBER_MEMORY_CONFIG, keyFile && join(dirname(keyFile), "memory", "engine.json")]
      .find((p): p is string => !!p && existsSync(p));
    if (config) return connect(engineDatabase(config));
    const database = env.KUBER_MEMORY_DATABASE || DATABASE;
    const owner = connect(ownerUrl);
    try {
      if (!(await owner`SELECT 1 FROM pg_database WHERE datname = ${database}`).length) return null;
    } finally { await owner.end(); }
    const u = new URL(ownerUrl); u.pathname = `/${database}`;
    return connect(u.toString());
  }

  /** The connection, or null when there is no work memory (or the engine has not made its table yet). */
  async function table(): Promise<postgres.Sql | null> {
    const sql = await (opened ??= open());
    if (!sql) return null;
    const [r] = await sql<{ t: string | null }[]>`SELECT to_regclass('public.amc_records')::text AS t`;
    return r!.t ? sql : null;
  }

  return {
    async count(tenant) {
      const sql = await table();
      return sql ? (await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM public.amc_records WHERE tenant = ${tenant}`)[0]!.n : 0;
    },
    async purge(tenant) {
      const sql = await table();
      return sql ? (await sql`DELETE FROM public.amc_records WHERE tenant = ${tenant}`).count : 0;
    },
    async close() {
      const sql = await opened?.catch(() => null);
      opened = undefined;
      await sql?.end();
    },
  };
}
