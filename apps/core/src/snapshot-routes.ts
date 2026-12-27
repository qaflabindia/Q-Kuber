/**
 * Workspace snapshot, export and restore (ORG-13; Settings → Admin → Backups). All settings.manage.
 *
 *   GET  /v1/tenants/:t/settings/snapshots                          list (time, size, creator, kind)
 *   POST /v1/tenants/:t/settings/snapshots                          take a snapshot now            fresh passkey
 *   GET  /v1/tenants/:t/settings/snapshots/:id/file                 download the .kbs file         fresh passkey
 *   GET  /v1/tenants/:t/settings/snapshots/:id/check                what a restore would do, and every check
 *   POST /v1/tenants/:t/settings/snapshots/:id/restore              { confirm }                     fresh passkey
 *   POST /v1/tenants/:t/settings/snapshots/:id/remove               delete (pre-restore ones are pinned)  fresh passkey
 *   POST /v1/tenants/:t/settings/snapshots/uploads                  start an import                fresh passkey
 *   PUT  /v1/tenants/:t/settings/snapshots/uploads/:upload/:seq     { data: base64 }, ≤ 4 MiB per part
 *   POST /v1/tenants/:t/settings/snapshots/uploads/:upload/finish   { sha256 }: verify and keep     fresh passkey
 */
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { Cell } from "./cell.ts";
import { MAX_SNAPSHOT_BYTES, UPLOAD_CHUNK_BYTES, WorkspaceSnapshots } from "./workspace-snapshot.ts";

type Who = (req: FastifyRequest, action: "settings.manage", scope: { allBooks: true }) => Promise<{ tenant: string; principal: string }>;

export function registerSnapshotRoutes(app: FastifyInstance, cell: Cell, d: { who: Who; stepUpAt: (req: FastifyRequest) => number | undefined; snapshots?: WorkspaceSnapshots }) {
  const snaps = d.snapshots ?? new WorkspaceSnapshots(cell.store, Date.now, (t) => { cell.gl.forgetTenant(t); cell.rates.forgetTenant(t); });
  const me = (req: FastifyRequest) => d.who(req, "settings.manage", { allBooks: true });
  const Uuid = z.string().uuid();
  type T = { Params: { tenant: string } };
  type S = { Params: { tenant: string; id: string } };
  const limits = { maxBytes: MAX_SNAPSHOT_BYTES, chunkBytes: UPLOAD_CHUNK_BYTES };

  app.get<T>("/v1/tenants/:tenant/settings/snapshots", async (req) => {
    const { tenant } = await me(req);
    return { snapshots: await snaps.list(tenant), limits };
  });
  app.post<T>("/v1/tenants/:tenant/settings/snapshots", async (req) => {
    const { tenant, principal } = await me(req);
    return { snapshot: await snaps.create(tenant, principal, d.stepUpAt(req)) };
  });
  app.get<S>("/v1/tenants/:tenant/settings/snapshots/:id/file", async (req, reply) => {
    const { tenant, principal } = await me(req);
    const f = await snaps.file(tenant, principal, d.stepUpAt(req), Uuid.parse(req.params.id));
    return reply.header("content-type", "application/x-tar").header("content-disposition", `attachment; filename="${f.fileName}"`)
      .header("x-content-sha256", f.sha256).header("cache-control", "no-store").send(f.file);
  });
  app.get<S>("/v1/tenants/:tenant/settings/snapshots/:id/check", async (req) => {
    const { tenant } = await me(req);
    const c = await snaps.check(tenant, Uuid.parse(req.params.id));
    const m = c.manifest;
    return { ok: c.ok, problems: c.problems, phrase: c.phrase, removedEvents: c.removedEvents, reinsertedEvents: c.reinsertedEvents,
      takenAt: m.takenAt, takenBy: m.takenBy, kind: m.kind, eventHead: m.eventHead, dataKeyVersions: m.dataKeyVersions,
      tables: m.tables.map((t) => ({ name: t.name, rows: t.rows })), excluded: m.excluded };
  });
  app.post<S>("/v1/tenants/:tenant/settings/snapshots/:id/restore", async (req) => {
    const { tenant, principal } = await me(req);
    const b = z.object({ confirm: z.string().max(200) }).strict().parse(req.body);
    return { restore: await snaps.restore(tenant, principal, d.stepUpAt(req), Uuid.parse(req.params.id), b.confirm) };
  });
  app.post<S>("/v1/tenants/:tenant/settings/snapshots/:id/remove", async (req) => {
    const { tenant, principal } = await me(req);
    await snaps.remove(tenant, principal, d.stepUpAt(req), Uuid.parse(req.params.id));
    return { snapshots: await snaps.list(tenant) };
  });
  app.post<T>("/v1/tenants/:tenant/settings/snapshots/uploads", async (req) => {
    const { tenant, principal } = await me(req);
    return snaps.beginUpload(tenant, principal, d.stepUpAt(req));
  });
  app.put<{ Params: { tenant: string; upload: string; seq: string } }>("/v1/tenants/:tenant/settings/snapshots/uploads/:upload/:seq",
    { bodyLimit: Math.ceil(UPLOAD_CHUNK_BYTES * 4 / 3) + 1024 }, async (req) => {
      const { tenant, principal } = await me(req);
      const b = z.object({ data: z.string().max(Math.ceil(UPLOAD_CHUNK_BYTES * 4 / 3) + 4).regex(/^[A-Za-z0-9+/]*={0,2}$/) }).strict().parse(req.body);
      await snaps.putChunk(tenant, principal, Uuid.parse(req.params.upload), Number(req.params.seq), Buffer.from(b.data, "base64"));
      return { ok: true };
    });
  app.post<{ Params: { tenant: string; upload: string } }>("/v1/tenants/:tenant/settings/snapshots/uploads/:upload/finish", async (req) => {
    const { tenant, principal } = await me(req);
    const b = z.object({ sha256: z.string().regex(/^[0-9a-f]{64}$/) }).strict().parse(req.body);
    return { snapshot: await snaps.finishUpload(tenant, principal, d.stepUpAt(req), Uuid.parse(req.params.upload), b.sha256) };
  });
}
