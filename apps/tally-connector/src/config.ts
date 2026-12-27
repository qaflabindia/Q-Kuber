/** The connector's local files: what it is paired to and how far it has read. Written atomically; contains no secret and no Tally data. */
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

export interface Config {
  server: string; tenant: string; connectorId: string; projectId: string;
  tally: { host: string; port: number };
  /** The one Tally company that belongs to this project, and where its history starts (first day of a month). */
  company?: { name: string; from: string };
  throttleMs: number; intervalMinutes: number;
  /** Local hours the service syncs in (default: night). `--now` ignores it. */
  offHours: { from: number; to: number } | null;
  rereadMonths: number;
}
export interface State {
  initialDone: boolean; maxAlterId: number; lastSyncAt: string | null; lastError: string | null; revoked: boolean;
  /** SHA-256 of what was last sent for each month ("2026-04") and for the masters ("masters"): unchanged content is not sent again. */
  sent: Record<string, string>;
  /** An upload in progress, by file hash, so a restart sends only the parts that are missing. */
  pending: Record<string, string>;
  filesSent: number;
}
export const defaultConfig = (c: Pick<Config, "server" | "tenant" | "connectorId" | "projectId">): Config => ({ ...c, tally: { host: "127.0.0.1", port: 9000 }, throttleMs: 2000, intervalMinutes: 15,
  offHours: { from: 22, to: 6 }, rereadMonths: 1 });
export const emptyState = (): State => ({ initialDone: false, maxAlterId: 0, lastSyncAt: null, lastError: null, revoked: false, sent: {}, pending: {}, filesSent: 0 });

async function readJson<T>(p: string): Promise<T | null> { try { return JSON.parse(await readFile(p, "utf8")) as T; } catch { return null; } }
async function writeJson(p: string, v: unknown) { const tmp = `${p}.tmp`; await writeFile(tmp, JSON.stringify(v, null, 2)); await rename(tmp, p); }

export class Files {
  readonly configPath: string;
  readonly statePath: string;
  constructor(readonly dir: string) { this.configPath = join(dir, "config.json"); this.statePath = join(dir, "state.json"); }
  async init() { await mkdir(this.dir, { recursive: true }); }
  config() { return readJson<Config>(this.configPath); }
  saveConfig(c: Config) { return writeJson(this.configPath, c); }
  async state() { return { ...emptyState(), ...(await readJson<State>(this.statePath) ?? {}) }; }
  saveState(s: State) { return writeJson(this.statePath, s); }
}
