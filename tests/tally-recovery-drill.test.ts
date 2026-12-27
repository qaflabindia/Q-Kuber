/**
 * Recovery drill for a migrated book (FIN-MIG-03, S12 / W6): the backup restored into an isolated database brings the whole migration
 * back, and a restore that lost or changed any of it is reported cell by cell. Runs where pg_dump and pg_restore exist (the VM's test
 * image installs them); elsewhere it is skipped, as the restore drill of FIN-OPS-01 is.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import postgres from "postgres";
import { Cell, OpsAdmin, compareCells } from "@kuber/core";
import type { Migration } from "@kuber/migration";
import { APP_ROLE, POLICY_DIR, ROOT, SYSTEM_ROLE, enrol, startCell } from "./helpers.ts";

const T = "tdrill", CTRL = "controller:asha", SU = "superuser:ravi", CUTOFF = "2026-03-31", TO = "2026-04-30";
const clock = { value: "2026-05-02" };
const fx = (n: string) => readFileSync(join(ROOT, "tests", "fixtures", "migration", n), "utf8");
const hasPgTools = (() => { try { execFileSync("pg_dump", ["--version"]); execFileSync("pg_restore", ["--version"]); return true; } catch { return false; } })();
let cell: Cell, stop: () => Promise<void>, m: Migration, db: { url: string; ownerUrl: string; systemUrl: string };

const receipt = (guid: string, no: string, date: string, amount: string, bill: string) =>
  `<TALLYMESSAGE><VOUCHER VCHTYPE="Receipt"><GUID>${guid}</GUID><DATE>${date}</DATE><VOUCHERTYPENAME>Receipt</VOUCHERTYPENAME><VOUCHERNUMBER>${no}</VOUCHERNUMBER>` +
  `<ALLLEDGERENTRIES.LIST><LEDGERNAME>Sharma Traders</LEDGERNAME><AMOUNT>${amount}</AMOUNT><BILLALLOCATIONS.LIST><NAME>${bill}</NAME><BILLTYPE>Agst Ref</BILLTYPE><AMOUNT>${amount}</AMOUNT></BILLALLOCATIONS.LIST></ALLLEDGERENTRIES.LIST>` +
  `<ALLLEDGERENTRIES.LIST><LEDGERNAME>Cash</LEDGERNAME><AMOUNT>-${amount}</AMOUNT></ALLLEDGERENTRIES.LIST></VOUCHER></TALLYMESSAGE>`;
const DELTA = `<?xml version="1.0"?><ENVELOPE><BODY><IMPORTDATA><REQUESTDATA>${receipt("d-r9", "R-9", "20260415", "30000.00", "INV-101")}</REQUESTDATA></IMPORTDATA></BODY></ENVELOPE>`;

beforeAll(async () => {
  ({ cell, stop, db } = await startCell(clock));
  m = cell.migration;
  await enrol(cell, T, [CTRL, SU]);
  await cell.gl.openBook(T, "main", "kaveri", "company", SU, { legalEntityId: "kaveri" });
  await m.createProject(T, CTRL, { bookId: "main", sourceSystem: "tally", cutoff: CUTOFF, projectId: "p" });
  await m.importFile(T, CTRL, "p", { name: "masters.xml", content: fx("tally-masters.xml") });
  await m.importFile(T, CTRL, "p", { name: "daybook.xml", content: fx("tally-daybook.xml") });
  await m.importFile(T, CTRL, "p", { name: "tb-cutoff.xml", content: fx("tally-tb-2026-03-31.xml"), asOf: CUTOFF });
  await m.approveMapping(T, CTRL, "p", { acceptSuggested: true });
  await m.approveMapping(T, CTRL, "p", { rows: [{ sourceKey: "Capital Account", accountId: "CAPITAL" }] });
  await m.load(T, CTRL, "p");
  await m.importFile(T, CTRL, "p", { name: "delta.xml", content: DELTA, purpose: "delta" });
  await m.delta(T, CTRL, "p", { asOf: TO });
  await m.importFile(T, CTRL, "p", { name: "tb-apr.xml", content: fx("tally-tb-2026-04-30.xml"), asOf: TO, purpose: "comparison" });
  await m.compare(T, CTRL, "p", { from: "2026-04-01", to: TO });
  await cell.settle();
}, 120_000);
afterAll(async () => { await stop?.(); });

describe("FIN-MIG-03 recovery drill of a migrated book", () => {
  it.skipIf(!hasPgTools)("the restored database holds the whole migration; a restore that lost or changed part of it is reported cell by cell", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kuber-mdrill-"));
    const name = `kuber_drill_${Math.random().toString(16).slice(2, 10)}`;
    const adminUrl = new URL(db.ownerUrl); adminUrl.pathname = "/postgres";
    const admin = postgres(adminUrl.toString(), { max: 1, onnotice: () => undefined });
    const restoredOwner = new URL(db.ownerUrl); restoredOwner.pathname = `/${name}`;
    let restored: Cell | undefined, rsql: postgres.Sql | undefined;
    try {
      execFileSync("pg_dump", ["--format=custom", `--file=${join(dir, "src.dump")}`, `--dbname=${db.ownerUrl}`]);
      await admin.unsafe(`CREATE DATABASE ${name}`);
      execFileSync("pg_restore", ["--no-owner", "--exit-on-error", `--dbname=${restoredOwner}`, join(dir, "src.dump")]);
      const app = new URL(restoredOwner); app.username = APP_ROLE; app.password = process.env.TEST_APP_DB_PASSWORD ?? APP_ROLE;
      const sys = new URL(restoredOwner); sys.username = SYSTEM_ROLE; sys.password = process.env.TEST_SYSTEM_DB_PASSWORD ?? SYSTEM_ROLE;
      restored = await Cell.start({ databaseUrl: app.toString(), migrationUrl: restoredOwner.toString(), appRole: APP_ROLE, systemDatabaseUrl: sys.toString(),
        policyDir: POLICY_DIR, kms: cell.keyring.kms, clock: () => clock.value, bus: "memory" });
      rsql = postgres(restoredOwner.toString(), { max: 2, onnotice: () => undefined });
      const drill = new OpsAdmin(rsql, restored);
      for (const p of ["reporting", "agent", "evidence"]) {
        expect((await drill.rebuild(p)).every((x) => x.check.ok)).toBe(true);
        expect((await drill.check(p)).every((x) => x.ok)).toBe(true);
      }
      expect((await drill.verify({ full: true })).problems).toEqual([]);

      // Everything the migration kept is in the restore, cell by cell.
      const same = await compareCells(db.ownerUrl, restoredOwner.toString());
      expect(same.ok).toBe(true);
      const c = same.tenants.find((t) => t.tenant === T)!.checks;
      for (const k of ["migrationProjects", "migrationLoads", "migrationRecords", "migrationOpenItems", "migrationSettlements", "migrationExternalDocuments", "migrationComparisons"]) {
        expect(c[k]!.source, k).toBeGreaterThan(0);
        expect(c[k]!.ok, k).toBe(true);
      }

      // The restored cell answers the way the source did: open items with what remains, the reconciliation, the stock register, the recovery view.
      const rm = restored.migration, id = (await m.loads(T, "p"))[0]!.loadId;
      expect(await rm.openItems(T, "p", id)).toEqual(await m.openItems(T, "p", id));
      expect((await rm.openItems(T, "p", id)).find((i) => i.docNo === "INV-101")).toMatchObject({ amount: "7080000", remaining: "4080000" });
      expect((await rm.reconciliation(T, "p", id)).reconciled).toBe(true);
      expect(await rm.recovery(T, "p")).toEqual(await m.recovery(T, "p"));
      expect((await restored.stock.view(T, "main", SU, TO)).ties).toBe(true);
      // Importing the same files again in the restored cell does nothing twice.
      const again = await rm.delta(T, CTRL, "p", { asOf: TO });
      expect(again).toMatchObject({ created: 0, billsSettled: 0, stockMoves: 0 });

      // A restore that lost a settlement, brought back a voided item, and changed a load is reported.
      const [s] = await rsql.begin(async (t) => { await t`SELECT set_config('kuber.tenant', ${T}, true)`;
        return t<{ settlement_id: string }[]>`SELECT settlement_id FROM migration.open_item_settlements WHERE tenant_id = ${T} LIMIT 1`; }) as { settlement_id: string }[];
      await rsql.begin(async (t) => {
        await t`SELECT set_config('kuber.tenant', ${T}, true)`;
        await t`DELETE FROM migration.open_item_settlements WHERE tenant_id = ${T} AND settlement_id = ${s!.settlement_id}`;
        await t`UPDATE migration.open_items SET status = 'voided' WHERE tenant_id = ${T} AND doc_no = 'PB-55'`;
        await t`UPDATE migration.loads SET content_hash = 'tampered' WHERE tenant_id = ${T}`;
      });
      const diff = await compareCells(db.ownerUrl, restoredOwner.toString());
      expect(diff.ok).toBe(false);
      const d = diff.tenants.find((t) => t.tenant === T)!.checks;
      expect(d.migrationSettlements).toMatchObject({ ok: false, missing: [s!.settlement_id] });
      expect(d.migrationOpenItems!.changed).toEqual([expect.stringMatching(/\|open\|-5900000 -> .*\|voided\|-5900000$/)]);
      expect(d.migrationLoads!.changed[0]).toMatch(/tampered$/);
    } finally {
      await rsql?.end();
      await restored?.close();
      await admin.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await admin.end();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
