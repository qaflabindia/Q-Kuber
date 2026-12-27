/**
 * The connector sends a big Tally file through its own signed routes (FIN-MIG-01, design 16.7): resumable parts, body bound to
 * the signature, scoped to its own project, refused the moment it is revoked, and its own status shown to the manager.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { buildServer, type Cell } from "@kuber/core";
import { PART_SIZE, connectorSigningString } from "@kuber/migration";
import { CORE_AUTH_SECRET, enrol, signedInject, startCell } from "./helpers.ts";

const T = "tingest", CTRL = "controller:asha";
const clock = { value: "2026-05-02" };
let cell: Cell, stop: () => Promise<void>, app: FastifyInstance, send: ReturnType<typeof signedInject>;
const as = (method: "GET" | "POST" | "DELETE", url: string, payload?: unknown) => send({ method, url: `/v1/tenants/${T}${url}`, tenant: T, principal: CTRL, payload });
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const wrap = (body: string) => `<?xml version="1.0"?><ENVELOPE><BODY><IMPORTDATA><REQUESTDATA>${body}</REQUESTDATA></IMPORTDATA></BODY></ENVELOPE>`;
const msg = (x: string) => `<TALLYMESSAGE>${x}</TALLYMESSAGE>`;
const N = 24_000;
const bigFile = () => {
  const parts = [msg(`<LEDGER NAME="Sales"><GUID>gs</GUID><PARENT>Sales Accounts</PARENT></LEDGER>`), msg(`<LEDGER NAME="Cash"><GUID>gc</GUID><PARENT>Cash-in-Hand</PARENT></LEDGER>`)];
  for (let i = 0; i < N; i++) parts.push(msg(`<VOUCHER VCHTYPE="Sales"><GUID>v${i}</GUID><DATE>20260405</DATE><VOUCHERTYPENAME>Sales</VOUCHERTYPENAME><VOUCHERNUMBER>S-${i}</VOUCHERNUMBER>` +
    `<NARRATION>${"narration text for voucher ".repeat(6)}${i}</NARRATION><ALLLEDGERENTRIES.LIST><LEDGERNAME>Cash</LEDGERNAME><AMOUNT>-${i + 1}.00</AMOUNT></ALLLEDGERENTRIES.LIST>` +
    `<ALLLEDGERENTRIES.LIST><LEDGERNAME>Sales</LEDGERNAME><AMOUNT>${i + 1}.00</AMOUNT></ALLLEDGERENTRIES.LIST></VOUCHER>`));
  return Buffer.from(wrap(parts.join("\n")), "ascii");
};

interface Conn { id: string; key: KeyObject; project: string }
const call = (c: Conn, method: string, path: string, o: { body?: Buffer | object; signedBody?: Buffer } = {}) => {
  const body = o.body === undefined ? undefined : Buffer.isBuffer(o.body) ? o.body : Buffer.from(JSON.stringify(o.body));
  const timestamp = String(Date.now()), nonce = randomBytes(16).toString("hex");
  const signature = sign(null, Buffer.from(connectorSigningString({ method, path, timestamp, nonce, body: o.signedBody ?? body })), c.key).toString("base64url");
  return app.inject({ method: method as "GET", url: path, headers: { "x-connector-id": c.id, "x-connector-timestamp": timestamp, "x-connector-nonce": nonce, "x-connector-signature": signature,
    ...(body ? { "content-type": Buffer.isBuffer(o.body) ? "application/octet-stream" : "application/json" } : {}) }, ...(body ? { payload: body } : {}) });
};
const pairNew = async (project: string): Promise<Conn> => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const { code } = (await as("POST", `/migrations/${project}/connectors/codes`)).json();
  const r = await app.inject({ method: "POST", url: "/connector/v1/pair", payload: { tenantId: T, code, publicKey: Buffer.from(publicKey.export({ format: "jwk" }).x as string, "base64url").toString("base64"), name: "TALLY-PC" } });
  expect(r.statusCode, r.body).toBe(201);
  return { id: r.json().connectorId, key: privateKey, project };
};
const base = `/connector/v1/tenants/${T}`;

beforeAll(async () => {
  ({ cell, stop } = await startCell(clock));
  app = buildServer(cell, { clock: () => clock.value, auth: { secret: CORE_AUTH_SECRET } });
  send = signedInject(app);
  await enrol(cell, T, [CTRL]);
  for (const b of ["a", "b"]) {
    await cell.gl.openBook(T, b, "kaveri-" + b, "company", CTRL, { legalEntityId: "kaveri-" + b });
    expect((await as("POST", "/migrations", { bookId: b, sourceSystem: "tally", cutoff: "2026-03-31", projectId: "p" + b })).statusCode).toBe(201);
  }
}, 60_000);
afterAll(async () => { await app?.close(); await stop?.(); });

describe("FIN-MIG-01 the connector sends files and reports status through signed routes", () => {
  it("sends a file over the old limit in signed parts, resumes after a refused part, and the manager sees it and the status", async () => {
    const a = await pairNew("pa"), file = bigFile();
    expect(file.length).toBeGreaterThan(8 * 1024 * 1024);
    const up = (await call(a, "POST", `${base}/uploads`, { body: { name: "daybook.xml", bytes: file.length, sha256: sha(file) } })).json();
    expect(up.partCount).toBe(Math.ceil(file.length / PART_SIZE));
    const part = (n: number) => file.subarray(n * PART_SIZE, Math.min(file.length, (n + 1) * PART_SIZE));
    const put = (n: number, o?: { signedBody?: Buffer }) => call(a, "PUT", `${base}/uploads/${up.uploadId}/parts/${n}`, { body: part(n), ...o });

    // A part whose body is not the one that was signed is refused before anything is stored.
    expect((await put(0, { signedBody: Buffer.from("other") })).statusCode).toBe(401);
    expect((await call(a, "GET", `${base}/uploads/${up.uploadId}`)).json().received).toEqual([]);
    // The connection drops after part 1: ask what arrived, send the rest.
    expect((await put(1)).statusCode).toBe(200);
    expect((await call(a, "GET", `${base}/uploads/${up.uploadId}`)).json().received).toEqual([1]);
    for (let n = 0; n < up.partCount; n++) if (n !== 1) expect((await put(n)).statusCode, String(n)).toBe(200);
    const done = await call(a, "POST", `${base}/uploads/${up.uploadId}/complete`, { body: {} });
    expect(done.statusCode, done.body).toBe(201);
    expect(done.json()).toMatchObject({ fileHash: sha(file), counts: { vouchers: N } });
    expect((await cell.migration.files(T, "pa"))[0]).toMatchObject({ purpose: "source" });

    expect((await call(a, "POST", `${base}/status`, { body: { state: "idle", tallyVersion: "Prime 5.1", company: "Kaveri Traders", lastAlterId: 5821, filesSent: 1 } })).statusCode).toBe(200);
    const list = (await as("GET", "/migrations/pa/connectors")).json();
    expect(list[0].status).toMatchObject({ state: "idle", tallyVersion: "Prime 5.1", lastAlterId: 5821 });
    expect((await call(a, "POST", `${base}/status`, { body: { state: "nonsense" } })).statusCode).toBe(400);
  }, 120_000);

  it("a connector is held to its own project and to uploads: another project's upload, a person's routes and a revoked connector are all refused", async () => {
    const a = await pairNew("pa"), b = await pairNew("pb");
    const mine = (await call(a, "POST", `${base}/uploads`, { body: { name: "x.xml", bytes: 10, sha256: "a".repeat(64) } })).json();
    expect((await call(b, "GET", `${base}/uploads/${mine.uploadId}`)).statusCode).toBe(404);
    expect((await call(b, "PUT", `${base}/uploads/${mine.uploadId}/parts/0`, { body: Buffer.alloc(10) })).statusCode).toBe(404);
    // A connector's signature is not a person's: the member routes refuse it.
    const ts = String(Date.now()), nonce = randomBytes(16).toString("hex"), path = `/v1/tenants/${T}/migrations/pa/files`;
    const sig = sign(null, Buffer.from(connectorSigningString({ method: "GET", path, timestamp: ts, nonce, body: undefined })), a.key).toString("base64url");
    expect((await app.inject({ method: "GET", url: path, headers: { "x-connector-id": a.id, "x-connector-timestamp": ts, "x-connector-nonce": nonce, "x-connector-signature": sig } })).statusCode).toBe(401);
    // Revoked in the middle of an upload: the next call is refused and nothing more arrives.
    expect((await as("DELETE", `/migrations/pa/connectors/${a.id}`)).statusCode).toBe(200);
    expect((await call(a, "PUT", `${base}/uploads/${mine.uploadId}/parts/0`, { body: Buffer.alloc(10) })).statusCode).toBe(401);
    expect((await call(a, "POST", `${base}/uploads`, { body: { name: "y.xml", bytes: 10, sha256: "a".repeat(64) } })).statusCode).toBe(401);
  });
});
