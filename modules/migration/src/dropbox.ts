/**
 * The SFTP drop (CN4, S6): for a customer whose IT will not allow the connector. The customer's own export is copied to a folder that
 * only that project can write to; this watcher in core imports it through the same path as an upload.
 *
 *   <root>/<tenant>/<project>/incoming/<file> and <file>.manifest.json  {name, size, sha256, purpose?, asOf?}
 *   done/        what was imported, with a small result file     quarantine/   what was refused, with the reason code (never content)
 *
 * A file is read only when its manifest matches (name, size, SHA-256), it has been still for a while (a half-written file is left alone
 * until complete), and a content check passes (a text export, not an executable or archive; an optional scanner command can veto too).
 * The folder is the authority for which project a file belongs to: the SFTP server confines each drop account to its own folder.
 */
import { createReadStream } from "node:fs";
import { mkdir, readdir, rename, stat, writeFile, open, readFile } from "node:fs/promises";
import { join } from "node:path";
import { isIsoDate } from "@kuber/contracts";
import type { Migration } from "./service.ts";
import { MigrationError } from "./types.ts";

export const DROP_QUIET_MS = 60_000;
const STALE_MS = 7 * 24 * 3600 * 1000;
const SAFE = /^[A-Za-z0-9_.-]{1,120}$/;
type Purpose = "source" | "delta" | "comparison";
export interface DropResult { tenant: string; project: string; file: string; outcome: "imported" | "quarantined" | "waiting" | "unknown_project"; reason?: string }

/** The first bytes must look like a text export (UTF-8 or UTF-16 XML), not an archive or program. Returns a reason code, or null when fine. */
export function scanHead(head: Buffer): string | null {
  if (head.length === 0) return "empty";
  const magic = [[0x4d, 0x5a], [0x7f, 0x45, 0x4c, 0x46], [0x50, 0x4b, 0x03, 0x04], [0x1f, 0x8b], [0x23, 0x21], [0x25, 0x50, 0x44, 0x46], [0xd0, 0xcf, 0x11, 0xe0]];
  if (magic.some((m) => m.every((b, i) => head[i] === b))) return "not_a_text_export";
  const utf16 = (head[0] === 0xff && head[1] === 0xfe) || (head[0] === 0xfe && head[1] === 0xff) || (head.length > 1 && head[1] === 0 && head[0] !== 0);
  let text = head.toString("utf8");
  if (utf16) text = (head[0] === 0xfe && head[1] === 0xff ? Buffer.from(head.subarray(2)).swap16() : head).toString("utf16le");
  text = text.replace(/^﻿/, "").trimStart();
  if (!utf16 && head.includes(0)) return "not_a_text_export";
  return text.startsWith("<") ? null : "not_an_xml_export";
}

export class Dropbox {
  constructor(private m: Migration, private root: string, private o: { quietMs?: number; now?: () => number; scanner?: (path: string) => Promise<boolean> } = {}) {}
  private now = () => this.o.now?.() ?? Date.now();

  /** One pass over every tenant and project folder. */
  async scanOnce(): Promise<DropResult[]> {
    const out: DropResult[] = [];
    for (const tenant of await this.dirs(this.root)) for (const project of await this.dirs(join(this.root, tenant))) {
      if (!SAFE.test(tenant) || !SAFE.test(project)) continue;
      out.push(...(await this.project(tenant, project)));
    }
    return out;
  }
  private async dirs(p: string) { try { return (await readdir(p, { withFileTypes: true })).filter((d) => d.isDirectory() && !d.name.startsWith(".")).map((d) => d.name); } catch { return []; } }

  private async project(tenant: string, project: string): Promise<DropResult[]> {
    const dir = join(this.root, tenant, project), inc = join(dir, "incoming"), out: DropResult[] = [];
    let names: string[];
    try { names = await readdir(inc); } catch { return out; }
    const p = await this.m.project(tenant, project).catch(() => null);
    for (const name of names.filter((n) => !n.endsWith(".manifest.json") && !n.startsWith(".") && !n.endsWith(".part"))) {
      if (!p) { out.push({ tenant, project, file: name, outcome: "unknown_project" }); continue; }
      out.push(await this.one(tenant, project, dir, name));
    }
    return out;
  }

  private async one(tenant: string, project: string, dir: string, name: string): Promise<DropResult> {
    const path = join(dir, "incoming", name), mpath = `${path}.manifest.json`, r = { tenant, project, file: name };
    const st = await stat(path);
    const age = this.now() - st.mtimeMs;
    const refuse = async (reason: string): Promise<DropResult> => {
      const q = join(dir, "quarantine");
      await mkdir(q, { recursive: true });
      await rename(path, join(q, name)).catch(() => undefined);
      await rename(mpath, join(q, `${name}.manifest.json`)).catch(() => undefined);
      await writeFile(join(q, `${name}.reason.json`), JSON.stringify({ reason, at: new Date(this.now()).toISOString() }));
      return { ...r, outcome: "quarantined", reason };
    };
    const wait = async (reason: string): Promise<DropResult> => age > STALE_MS ? refuse(reason) : { ...r, outcome: "waiting", reason };
    if (!SAFE.test(name)) return refuse("bad_file_name");

    let man: { name?: unknown; size?: unknown; sha256?: unknown; purpose?: unknown; asOf?: unknown };
    try { man = JSON.parse(await readFile(mpath, "utf8")); } catch (e) { return (e as NodeJS.ErrnoException).code === "ENOENT" ? wait("no_manifest") : refuse("bad_manifest"); }
    if (man.name !== name) return refuse("manifest_name_mismatch");
    if (!Number.isInteger(man.size) || (man.size as number) <= 0 || typeof man.sha256 !== "string" || !/^[0-9a-f]{64}$/i.test(man.sha256)) return refuse("bad_manifest");
    const purpose = (man.purpose ?? "source") as Purpose;
    if (!["source", "delta", "comparison"].includes(purpose) || (man.asOf !== undefined && (typeof man.asOf !== "string" || !isIsoDate(man.asOf)))) return refuse("bad_manifest");
    if (st.size < (man.size as number)) return wait("incomplete");
    if (st.size > (man.size as number)) return refuse("size_mismatch");
    if (age < (this.o.quietMs ?? DROP_QUIET_MS)) return { ...r, outcome: "waiting", reason: "still_arriving" };

    const fh = await open(path, "r");
    const head = Buffer.alloc(4096);
    const { bytesRead } = await fh.read(head, 0, 4096, 0).finally(() => fh.close());
    const bad = scanHead(head.subarray(0, bytesRead)) ?? (this.o.scanner && !(await this.o.scanner(path)) ? "scanner_refused" : null);
    if (bad) return refuse(bad);

    try {
      const res = await this.m.importStream(tenant, this.m.dropActor, project, { name, purpose, ...(man.asOf ? { asOf: man.asOf as string } : {}), bytes: st.size, sha256: man.sha256 as string,
        open: () => createReadStream(path, { highWaterMark: 1 << 20 }) });
      const done = join(dir, "done");
      await mkdir(done, { recursive: true });
      await rename(path, join(done, name)); await rename(mpath, join(done, `${name}.manifest.json`)).catch(() => undefined);
      await writeFile(join(done, `${name}.result.json`), JSON.stringify({ fileId: res.fileId, at: new Date(this.now()).toISOString() }));
      return { ...r, outcome: "imported" };
    } catch (e) {
      if (e instanceof MigrationError && e.status >= 500) throw e;                // ours to retry on the next pass
      return refuse(e instanceof MigrationError ? e.code : "unreadable");
    }
  }
}
