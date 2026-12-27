/**
 * The CA co-signature and the evidence pack (FIN-MIG-02, S13 / W7, W13): a superuser names the CA, the go-live checklist waits for the
 * CA's co-signature of a complete comparison, a change to the comparison needs it again, the CA cannot also sign the go-live; and one
 * document per migration carries the evidence for the auditor, closed by a hash.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { buildServer, type Cell } from "@kuber/core";
import { canonical, sha256 } from "@kuber/contracts";
import type { Migration } from "@kuber/migration";
import { CORE_AUTH_SECRET, ROOT, SoftAuthenticator, enrol, signedInject, startCell, type SignedRequest } from "./helpers.ts";

const T = "tca", SU = "superuser:ravi", CTRL = "controller:asha", CA = "auditor:meena", STAFF = "staff:pia", CUTOFF = "2026-03-31", TO = "2026-04-30";
const clock = { value: "2026-05-02" };
const fx = (n: string) => readFileSync(join(ROOT, "tests", "fixtures", "migration", n), "utf8");
let cell: Cell, stop: () => Promise<void>, app: FastifyInstance, m: Migration, send: ReturnType<typeof signedInject>, comparisonId: string;
const as = (principal: string | null, method: SignedRequest["method"], url: string, payload?: unknown) => send({ method, url: `/v1/tenants/${T}${url}`, tenant: T, principal, payload });
const code = async (p: Promise<unknown>) => { try { await p; return null; } catch (e) { return (e as { code?: string }).code ?? String(e); } };
const ca = async () => (await m.goLiveIntent(T, "p", comparisonId)).checklist.find((x) => /CA co-signed/.test(x.label));

beforeAll(async () => {
  ({ cell, stop } = await startCell(clock));
  app = buildServer(cell, { clock: () => clock.value, auth: { secret: CORE_AUTH_SECRET } });
  send = signedInject(app);
  m = cell.migration;
  const key = new SoftAuthenticator();
  const o = (await as(null, "POST", "/identity/registration/options", { displayName: "Ravi" })).json();
  expect((await as(null, "POST", "/identity/registration/verify", { displayName: "Ravi", response: key.create(o) })).json().principal).toBe(SU);
  await enrol(cell, T, [CTRL, CA, STAFF]);
  await cell.gl.openBook(T, "main", "kaveri", "company", SU, { legalEntityId: "kaveri" });
  await m.createProject(T, CTRL, { bookId: "main", sourceSystem: "tally", cutoff: CUTOFF, projectId: "p" });
  await m.importFile(T, CTRL, "p", { name: "masters.xml", content: fx("tally-masters.xml") });
  await m.importFile(T, CTRL, "p", { name: "daybook.xml", content: fx("tally-daybook.xml") });
  await m.importFile(T, CTRL, "p", { name: "tb-cutoff.xml", content: fx("tally-tb-2026-03-31.xml"), asOf: CUTOFF });
  await m.approveMapping(T, CTRL, "p", { acceptSuggested: true });
  await m.approveMapping(T, CTRL, "p", { rows: [{ sourceKey: "Capital Account", accountId: "CAPITAL" }] });
  await m.load(T, CTRL, "p");
  await m.delta(T, CTRL, "p", { asOf: TO });
  await m.importFile(T, CTRL, "p", { name: "tb-apr.xml", content: fx("tally-tb-2026-04-30.xml"), asOf: TO, purpose: "comparison" });
  const c = await m.compare(T, CTRL, "p", { from: "2026-04-01", to: TO });
  comparisonId = c.comparisonId;
}, 120_000);
afterAll(async () => { await app?.close(); await stop?.(); });

describe("FIN-MIG-02 CA co-signature", () => {
  it("without a designated CA the checklist has no CA line; naming one needs a superuser, an auditor or controller, and someone else", async () => {
    expect(await ca()).toBeUndefined();
    expect((await as(CTRL, "POST", "/migrations/p/ca", { ca: CA })).statusCode).toBe(403);                      // a controller cannot name the CA
    expect(await code(m.designateCa(T, SU, "p", { ca: SU }))).toBe("bad_ca");
    expect(await code(m.designateCa(T, SU, "p", { ca: STAFF }))).toBe("bad_ca");
    expect(await code(m.designateCa(T, SU, "p", { ca: "auditor:nobody" }))).toBeTruthy();                       // not a member
    const r = await as(SU, "POST", "/migrations/p/ca", { ca: CA, note: "Meena & Co" });
    expect(r.statusCode, r.body).toBe(201);
    expect(await ca()).toMatchObject({ ok: false, detail: `waiting for ${CA}` });
  });

  it("only the CA co-signs, and only a comparison whose differences are all explained", async () => {
    expect(await code(m.caCosign(T, CTRL, "p", comparisonId))).toBe("not_ca");
    expect(await code(m.caCosign(T, CA, "p", comparisonId))).toBe("differences_open");
    const c = await m.comparison(T, "p", comparisonId);
    for (const d of c.differences) await m.explain(T, CTRL, "p", comparisonId, { key: d.key, category: "timing", note: "booked in one system first; settles after cut-over" });
    const r = await as(CA, "POST", "/migrations/p/ca/cosign", { comparisonId });
    expect(r.statusCode, r.body).toBe(201);
    expect(r.json()).toMatchObject({ kind: "ca_cosign", ca: CA, comparisonId, reconciled: true });
    expect(await ca()).toMatchObject({ ok: true });
  });

  it("an explanation changed after the co-signature takes it back until the CA signs again", async () => {
    const c = await m.comparison(T, "p", comparisonId);
    await m.explain(T, CTRL, "p", comparisonId, { key: c.differences[0]!.key, category: "timing", note: "revised wording after the CA's review" });
    expect(await ca()).toMatchObject({ ok: false });
    await m.caCosign(T, CA, "p", comparisonId);
    expect(await ca()).toMatchObject({ ok: true });
  });

  it("the CA does not also sign the go-live", async () => {
    expect(await code(m.goLive(T, CA, "p", comparisonId, { subjectHash: "0".repeat(64) }, async () => { throw new Error("not reached"); }))).toBe("ca_cannot_go_live");
  });
});

describe("FIN-MIG-02 evidence pack", () => {
  it("one document carries files by hash, mapping, loads, comparisons with explanations, decisions and the CA's co-signature, closed by a hash, without file content", async () => {
    const r = await as(CA, "GET", "/migrations/p/evidence-pack");                                               // the auditor reads it
    expect(r.statusCode, r.body).toBe(200);
    expect(r.headers["content-disposition"]).toMatch(/evidence-pack-p\.json/);
    const pack = r.json();
    expect(pack).toMatchObject({ kind: "migration-evidence-pack", project: { projectId: "p", cutoff: CUTOFF, sourceSystem: "tally", status: "open" } });
    expect([...new Set(pack.files.map((f: { purpose: string }) => f.purpose))].sort()).toEqual(["comparison", "source"]);
    expect(pack.files.every((f: { fileHash: string; name: string }) => /^[0-9a-f]{64}$/.test(f.fileHash) && f.name)).toBe(true);
    expect(pack.mapping.summary.unmapped).toBe(0);
    expect(pack.loads).toEqual([expect.objectContaining({ kind: "target", status: "active", reconciled: true })]);
    expect(pack.reconciliations[0].reconciled).toBe(true);
    expect(pack.comparisons[0]).toMatchObject({ comparisonId, open: 0 });
    expect(pack.comparisons[0].differences.every((d: { explanation: unknown }) => d.explanation)).toBe(true);
    expect(pack.decisions.map((d: { kind: string }) => d.kind)).toEqual(expect.arrayContaining(["ca_designation", "ca_cosign"]));
    expect(pack.ca).toMatchObject({ designated: CA, cosign: { ca: CA, comparisonId } });
    expect(r.body).not.toMatch(/<ENVELOPE|<VOUCHER|accountNumber/);                                            // names and hashes, never the files' content or bank details
    const { packHash, ...rest } = pack;
    expect(packHash).toBe(sha256(canonical(rest)));
  });
});
