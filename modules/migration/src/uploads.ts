/**
 * Resumable uploads for big source files (FIN-MIG-01, design 16.7 files: checksums, sequence and duplicate detection,
 * quarantine of partial files). A client declares the file (name, size, SHA-256), sends it in numbered parts of a fixed
 * size in any order, and completes it. Nothing is read until every part is there and the whole file hashes to what was
 * declared; a partial upload never reaches the import. Parts are spooled to disk, so memory holds one part at a time.
 * The connector (and the web page) use the same calls.
 */
import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, open, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isIsoDate } from "@kuber/contracts";
import type { Migration } from "./service.ts";
import { MigrationError } from "./types.ts";
import { STREAM_LIMITS } from "./tally-stream.ts";

export const PART_SIZE = 4 * 1024 * 1024;
const STALE_MS = 24 * 3600 * 1000;
type Purpose = "source" | "delta" | "comparison";
interface UploadRow { upload_id: string; project_id: string; name: string; purpose: Purpose; as_of: string | null; total_bytes: string; sha256: string; part_size: number; parts: number[]; status: string; file_id: string | null }

export class Uploads {
  constructor(private m: Migration, private dir = join(tmpdir(), "kuber-uploads")) {}

  private path = (tenant: string, uploadId: string) => join(this.dir, tenant.replace(/[^A-Za-z0-9_.-]/g, "_"), uploadId);
  private partCount = (u: { total_bytes: string; part_size: number }) => Math.ceil(Number(u.total_bytes) / u.part_size);
  private view = (u: UploadRow) => ({ uploadId: u.upload_id, name: u.name, purpose: u.purpose, bytes: Number(u.total_bytes), sha256: u.sha256, partSize: u.part_size, partCount: this.partCount(u),
    received: [...u.parts].sort((a, b) => a - b), status: u.status, fileId: u.file_id });

  private async get(tx: import("postgres").TransactionSql, tenant: string, projectId: string, uploadId: string, lock = false): Promise<UploadRow> {
    const [u] = lock
      ? await tx<UploadRow[]>`SELECT upload_id, project_id, name, purpose, as_of::text AS as_of, total_bytes, sha256, part_size, parts, status, file_id FROM migration.uploads WHERE tenant_id = ${tenant} AND project_id = ${projectId} AND upload_id = ${uploadId} FOR UPDATE`
      : await tx<UploadRow[]>`SELECT upload_id, project_id, name, purpose, as_of::text AS as_of, total_bytes, sha256, part_size, parts, status, file_id FROM migration.uploads WHERE tenant_id = ${tenant} AND project_id = ${projectId} AND upload_id = ${uploadId}`;
    if (!u) throw new MigrationError("no_upload", `no upload ${uploadId}`, 404);
    return u;
  }

  async start(tenant: string, principal: string, projectId: string, f: { name: string; purpose?: Purpose; asOf?: string; bytes: number; sha256: string }) {
    if (!Number.isInteger(f.bytes) || f.bytes <= 0) throw new MigrationError("bad_size", "the file size must be a positive whole number of bytes", 400);
    if (f.bytes > STREAM_LIMITS.maxBytes) throw new MigrationError("file_too_large", `the file is larger than ${STREAM_LIMITS.maxBytes} bytes`, 413);
    if (!/^[0-9a-f]{64}$/i.test(f.sha256)) throw new MigrationError("bad_hash", "sha256 must be 64 hex characters", 400);
    if (f.asOf !== undefined && !isIsoDate(f.asOf)) throw new MigrationError("bad_date", `as-of ${f.asOf} is not a real date`, 400);
    const purpose = f.purpose ?? "source";
    const uploadId = randomUUID();
    const row = await this.m.d.store.tenantTx(tenant, async (tx) => {
      await this.m.manageable(tenant, principal, projectId, tx);
      await tx`INSERT INTO migration.uploads (tenant_id, upload_id, project_id, name, purpose, as_of, total_bytes, sha256, part_size, status, created_by)
        VALUES (${tenant}, ${uploadId}, ${projectId}, ${f.name.slice(0, 200)}, ${purpose}, ${f.asOf ?? null}, ${f.bytes}, ${f.sha256.toLowerCase()}, ${PART_SIZE}, 'open', ${principal})`;
      return this.get(tx, tenant, projectId, uploadId);
    });
    const file = this.path(tenant, uploadId);
    await mkdir(join(file, ".."), { recursive: true });
    await (await open(file, "w")).close();
    await this.sweep(tenant).catch(() => undefined);
    return this.view(row);
  }

  async status(tenant: string, projectId: string, uploadId: string) {
    return this.view(await this.m.d.store.tenantTx(tenant, (tx) => this.get(tx, tenant, projectId, uploadId)));
  }

  /** One numbered part (from 0); sending a part again replaces it. */
  async part(tenant: string, principal: string, projectId: string, uploadId: string, n: number, body: Buffer) {
    return this.m.d.store.tenantTx(tenant, async (tx) => {
      await this.m.manageable(tenant, principal, projectId, tx);
      const u = await this.get(tx, tenant, projectId, uploadId, true);
      if (u.status !== "open") throw new MigrationError("upload_closed", `upload ${uploadId} is ${u.status}`, 409);
      const count = this.partCount(u), total = Number(u.total_bytes);
      if (!Number.isInteger(n) || n < 0 || n >= count) throw new MigrationError("bad_part", `part ${n} is not one of 0 to ${count - 1}`, 400);
      const want = n === count - 1 ? total - n * u.part_size : u.part_size;
      if (body.length !== want) throw new MigrationError("bad_part_size", `part ${n} must be ${want} bytes, not ${body.length}`, 400);
      const fh = await open(this.path(tenant, uploadId), "r+").catch(() => { throw new MigrationError("upload_lost", "the upload's data is gone (the server restarted): start the upload again", 410); });
      try { await fh.write(body, 0, body.length, n * u.part_size); } finally { await fh.close(); }
      const parts = [...new Set([...u.parts, n])];
      await tx`UPDATE migration.uploads SET parts = ${tx.json(parts)} WHERE tenant_id = ${tenant} AND upload_id = ${uploadId}`;
      return this.view({ ...u, parts });
    });
  }

  /** Check every part is there and the bytes hash to the declared SHA-256, then read the file as an import. */
  async complete(tenant: string, principal: string, projectId: string, uploadId: string) {
    const u = await this.m.d.store.tenantTx(tenant, async (tx) => {
      await this.m.manageable(tenant, principal, projectId, tx);
      return this.get(tx, tenant, projectId, uploadId, true);
    });
    if (u.status === "complete") return { ...(await this.m.fileView(tenant, projectId, u.file_id!)), duplicate: true };
    if (u.status !== "open") throw new MigrationError("upload_closed", `upload ${uploadId} is ${u.status}`, 409);
    const count = this.partCount(u), missing = Array.from({ length: count }, (_, i) => i).filter((i) => !u.parts.includes(i));
    if (missing.length) throw new MigrationError("parts_missing", `${missing.length} of ${count} parts are missing (first: ${missing[0]})`, 409, { missing: missing.slice(0, 100) });
    const file = this.path(tenant, uploadId);
    const st = await stat(file).catch(() => null);
    if (!st) throw new MigrationError("upload_lost", "the upload's data is gone (the server restarted): start the upload again", 410);
    if (st.size !== Number(u.total_bytes)) throw new MigrationError("size_mismatch", `the spooled file is ${st.size} bytes, not the declared ${u.total_bytes}`, 409);
    try {
      const r = await this.m.importStream(tenant, principal, projectId, { name: u.name, purpose: u.purpose, ...(u.as_of ? { asOf: u.as_of } : {}), bytes: Number(u.total_bytes), sha256: u.sha256,
        open: () => createReadStream(file, { highWaterMark: 1 << 20 }) });
      await this.m.d.store.tenantTx(tenant, (tx) => tx`UPDATE migration.uploads SET status = 'complete', file_id = ${r.fileId} WHERE tenant_id = ${tenant} AND upload_id = ${uploadId}`);
      await rm(file, { force: true });
      return r;
    } catch (e) {
      // A file that cannot be read, or is not the declared one, is not retried: the client starts again.
      await this.m.d.store.tenantTx(tenant, (tx) => tx`UPDATE migration.uploads SET status = 'aborted' WHERE tenant_id = ${tenant} AND upload_id = ${uploadId}`);
      await rm(file, { force: true });
      throw e;
    }
  }

  async abort(tenant: string, principal: string, projectId: string, uploadId: string) {
    await this.m.d.store.tenantTx(tenant, async (tx) => {
      await this.m.manageable(tenant, principal, projectId, tx);
      const u = await this.get(tx, tenant, projectId, uploadId, true);
      if (u.status === "open") await tx`UPDATE migration.uploads SET status = 'aborted' WHERE tenant_id = ${tenant} AND upload_id = ${uploadId}`;
    });
    await rm(this.path(tenant, uploadId), { force: true });
    return { uploadId, status: "aborted" };
  }

  /** Open uploads older than a day are abandoned: remove their spooled data. */
  private async sweep(tenant: string) {
    const stale = await this.m.d.store.tenantTx(tenant, (tx) => tx<{ upload_id: string }[]>`
      UPDATE migration.uploads SET status = 'aborted' WHERE tenant_id = ${tenant} AND status = 'open' AND created_at < now() - ${STALE_MS / 1000} * interval '1 second' RETURNING upload_id`);
    for (const s of stale) await rm(this.path(tenant, s.upload_id), { force: true });
  }
}
