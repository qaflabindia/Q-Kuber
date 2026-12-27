/**
 * What the Tally connector on a customer's PC calls (CN3/CN4). Outside the /v1/* gate, like /device/pair: there is no signed-in person.
 * Pairing is authenticated by a one-time code; every later call by the connector's own Ed25519 signature over the method, path,
 * timestamp, nonce and body hash (modules/migration connectors.ts), with the nonce claimed once against the same replay store the
 * rest of the core uses. A connector can reach only its own project's connector routes; it holds no member rights.
 */
import type { FastifyInstance, FastifyRequest } from "fastify";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { z } from "zod";
import { PART_SIZE, MigrationError, CONNECTOR_SKEW_MS } from "@kuber/migration";
import { RateLimiter } from "@kuber/auth/rate-limit";
import type { ReplayStore } from "@kuber/auth";
import type { Cell } from "./cell.ts";

const Pair = z.object({
  tenantId: z.string().min(1), code: z.string().min(8).max(100),
  /** Base64 of the connector's raw 32-byte Ed25519 public key. */
  publicKey: z.string().min(1), name: z.string().min(1).max(80),
});

export const CONNECTOR_HEADERS = { id: "x-connector-id", timestamp: "x-connector-timestamp", nonce: "x-connector-nonce", signature: "x-connector-signature" } as const;

export function registerConnectorRoutes(app: FastifyInstance, cell: Cell, replay: ReplayStore, limiter = new RateLimiter()) {
  app.register(async (api) => {
    // Keep the exact body bytes: the signature covers their hash.
    const raw = new WeakMap<FastifyRequest, Buffer>();
    api.addHook("preParsing", async (req, _reply, payload) => {
      const chunks: Buffer[] = [];
      let length = 0;
      const limit = PART_SIZE + 1024;
      if (Number(req.headers["content-length"]) > limit) throw new MigrationError("payload_too_large", "request body exceeds the limit", 413);
      for await (const c of payload.iterator({ destroyOnReturn: false })) {
        const b = Buffer.isBuffer(c) ? c : Buffer.from(c);
        length += b.length;
        if (length > limit) throw new MigrationError("payload_too_large", "request body exceeds the limit", 413);
        chunks.push(b);
      }
      const all = Buffer.concat(chunks, length);
      raw.set(req, all);
      const again = Readable.from([all]) as Readable & { receivedEncodedLength?: number };
      again.receivedEncodedLength = all.length;
      return again;
    });
    // The application/octet-stream parser (a part of a file) is the one migration-routes.ts adds to the app.

    /** Authenticate a signed call; returns the connector's tenant and project. */
    const connector = async (req: FastifyRequest) => {
      const tenant = (req.params as { tenant?: string }).tenant;
      if (!tenant) throw new MigrationError("unauthenticated", "the connector's signature is not valid", 401);
      const h = (k: keyof typeof CONNECTOR_HEADERS) => { const v = req.headers[CONNECTOR_HEADERS[k]]; return Array.isArray(v) ? v[0] : v; };
      const c = await cell.migration.connectors.authenticate(tenant, { connectorId: h("id"), timestamp: h("timestamp"), nonce: h("nonce"), signature: h("signature"),
        method: req.method, path: req.url, body: raw.get(req) ?? null });
      if (!(await replay.claim(`connector|${c.connectorId}|${h("nonce")}`, Date.now() + 2 * CONNECTOR_SKEW_MS))) throw new MigrationError("replayed", "that request was already used", 401);
      return { tenant, ...c };
    };

    // The release feed: manifest.json, manifest.sig and <version>/<file>, read from KUBER_RELEASE_DIR. Public on purpose: trust is the
    // release signature the connector checks, not who asked. Plain names only; nothing outside the directory can be named.
    api.get("/connector/v1/releases/*", async (req, reply) => {
      const dir = process.env.KUBER_RELEASE_DIR;
      const parts = (req.params as { "*": string })["*"].split("/");
      const plain = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
      if (!dir || parts.length > 2 || !parts.every((x) => plain.test(x))) return reply.code(404).send({ error: "not_found", message: "no such release file" });
      try {
        const body = await readFile(join(dir, ...parts));
        return reply.header("content-type", "application/octet-stream").header("cache-control", "no-cache").send(body);
      } catch { return reply.code(404).send({ error: "not_found", message: "no such release file" }); }
    });

    api.post("/connector/v1/pair", async (req, reply) => {
      const v = limiter.hit(`connector-pair|${req.ip}`, { max: 10, windowMs: 10 * 60_000 });
      if (!v.ok) return reply.code(429).header("retry-after", String(v.retryAfter)).send({ error: "rate_limited", message: `Too many pairing attempts. Wait ${v.retryAfter} s and try again.` });
      const b = Pair.parse(req.body);
      const r = await cell.migration.connectors.pair(b.tenantId, { code: b.code, publicKey: Buffer.from(b.publicKey, "base64"), name: b.name });
      return reply.code(201).send({ ...r, tenantId: b.tenantId, partSize: PART_SIZE, serverTime: Date.now() });
    });

    // Sending a file: the same resumable parts as a person's upload (uploads.ts), signed by the connector. It acts for its own project only.
    type UP = { Params: { tenant: string; id: string; n: string } };
    const actor = (c: { connectorId: string }) => `system:connector-${c.connectorId}`;
    api.post<{ Params: { tenant: string } }>("/connector/v1/tenants/:tenant/uploads", async (req, reply) => {
      const c = await connector(req);
      const b = z.object({ name: z.string().min(1).max(200), bytes: z.number().int().positive(), sha256: z.string().regex(/^[0-9a-fA-F]{64}$/),
        purpose: z.enum(["source", "delta", "comparison"]).optional(), asOf: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional() }).parse(req.body);
      return reply.code(201).send(await cell.migration.uploads.start(c.tenant, actor(c), c.projectId, b));
    });
    api.get<UP>("/connector/v1/tenants/:tenant/uploads/:id", async (req) => { const c = await connector(req); return cell.migration.uploads.status(c.tenant, c.projectId, req.params.id); });
    api.put<UP>("/connector/v1/tenants/:tenant/uploads/:id/parts/:n", { bodyLimit: PART_SIZE + 1024 }, async (req) => {
      const c = await connector(req);
      if (!Buffer.isBuffer(req.body)) throw new MigrationError("bad_part", "send the part as application/octet-stream", 415);
      return cell.migration.uploads.part(c.tenant, actor(c), c.projectId, req.params.id, Number(req.params.n), req.body);
    });
    api.post<UP>("/connector/v1/tenants/:tenant/uploads/:id/complete", async (req, reply) => {
      const c = await connector(req);
      const r = await cell.migration.uploads.complete(c.tenant, actor(c), c.projectId, req.params.id);
      return reply.code("duplicate" in r && r.duplicate ? 200 : 201).send(r);
    });
    api.delete<UP>("/connector/v1/tenants/:tenant/uploads/:id", async (req) => { const c = await connector(req); return cell.migration.uploads.abort(c.tenant, actor(c), c.projectId, req.params.id); });
    /** The connector's own report of its state, shown to the person who manages the project. */
    api.post<{ Params: { tenant: string } }>("/connector/v1/tenants/:tenant/status", async (req) => {
      const c = await connector(req);
      const b = z.object({ state: z.enum(["idle", "syncing", "waiting", "error"]), tallyVersion: z.string().max(40).optional(), company: z.string().max(120).optional(),
        lastAlterId: z.number().int().nonnegative().optional(), lastSyncAt: z.string().max(40).optional(), filesSent: z.number().int().nonnegative().optional(),
        error: z.string().max(500).optional(), connectorVersion: z.string().max(40).optional() }).parse(req.body);
      return cell.migration.connectors.report(c.tenant, c.connectorId, b);
    });

    /** The connector asking who it is: proves the signature, clock and pairing, and tells it its project. */
    api.get<{ Params: { tenant: string } }>("/connector/v1/tenants/:tenant/whoami", async (req) => {
      const c = await connector(req);
      const p = await cell.migration.project(c.tenant, c.projectId);
      if (!p) throw new MigrationError("no_project", "the project no longer exists", 404);
      return { connectorId: c.connectorId, tenantId: c.tenant, projectId: p.projectId, bookId: p.bookId, cutoff: p.cutoff, status: p.status, partSize: PART_SIZE, serverTime: Date.now() };
    });
  });
}
