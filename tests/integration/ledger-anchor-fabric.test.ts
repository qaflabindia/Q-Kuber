/**
 * Integration (INT-ANCHOR-01): anchoring against the real Hyperledger Fabric network of
 * scripts/ledger-setup.sh. Skipped unless KUBER_INTEGRATION=1 and KUBER_ANCHOR=fabric with the
 * KUBER_FABRIC_* settings; run it from the tools container, which is on the ledger network:
 *
 *   ./kuber run --rm -v "$PWD/tests:/app/tests" -e KUBER_INTEGRATION=1 \
 *     -e TEST_DATABASE_ADMIN_URL=postgres://kuber:$PG_PASSWORD@postgres:5432/postgres?sslmode=verify-full \
 *     --entrypoint "npx vitest run tests/integration/ledger-anchor-fabric.test.ts" tools
 *
 * Uses a fresh database and its own namespace, so it writes nothing to the deployment's books.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import postgres from "postgres";
import { uuid } from "@kuber/contracts";
import { Anchorer, anchorFromEnv, auditCertificate, verifyCertificate, type AnchorProvider } from "@kuber/anchor";
import type { Cell } from "@kuber/core";
import { enrol, startCell } from "../helpers.ts";

const enabled = process.env.KUBER_INTEGRATION === "1" && process.env.KUBER_ANCHOR === "fabric";
const T = "fab", B = "main", OWNER = "owner:fab", NS = `it-${Date.now().toString(36)}`;

describe.skipIf(!enabled)("anchoring on Hyperledger Fabric", () => {
  let cell: Cell, stop: () => Promise<void>, owner: postgres.Sql, system: postgres.Sql, ledger: AnchorProvider, anchorer: Anchorer;
  const post = (n: number) => cell.gl.execute(T, B, { kind: "PostJournal", journalId: uuid(), txnDate: "2026-10-01", narration: `journal ${n}`,
    lines: [{ accountId: "LIVING", amount: String(100 + n), dimensions: {} }, { accountId: "BANK", amount: String(-(100 + n)), dimensions: {} }] }, { principal: OWNER });

  beforeAll(async () => {
    const f = await startCell({ value: "2026-10-25" });
    ({ cell, stop } = f);
    owner = postgres(f.db.ownerUrl, { max: 2, onnotice: () => undefined });
    system = postgres(f.db.systemUrl, { max: 2, onnotice: () => undefined });
    await enrol(cell, T, [OWNER]);
    await cell.gl.openBook(T, B, T, "individual", OWNER);
    for (let i = 0; i < 3; i++) await post(i);
    ledger = (await anchorFromEnv(NS, { ...process.env, KUBER_ANCHOR_NAMESPACE: NS }))!.provider;
    anchorer = new Anchorer({ sql: system, provider: ledger, namespace: NS });
  }, 120_000);
  afterAll(async () => { await ledger?.close(); await system?.end(); await owner?.end(); await stop?.(); });

  it("records the tenant's batches on Fabric, chained, and verifies them against the ledger", async () => {
    const r = await anchorer.runOnce();
    expect(r.errors).toEqual([]);
    expect(r.anchored).toBeGreaterThan(0);
    await post(10);
    expect((await anchorer.runOnce()).errors).toEqual([]);
    const v = await anchorer.verify();
    expect(v.problems).toEqual([]);
    expect(v.anchoredBatches).toBe(await ledger.headSeq(NS, T));
    const onChain = (await ledger.fetch(NS, T, 1))!;
    expect(onChain.submitter).toBe(process.env.KUBER_FABRIC_MSP_ID);
    expect(onChain.txId).toMatch(/^[0-9a-f]{64}$/);
  }, 120_000);

  it("the chaincode refuses an anchor that does not extend the tenant's chain", async () => {
    const head = await ledger.headSeq(NS, T);
    await expect(ledger.record({ namespace: NS, tenantId: T, seq: head + 1, root: "a".repeat(64), prevRoot: "b".repeat(64), leafCount: 1 }))
      .rejects.toThrow();
    await expect(ledger.record({ namespace: NS, tenantId: T, seq: head, root: "a".repeat(64), prevRoot: "0".repeat(64), leafCount: 1 }))
      .rejects.toThrow();
  }, 60_000);

  it("an audit certificate verifies against Fabric, and a rewritten event is detected", async () => {
    const [e] = await owner<{ event_id: string; link: string }[]>`SELECT event_id, link FROM es.events WHERE stream_id = ${`${T}/book/${B}`} ORDER BY stream_version DESC LIMIT 1`;
    const cert = (await auditCertificate(cell.store, NS, T, e!.event_id))!;
    expect(await verifyCertificate(cert, ledger)).toEqual([]);
    await owner.begin(async (t) => {
      await t`ALTER TABLE es.events DISABLE TRIGGER events_append_only`;
      await t`UPDATE es.events SET link = ${"1".repeat(64)} WHERE event_id = ${e!.event_id}`;
      await t`ALTER TABLE es.events ENABLE TRIGGER events_append_only`;
    });
    expect((await anchorer.verify()).problems.join()).toMatch(/rewritten after it was anchored/);
  }, 60_000);
});
