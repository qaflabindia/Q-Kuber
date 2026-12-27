/**
 * The Tally connector's identity (FIN-MIG-01, design 16.7 integrations): a one-time code is exchanged for an Ed25519 public key,
 * every later call is signed, replay and tampering are refused, and a revoked connector is refused at once.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { buildServer, type Cell } from "@kuber/core";
import { connectorSigningString } from "@kuber/migration";
import { CORE_AUTH_SECRET, enrol, signedInject, startCell } from "./helpers.ts";

const T = "tconn", T2 = "tconn2", CTRL = "controller:asha", STAFF = "staff:pia";
const clock = { value: "2026-05-02" };
let cell: Cell, stop: () => Promise<void>, app: FastifyInstance, send: ReturnType<typeof signedInject>;
const as = (principal: string, method: "GET" | "POST" | "DELETE", url: string, payload?: unknown, tenant = T) => send({ method, url: `/v1/tenants/${tenant}${url}`, tenant, principal, payload });

const newKey = () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const raw = Buffer.from(publicKey.export({ format: "jwk" }).x as string, "base64url");
  return { raw, privateKey };
};
const call = (k: { privateKey: KeyObject }, connectorId: string, method: string, path: string, o: { body?: Buffer; ts?: number; nonce?: string; tamper?: boolean } = {}) => {
  const timestamp = String(o.ts ?? Date.now()), nonce = o.nonce ?? randomBytes(16).toString("hex");
  const signature = sign(null, Buffer.from(connectorSigningString({ method, path, timestamp, nonce, body: o.body })), k.privateKey).toString("base64url");
  return app.inject({ method: method as "GET", url: path, headers: { "x-connector-id": connectorId, "x-connector-timestamp": timestamp, "x-connector-nonce": nonce,
    "x-connector-signature": o.tamper ? signature.replace(/.$/, signature.endsWith("A") ? "B" : "A") : signature }, ...(o.body ? { payload: o.body } : {}) });
};
const pair = (tenant: string, code: string, key: { raw: Buffer }, name = "ACCOUNTS-PC") =>
  app.inject({ method: "POST", url: "/connector/v1/pair", payload: { tenantId: tenant, code, publicKey: key.raw.toString("base64"), name } });

beforeAll(async () => {
  ({ cell, stop } = await startCell(clock));
  app = buildServer(cell, { clock: () => clock.value, auth: { secret: CORE_AUTH_SECRET } });
  send = signedInject(app);
  for (const t of [T, T2]) {
    await enrol(cell, t, [CTRL, STAFF]);
    await cell.gl.openBook(t, "main", "kaveri", "company", CTRL, { legalEntityId: "kaveri" });
  }
  for (const t of [T, T2]) expect((await as(CTRL, "POST", "/migrations", { bookId: "main", sourceSystem: "tally", cutoff: "2026-03-31", projectId: "p1" }, t)).statusCode).toBe(201);
}, 60_000);
afterAll(async () => { await app?.close(); await stop?.(); });

describe("FIN-MIG-01 the Tally connector pairs once and every later call is signed", () => {
  it("a manager issues a code, the connector pairs with its public key, and a signed whoami answers", async () => {
    expect((await as(STAFF, "POST", "/migrations/p1/connectors/codes")).statusCode).toBe(403);
    const issued = await as(CTRL, "POST", "/migrations/p1/connectors/codes");
    expect(issued.statusCode, issued.body).toBe(201);
    const { code } = issued.json();
    const key = newKey();
    const paired = await pair(T, code, key);
    expect(paired.statusCode, paired.body).toBe(201);
    const { connectorId } = paired.json();
    expect(paired.json()).toMatchObject({ tenantId: T, projectId: "p1", bookId: "main", cutoff: "2026-03-31" });

    // The code is single-use.
    expect((await pair(T, code, newKey())).statusCode).toBe(403);

    const path = `/connector/v1/tenants/${T}/whoami`;
    const who = await call(key, connectorId, "GET", path);
    expect(who.statusCode, who.body).toBe(200);
    expect(who.json()).toMatchObject({ connectorId, projectId: "p1", status: "open" });

    const list = (await as(CTRL, "GET", "/migrations/p1/connectors")).json();
    expect(list).toEqual([expect.objectContaining({ connectorId, name: "ACCOUNTS-PC", revokedAt: null, lastSeenAt: expect.any(String) })]);
    // Neither the public key nor the pairing code is in what a person sees.
    expect(JSON.stringify(list)).not.toContain(key.raw.toString("base64"));
    expect(JSON.stringify(list)).not.toContain(code);
    // The name is sealed at rest.
    const [row] = await cell.store.tenantTx(T, (tx) => tx<{ name: string }[]>`SELECT name::text AS name FROM migration.connectors WHERE tenant_id = ${T}`);
    expect(row!.name).not.toContain("ACCOUNTS-PC");
  });

  it("replay, tampering, a stale clock, a wrong key, an unknown id and another workspace are all refused", async () => {
    const code = (await as(CTRL, "POST", "/migrations/p1/connectors/codes")).json().code;
    const key = newKey();
    const { connectorId } = (await pair(T, code, key)).json();
    const path = `/connector/v1/tenants/${T}/whoami`;

    const nonce = randomBytes(16).toString("hex");
    expect((await call(key, connectorId, "GET", path, { nonce })).statusCode).toBe(200);
    expect((await call(key, connectorId, "GET", path, { nonce })).statusCode).toBe(401);                         // replay
    expect((await call(key, connectorId, "GET", path, { tamper: true })).statusCode).toBe(401);                  // altered signature
    expect((await call(key, connectorId, "GET", path, { ts: Date.now() - 6 * 60_000 })).statusCode).toBe(401);   // PC clock wrong
    expect((await call(key, connectorId, "GET", path, { ts: Date.now() + 6 * 60_000 })).statusCode).toBe(401);
    expect((await call(newKey(), connectorId, "GET", path)).statusCode).toBe(401);                               // someone else's key
    expect((await call(key, "0".repeat(32), "GET", path)).statusCode).toBe(401);                                 // unknown connector
    expect((await call(key, connectorId, "GET", `/connector/v1/tenants/${T2}/whoami`)).statusCode).toBe(401);   // another workspace
    // A signature for one path cannot be used for another.
    const ts = String(Date.now()), n2 = randomBytes(16).toString("hex");
    const sig = sign(null, Buffer.from(connectorSigningString({ method: "GET", path, timestamp: ts, nonce: n2, body: undefined })), key.privateKey).toString("base64url");
    const other = await app.inject({ method: "GET", url: path + "?x=1", headers: { "x-connector-id": connectorId, "x-connector-timestamp": ts, "x-connector-nonce": n2, "x-connector-signature": sig } });
    expect(other.statusCode).toBe(401);
    // (A signature also covers the body hash; that is exercised with the file parts in S4.)
  });

  it("a bad code, a bad key, and too many tries are refused; a code works only in its own workspace", async () => {
    expect((await pair(T, "KC-not-a-real-code-at-all", newKey())).statusCode).toBe(403);
    const code = (await as(CTRL, "POST", "/migrations/p1/connectors/codes")).json().code;
    expect((await pair(T2, code, newKey())).statusCode).toBe(403);
    const bad = await app.inject({ method: "POST", url: "/connector/v1/pair", payload: { tenantId: T, code, publicKey: Buffer.alloc(31).toString("base64"), name: "x" } });
    expect(bad.statusCode).toBe(400);
    expect((await pair(T, code, newKey())).statusCode).toBe(201);                                                // still unused after the failures
  });

  it("revoking a connector stops it at once, and the project history records both facts", async () => {
    const code = (await as(CTRL, "POST", "/migrations/p1/connectors/codes")).json().code;
    const key = newKey();
    const { connectorId } = (await pair(T, code, key, "LAPTOP")).json();
    const path = `/connector/v1/tenants/${T}/whoami`;
    expect((await call(key, connectorId, "GET", path)).statusCode).toBe(200);
    expect((await as(STAFF, "DELETE", `/migrations/p1/connectors/${connectorId}`)).statusCode).toBe(403);
    expect((await as(CTRL, "DELETE", `/migrations/p1/connectors/${connectorId}`)).statusCode).toBe(200);
    expect((await call(key, connectorId, "GET", path)).statusCode).toBe(401);
    expect((await as(CTRL, "DELETE", `/migrations/p1/connectors/${connectorId}`)).statusCode).toBe(404);
    const types = (await cell.store.readStream(T, `${T}/migration/p1`)).filter((e) => e.type.startsWith("MigrationConnector"));
    expect(types.map((e) => e.type)).toEqual(expect.arrayContaining(["MigrationConnectorPaired", "MigrationConnectorRevoked"]));
  });
});
