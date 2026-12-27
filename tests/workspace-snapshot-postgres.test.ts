/**
 * ORG-13 workspace snapshot, export and restore against PostgreSQL: take a snapshot, change the workspace (and another
 * workspace), restore, and compare every restorable table row for row. The other workspace, the access state and the
 * identity audit stream are untouched; events recorded after the snapshot are rolled back and recorded; the
 * pre-restore snapshot restores forward again.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHash, randomUUID } from "node:crypto";
import postgres from "postgres";
import type { FastifyInstance } from "fastify";
import { buildServer, type Cell } from "@kuber/core";
import { identityStream } from "@kuber/identity";
import { Anchorer, MemoryAnchorProvider } from "@kuber/anchor";
import { SNAPSHOT_CLEARED, SNAPSHOT_EXCLUDED, tarPack, tarUnpack } from "../apps/core/src/workspace-snapshot.ts";
import { CORE_AUTH_SECRET, enrol, signedInject, startCell } from "./helpers.ts";

const T = "snap-acme", T2 = "snap-globex", B = "main";
const P = { admin: "superuser:asha", controller: "controller:cara", late: "staff:lena" };
const KEY_VALUE = "fixture-sarvam-key-0000000000000wxyz";
const NARRATION = "Snapshot fixture narration";
let cell: Cell, stop: () => Promise<void>, app: FastifyInstance, send: ReturnType<typeof signedInject>, owner: postgres.Sql, anchorer: Anchorer, anchorSql: postgres.Sql;

const as = (principal: string, method: "GET" | "PUT" | "POST", url: string, payload?: unknown, stepUpAt?: number, tenant = T) =>
  send({ method, url: `/v1/tenants/${tenant}/settings${url}`, tenant, principal, payload, stepUpAt });
const post = (tenant: string, amount: string) => cell.gl.execute(tenant, B, { kind: "PostJournal", journalId: randomUUID(), txnDate: "2026-11-20", narration: NARRATION,
  voucherType: "journal", lines: [{ accountId: "BIZEXP", amount, dimensions: {} }, { accountId: "BANK", amount: (-BigInt(amount)).toString(), dimensions: {} }] }, { principal: P.admin });

/** Every tenant table's rows for `tenant`, as sorted JSON text (the owner connection: no row-level security). */
async function dump(tenant: string): Promise<Record<string, string[]>> {
  const tables = (await owner<{ t: string }[]>`SELECT s.nspname || '.' || c.relname AS t FROM pg_class c JOIN pg_namespace s ON s.oid = c.relnamespace
    JOIN pg_attribute a ON a.attrelid = c.oid WHERE c.relkind = 'r' AND a.attname = 'tenant_id' AND NOT a.attisdropped AND s.nspname NOT IN ('pg_catalog', 'information_schema')`).map((r) => r.t);
  const out: Record<string, string[]> = {};
  for (const t of tables) out[t] = (await owner.unsafe(`SELECT to_jsonb(x)::text AS j FROM ${t} x WHERE tenant_id = $1 ORDER BY 1`, [tenant]) as { j: string }[]).map((r) => r.j);
  return out;
}
const restorable = (d: Record<string, string[]>) => Object.fromEntries(Object.entries(d)
  .filter(([t]) => !SNAPSHOT_EXCLUDED[t] && !SNAPSHOT_CLEARED.includes(t) && t !== "es.events" && t !== "identity.settings"));
const nonIdentityEvents = async (tenant: string) => (await owner<{ event_id: string }[]>`
  SELECT event_id FROM es.events WHERE tenant_id = ${tenant} AND stream_id <> ${identityStream(tenant)} ORDER BY global_position`).map((r) => r.event_id);
const identityEvents = async (tenant: string) => (await owner<{ event_id: string; type: string }[]>`
  SELECT event_id, type FROM es.events WHERE stream_id = ${identityStream(tenant)} ORDER BY stream_version`);
const balance = async (tenant: string) => (await owner<{ b: string }[]>`SELECT coalesce(sum(amount), 0)::text AS b FROM reporting.lines WHERE tenant_id = ${tenant} AND account_id = 'BIZEXP'`)[0]!.b;

async function upload(file: Buffer, tenant = T) {
  const begin = await as(P.admin, "POST", "/snapshots/uploads", {}, Date.now(), tenant);
  expect(begin.statusCode).toBe(200);
  const { uploadId, chunkBytes } = begin.json();
  for (let i = 0, seq = 0; i < file.length; i += chunkBytes, seq++) {
    const r = await as(P.admin, "PUT", `/snapshots/uploads/${uploadId}/${seq}`, { data: file.subarray(i, i + chunkBytes).toString("base64") }, undefined, tenant);
    expect(r.statusCode).toBe(200);
  }
  return as(P.admin, "POST", `/snapshots/uploads/${uploadId}/finish`, { sha256: createHash("sha256").update(file).digest("hex") }, Date.now(), tenant);
}

beforeAll(async () => {
  let db: { ownerUrl: string; systemUrl: string };
  ({ cell, stop, db } = await startCell({ value: "2026-11-28" }));
  owner = postgres(db.ownerUrl, { max: 2, onnotice: () => undefined });
  anchorSql = postgres(db.systemUrl, { max: 2, onnotice: () => undefined });
  anchorer = new Anchorer({ sql: anchorSql, provider: new MemoryAnchorProvider(), namespace: "snap-test" });
  await enrol(cell, T, [P.admin, P.controller]);
  await enrol(cell, T2, [P.admin]);
  for (const t of [T, T2]) await cell.gl.openBook(t, B, t, "freelancer", P.admin);
  await post(T, "10000"); await post(T, "25000"); await post(T2, "7000");
  await cell.settle();
  app = buildServer(cell, { auth: { secret: CORE_AUTH_SECRET } });
  send = signedInject(app);
}, 120_000);
afterAll(async () => { await app?.close(); await owner?.end(); await anchorSql?.end(); await stop?.(); });

describe("ORG-13 workspace snapshot, export and restore", () => {
  let snapshotId = "", file: Buffer = Buffer.alloc(0), before: Record<string, string[]> = {}, eventsAtSnapshot: string[] = [];

  it("takes a timestamped snapshot only with settings.manage and a fresh passkey", async () => {
    expect((await as(P.controller, "POST", "/snapshots", {}, Date.now())).statusCode).toBe(403);
    const noStepUp = await as(P.admin, "POST", "/snapshots", {});
    expect(noStepUp.statusCode).toBe(403);
    expect(noStepUp.json().error).toBe("step_up_required");
    before = await dump(T); eventsAtSnapshot = await nonIdentityEvents(T);
    const r = await as(P.admin, "POST", "/snapshots", {}, Date.now());
    expect(r.statusCode).toBe(200);
    const s = r.json().snapshot;
    snapshotId = s.snapshotId;
    expect(s).toMatchObject({ kind: "manual", takenBy: P.admin, storedBy: P.admin, pinnedUntil: null });
    expect(s.takenAt).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    expect(s.bytes).toBeGreaterThan(1000);
    expect(s.fileName).toMatch(new RegExp(`^kuber-${T}-\\d{8}T\\d{6}Z\\.kbs$`));
    const list = await as(P.admin, "GET", "/snapshots");
    expect(list.json().snapshots.map((x: { snapshotId: string }) => x.snapshotId)).toEqual([snapshotId]);
    expect((await as(P.admin, "GET", "/snapshots", undefined, undefined, T2)).json().snapshots).toEqual([]);
  });

  it("downloads a standard tar whose data is encrypted: no plaintext rows, no credentials", async () => {
    await as(P.admin, "PUT", "/keys/SARVAM_API_KEY", { value: KEY_VALUE }, Date.now());
    expect((await as(P.admin, "GET", `/snapshots/${snapshotId}/file`)).statusCode).toBe(403);
    const r = await as(P.admin, "GET", `/snapshots/${snapshotId}/file`, undefined, Date.now());
    expect(r.statusCode).toBe(200);
    expect(r.headers["content-disposition"]).toMatch(/attachment; filename="kuber-snap-acme-\d{8}T\d{6}Z\.kbs"/);
    file = r.rawPayload;
    expect(createHash("sha256").update(file).digest("hex")).toBe(r.headers["x-content-sha256"]);
    const [m, d] = tarUnpack(file);
    expect(m!.name).toBe("manifest.json"); expect(d!.name).toBe("data.tar.gz.enc");
    const manifest = JSON.parse(m!.data.toString());
    expect(manifest).toMatchObject({ format: "kuber-workspace-snapshot/1", tenant: T, snapshotId, takenBy: P.admin });
    expect(manifest.tables.find((t: { name: string }) => t.name === "reporting.lines").rows).toBe(before["reporting.lines"]!.length);
    expect(manifest.excluded["identity.credentials"]).toBeDefined();
    expect(manifest.schema.migrations).toContain("backup-001-workspace-snapshots");
    for (const secret of [NARRATION, KEY_VALUE, "BIZEXP", T2]) expect(file.includes(Buffer.from(secret)), secret).toBe(false);
  });

  it("imports only a sound snapshot of this workspace", async () => {
    const other = await upload(file, T2);
    expect(other.statusCode).toBe(422);
    expect(other.json().message).toMatch(/belongs to workspace snap-acme; it cannot be restored into snap-globex/);
    const [m, d] = tarUnpack(file);
    const edited = JSON.parse(m!.data.toString()); edited.eventHead.events += 1;
    const tampered = await upload(tarPack([{ name: "manifest.json", data: Buffer.from(JSON.stringify(edited)) }, d!]));
    expect(tampered.statusCode).toBe(422);
    expect(tampered.json().error).toBe("snapshot_tampered");
    const same = await upload(file);
    expect(same.statusCode).toBe(200);
    expect(same.json().snapshot.snapshotId).toBe(snapshotId);   // already held: not stored twice
  });

  let afterChanges: Record<string, string[]> = {}, t2Before: Record<string, string[]> = {}, identityBefore: { event_id: string; type: string }[] = [];

  it("restores the workspace to the snapshot after checks, a fresh passkey and the typed phrase", async () => {
    await post(T, "40000"); await post(T, "1000"); await post(T2, "500");
    await enrol(cell, T, [P.late]);
    await cell.settle();
    expect(await balance(T)).toBe("76000");
    // Anchor every head on the ledger, including the events the restore is about to roll back.
    await anchorer.runOnce(T); await anchorer.runOnce(T);
    expect((await anchorer.verify(T)).problems).toEqual([]);
    afterChanges = await dump(T); t2Before = await dump(T2); identityBefore = await identityEvents(T);

    const check = await as(P.admin, "GET", `/snapshots/${snapshotId}/check`);
    expect(check.statusCode).toBe(200);
    expect(check.json()).toMatchObject({ ok: true, problems: [], reinsertedEvents: 0 });
    expect(check.json().removedEvents).toBeGreaterThanOrEqual(2);
    const phrase: string = check.json().phrase;
    expect(phrase).toMatch(new RegExp(`^RESTORE ${T} \\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d:\\d\\d$`));

    expect((await as(P.controller, "POST", `/snapshots/${snapshotId}/restore`, { confirm: phrase }, Date.now())).statusCode).toBe(403);
    expect((await as(P.admin, "POST", `/snapshots/${snapshotId}/restore`, { confirm: phrase })).json().error).toBe("step_up_required");
    const wrong = await as(P.admin, "POST", `/snapshots/${snapshotId}/restore`, { confirm: `RESTORE ${T}` }, Date.now());
    expect(wrong.statusCode).toBe(400);
    expect(wrong.json().error).toBe("confirmation_mismatch");
    expect(await balance(T)).toBe("76000");   // refused: nothing changed

    const r = await as(P.admin, "POST", `/snapshots/${snapshotId}/restore`, { confirm: phrase }, Date.now());
    expect(r.statusCode, r.body).toBe(200);
    const res = r.json().restore;
    expect(res.removedEvents).toBe(check.json().removedEvents);
    expect(res.reinsertedEvents).toBe(0);

    // Every restorable table is exactly as it was at the snapshot.
    const after = await dump(T);
    expect(restorable(after)).toEqual(restorable(before));
    expect(await nonIdentityEvents(T)).toEqual(eventsAtSnapshot);
    expect(await balance(T)).toBe("35000");
    // Access state and credentials are as they are now, not as they were.
    expect(after["identity.members"]).toEqual(afterChanges["identity.members"]);
    expect(after["identity.tenant_keys"]).toEqual(afterChanges["identity.tenant_keys"]);
    // The audit stream is never rolled back; the restore is its newest entry (after the pre-restore snapshot).
    const ids = await identityEvents(T);
    expect(ids.slice(0, identityBefore.length)).toEqual(identityBefore);
    expect(ids.slice(identityBefore.length).map((e) => e.type)).toEqual(["WorkspaceSnapshotTaken", "WorkspaceRestored"]);
    // The other workspace is untouched.
    expect(await dump(T2)).toEqual(t2Before);
    // The rollback is recorded, and the pre-restore snapshot is pinned.
    const [rec] = await owner`SELECT state, removed_events, restored_by FROM backup.restores WHERE restore_id = ${res.restoreId}`;
    expect(rec).toMatchObject({ state: "done", removed_events: res.removedEvents, restored_by: P.admin });
    expect((await owner`SELECT count(*)::int AS n FROM backup.restore_removed WHERE restore_id = ${res.restoreId}`)[0]!.n).toBe(res.removedEvents);
    const pinned = await as(P.admin, "POST", `/snapshots/${res.preRestoreSnapshotId}/remove`, {}, Date.now());
    expect(pinned.statusCode).toBe(409);
    // History still verifies, and the workspace takes new work.
    const v = await cell.store.verifyStorage({ deep: true });
    expect(v.problems).toEqual([]);
    // The rolled-back anchored events are explained by the restore record, not reported as tampering.
    expect((await anchorer.verify(T)).problems).toEqual([]);
    await post(T, "300"); await cell.settle();
    expect(await balance(T)).toBe("35300");
  });

  it("restores forward to the pre-restore snapshot, putting the rolled-back events back", async () => {
    const list = (await as(P.admin, "GET", "/snapshots")).json().snapshots as { snapshotId: string; kind: string }[];
    const pre = list.find((s) => s.kind === "pre-restore")!;
    const check = (await as(P.admin, "GET", `/snapshots/${pre.snapshotId}/check`)).json();
    expect(check).toMatchObject({ ok: true });
    expect(check.reinsertedEvents).toBeGreaterThanOrEqual(2);
    const r = await as(P.admin, "POST", `/snapshots/${pre.snapshotId}/restore`, { confirm: check.phrase }, Date.now());
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json().restore.reinsertedEvents).toBe(check.reinsertedEvents);
    expect(restorable(await dump(T))).toEqual(restorable(afterChanges));
    expect(await balance(T)).toBe("76000");
    expect((await cell.store.verifyStorage({ deep: true })).problems).toEqual([]);
    expect((await anchorer.verify(T)).problems).toEqual([]);
  });

  it("refuses a snapshot whose history has diverged from the workspace", async () => {
    // The first snapshot predates the 300 journal that the forward restore just removed again; its history is still a
    // prefix of the workspace's, so it remains restorable. A forged divergence: change the digest of a held event.
    const check = (await as(P.admin, "GET", `/snapshots/${snapshotId}/check`)).json();
    expect(check.ok).toBe(true);
    await owner.begin(async (t) => {
      await t`SET LOCAL session_replication_role = replica`;   // test only: bypass the append-only trigger to forge a change
      await t`UPDATE es.events SET digest = 'forged' WHERE event_id = ${eventsAtSnapshot[0]!}`;
    });
    const bad = (await as(P.admin, "GET", `/snapshots/${snapshotId}/check`)).json();
    expect(bad.ok).toBe(false);
    expect(bad.problems.join(" ")).toMatch(/history has diverged/);
    const refused = await as(P.admin, "POST", `/snapshots/${snapshotId}/restore`, { confirm: check.phrase }, Date.now());
    expect(refused.statusCode).toBe(422);
    expect(await balance(T)).toBe("76000");
  });
});
