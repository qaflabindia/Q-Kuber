/**
 * A big Tally file arrives in numbered parts over HTTP (FIN-MIG-01, design 16.7): declared with its SHA-256, checked
 * before anything is read, read in pieces, retained gzip-compressed and sealed. Nothing partial reaches the import.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { buildServer, type Cell } from "@kuber/core";
import { PART_SIZE } from "@kuber/migration";
import { CORE_AUTH_SECRET, ROOT, enrol, signedInject, startCell } from "./helpers.ts";

const T = "tupload", B = "main", CTRL = "controller:asha", STAFF = "staff:pia";
const clock = { value: "2026-05-02" };
let cell: Cell, stop: () => Promise<void>, app: FastifyInstance, send: ReturnType<typeof signedInject>;
const as = (principal: string, method: "GET" | "POST" | "PUT" | "DELETE", url: string, payload?: unknown, contentType?: string) =>
  send({ method, url: `/v1/tenants/${T}${url}`, tenant: T, principal, payload, ...(contentType ? { contentType } : {}) });
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const fx = (name: string) => readFileSync(join(ROOT, "tests", "fixtures", "migration", name), "utf8");
const wrap = (body: string) => `<?xml version="1.0"?><ENVELOPE><BODY><IMPORTDATA><REQUESTDATA>${body}</REQUESTDATA></IMPORTDATA></BODY></ENVELOPE>`;
const msg = (x: string) => `<TALLYMESSAGE>${x}</TALLYMESSAGE>`;

beforeAll(async () => {
  ({ cell, stop } = await startCell(clock));
  app = buildServer(cell, { clock: () => clock.value, auth: { secret: CORE_AUTH_SECRET } });
  send = signedInject(app);
  await enrol(cell, T, [CTRL, STAFF]);
  await cell.gl.openBook(T, B, "kaveri", "company", CTRL, { legalEntityId: "kaveri" });
}, 60_000);
afterAll(async () => { await app?.close(); await stop?.(); });

const N = 24_000;
const bigFile = () => {
  const parts: string[] = [msg(`<LEDGER NAME="Sales"><GUID>gs</GUID><PARENT>Sales Accounts</PARENT></LEDGER>`), msg(`<LEDGER NAME="Cash"><GUID>gc</GUID><PARENT>Cash-in-Hand</PARENT></LEDGER>`)];
  for (let i = 0; i < N; i++) parts.push(msg(`<VOUCHER VCHTYPE="Sales"><GUID>v${i}</GUID><DATE>20260405</DATE><VOUCHERTYPENAME>Sales</VOUCHERTYPENAME><VOUCHERNUMBER>S-${i}</VOUCHERNUMBER>` +
    `<NARRATION>${"narration text for voucher ".repeat(6)}${i}</NARRATION><ALLLEDGERENTRIES.LIST><LEDGERNAME>Cash</LEDGERNAME><AMOUNT>-${i + 1}.00</AMOUNT></ALLLEDGERENTRIES.LIST>` +
    `<ALLLEDGERENTRIES.LIST><LEDGERNAME>Sales</LEDGERNAME><AMOUNT>${i + 1}.00</AMOUNT></ALLLEDGERENTRIES.LIST></VOUCHER>`));
  return Buffer.from(wrap(parts.join("\n")), "ascii");
};
/** One open project per book: each test gets its own book. */
const newProject = async (id: string) => {
  if (id !== "up1") await cell.gl.openBook(T, `b-${id}`, id, "company", CTRL, { legalEntityId: id });
  const r = await as(CTRL, "POST", "/migrations", { bookId: id === "up1" ? B : `b-${id}`, sourceSystem: "tally", cutoff: "2026-03-31", projectId: id });
  expect(r.statusCode, r.body).toBe(201);
  return r.json().projectId as string;
};
const putPart = (project: string, id: string, n: number, bytes: Buffer, principal = CTRL) =>
  as(principal, "PUT", `/migrations/${project}/uploads/${id}/parts/${n}`, bytes.toString("ascii"), "application/octet-stream");

describe("FIN-MIG-01 a file larger than the whole-document limit arrives in parts and is read in pieces", () => {
  it("declare, send the parts out of order (one twice), complete: every voucher read, original gzip-compressed and verified", async () => {
    const project = await newProject("up1");
    const file = bigFile();
    expect(file.length).toBeGreaterThan(8 * 1024 * 1024);
    const count = Math.ceil(file.length / PART_SIZE);
    const start = await as(CTRL, "POST", `/migrations/${project}/uploads`, { name: "daybook-big.xml", bytes: file.length, sha256: sha(file) });
    expect(start.statusCode, start.body).toBe(201);
    const up = start.json();
    expect(up).toMatchObject({ partSize: PART_SIZE, partCount: count, received: [], status: "open" });
    const part = (n: number) => file.subarray(n * PART_SIZE, Math.min(file.length, (n + 1) * PART_SIZE));

    // A part of the wrong size, an index outside the file, and a member without the right are refused.
    expect((await putPart(project, up.uploadId, 0, part(0).subarray(1))).statusCode).toBe(400);
    expect((await putPart(project, up.uploadId, count, part(0))).statusCode).toBe(400);
    expect((await putPart(project, up.uploadId, 0, part(0), STAFF)).statusCode).toBe(403);

    const order = [...Array(count).keys()].reverse();
    for (const n of order.slice(0, -1)) expect((await putPart(project, up.uploadId, n, part(n))).statusCode).toBe(200);
    expect((await putPart(project, up.uploadId, order[0]!, part(order[0]!))).statusCode).toBe(200);          // the same part again replaces it
    const early = await as(CTRL, "POST", `/migrations/${project}/uploads/${up.uploadId}/complete`);
    expect(early.statusCode).toBe(409);
    expect(early.json().error ?? early.json().code ?? early.body).toMatch(/parts_missing|parts are missing/);
    expect((await as(CTRL, "GET", `/migrations/${project}/uploads/${up.uploadId}`)).json().received).toHaveLength(count - 1);

    expect((await putPart(project, up.uploadId, order.at(-1)!, part(order.at(-1)!))).statusCode).toBe(200);
    const done = await as(CTRL, "POST", `/migrations/${project}/uploads/${up.uploadId}/complete`);
    expect(done.statusCode, done.body).toBe(201);
    expect(done.json()).toMatchObject({ fileHash: sha(file), bytes: file.length, counts: { accounts: 2, vouchers: N } });

    const files = await cell.migration.files(T, project);
    const orig = await cell.migration.original(T, project, files[0]!.fileId);
    expect(orig).toMatchObject({ verified: true, bytes: file.length });
    const [row] = await cell.store.tenantTx(T, (tx) => tx<{ original_encoding: string; length: number }[]>`SELECT original_encoding, length(original) AS length FROM migration.files WHERE tenant_id = ${T} AND project_id = ${project}`);
    expect(row!.original_encoding).toBe("gzip");
    expect(row!.length).toBeLessThan(file.length / 3);                     // compressed, then sealed

    const x = await cell.migration.extract(T, project);
    expect(x.vouchers).toHaveLength(N);
    expect(x.vouchers[N - 1]!.row).toBe(N);
    const again = await as(CTRL, "POST", `/migrations/${project}/uploads/${up.uploadId}/complete`);
    expect(again.statusCode).toBe(200);
    expect(again.json()).toMatchObject({ duplicate: true, fileHash: sha(file) });
  }, 120_000);

  it("a file that is not the one declared is refused whole, and nothing is imported", async () => {
    const project = await newProject("up2");
    const file = bigFile();
    const start = (await as(CTRL, "POST", `/migrations/${project}/uploads`, { name: "x.xml", bytes: file.length, sha256: sha(Buffer.from("something else")) })).json();
    for (let n = 0; n * PART_SIZE < file.length; n++) await putPart(project, start.uploadId, n, file.subarray(n * PART_SIZE, (n + 1) * PART_SIZE));
    const done = await as(CTRL, "POST", `/migrations/${project}/uploads/${start.uploadId}/complete`);
    expect(done.statusCode).toBe(409);
    expect(await cell.migration.files(T, project)).toEqual([]);
    expect((await as(CTRL, "GET", `/migrations/${project}/uploads/${start.uploadId}`)).json().status).toBe("aborted");
    expect((await putPart(project, start.uploadId, 0, file.subarray(0, PART_SIZE))).statusCode).toBe(409);   // closed
  }, 120_000);

  it("a small file takes the same path and reads exactly as a direct upload", async () => {
    const direct = await newProject("up3"), viaParts = await newProject("up4");
    const text = Buffer.from(fx("tally-masters.xml"), "ascii");
    const d = await as(CTRL, "POST", `/migrations/${direct}/files`, { name: "tally-masters.xml", content: text.toString("utf8") });
    const s = (await as(CTRL, "POST", `/migrations/${viaParts}/uploads`, { name: "tally-masters.xml", bytes: text.length, sha256: sha(text) })).json();
    expect((await putPart(viaParts, s.uploadId, 0, text)).statusCode).toBe(200);
    const done = await as(CTRL, "POST", `/migrations/${viaParts}/uploads/${s.uploadId}/complete`);
    expect(done.statusCode, done.body).toBe(201);
    expect(done.json().counts).toEqual(d.json().counts);
    expect(done.json().fileHash).toBe(d.json().fileHash);
  });

  it("the declaration is checked: a bad hash, a zero size and a size over the limit are refused", async () => {
    const project = await newProject("up5");
    expect((await as(CTRL, "POST", `/migrations/${project}/uploads`, { name: "x.xml", bytes: 10, sha256: "nothex" })).statusCode).toBe(400);
    expect((await as(CTRL, "POST", `/migrations/${project}/uploads`, { name: "x.xml", bytes: 0, sha256: "a".repeat(64) })).statusCode).toBe(400);
    expect((await as(CTRL, "POST", `/migrations/${project}/uploads`, { name: "x.xml", bytes: 300 * 1024 * 1024, sha256: "a".repeat(64) })).statusCode).toBe(413);
  });
});
