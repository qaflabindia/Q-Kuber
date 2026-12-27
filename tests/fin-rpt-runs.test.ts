/**
 * Report runs (Q-Kuber CFO requirements §3.10):
 *   FIN-RPT-04  run manifest: context and pinned sources, output hash, replay at the pinned position, mixed-context rejection
 *   FIN-RPT-10  correction and reissue: staleness from later postings, impact (changed cells, deltas, journals), a reissue
 *               that supersedes the issued original only once it is itself reviewed and issued; the original is kept
 *   FIN-RPT-17  reporting review view: standing, checks, gaps and what needs attention; export from the frozen run
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { sha256, type Account } from "@kuber/contracts";
import { loadFixture, outputHashOf, STATEMENT_ENGINE, type LedgerFixture } from "@kuber/reporting";
import { buildServer, type Cell } from "@kuber/core";
import { CORE_AUTH_SECRET, enrol, signedInject, startCell } from "./helpers.ts";

const T = "rptrun", OWNER = "owner:ravi", CONTROLLER = "controller:asha", STAFF = "staff:dev", TREASURER = "treasurer:mira";
const FY = { from: "2026-04-01", to: "2027-03-31" };
const golden = loadFixture("company-small") as LedgerFixture & { framework: string };
const clock = { value: "2027-04-10" };
let cell: Cell, stop: () => Promise<void>, app: FastifyInstance, send: ReturnType<typeof signedInject>;

const accounts = (extra: Account[] = []): Account[] => [
  ...golden.accounts.map((a) => ({ accountId: a.accountId, name: a.name, nature: a.nature as Account["nature"], taxonomyTag: a.taxonomyTag ?? undefined,
    isControl: false, isGroupAccount: false, isContra: false, isCashLike: a.accountId === "BANK", requiredDims: [] })), ...extra];
async function post(book: string, journalId: string, txnDate: string, lines: { accountId: string; amount: string }[]) {
  await cell.gl.execute(T, book, { kind: "PostJournal", journalId: `${book}-${journalId}`, txnDate, narration: journalId, voucherType: "journal",
    lines: lines.map((l) => ({ ...l, dimensions: {} })) }, { principal: OWNER });
}
async function open(book: string, extra: Account[] = []) {
  await cell.gl.execute(T, book, { kind: "OpenBook", bookId: book, entityId: book, entityType: "company", basis: "statutory", accounts: accounts(extra), framework: "AS (ICAI)" }, { principal: OWNER });
  for (const j of golden.journals) await post(book, j.journalId, j.date, j.lines);
}
const L = (accountId: string, rupees: number) => ({ accountId, amount: String(rupees * 100) });
const runs = () => cell.reporting.runs;
const prep = (book: string, p: Record<string, unknown> = {}, by = STAFF) => runs().prepare(T, book, { purpose: "board", params: { ...FY, ...p } }, by);

beforeAll(async () => {
  ({ cell, stop } = await startCell(clock));
  await enrol(cell, T, [OWNER, CONTROLLER, STAFF, TREASURER]);
  await open("main");
  await open("gaps", [{ accountId: "ODDTAG", name: "Deposit with odd tag", nature: "asset", taxonomyTag: "BS.not_in_mapping", isControl: false, isGroupAccount: false, isContra: false, isCashLike: false, requiredDims: [] }]);
  await post("gaps", "odd-1", "2026-11-05", [L("ODDTAG", 5000), L("CAPITAL", -5000)]);
  await cell.settle();
  app = buildServer(cell, { clock: () => clock.value, auth: { secret: CORE_AUTH_SECRET } });
  send = signedInject(app);
}, 120_000);
afterAll(async () => { await app?.close(); await stop(); });

describe("FIN-RPT-04 report run manifest", () => {
  it("FIN-RPT-04 a run pins its context and sources, carries an output hash and replays exactly at its position", async () => {
    const r = await prep("main");
    expect(r.status).toBe("draft");
    expect(r.context).toMatchObject({ purpose: "board", framework: "AS (ICAI)", basis: "statutory", currency: "INR", period: FY, comparative: { from: "2025-04-01", to: "2026-03-31" } });
    const head = (await cell.reporting.freshness(T, "main"));
    expect(r.sources.ledgerSeq).toBe(head.projectedSeq);
    expect(r.sources.ledgerHash).toBe(head.projectedHash);
    expect(r.sources.mapping).toMatchObject({ id: expect.any(String), version: expect.any(Number), hash: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(r.sources.engine).toBe(STATEMENT_ENGINE);
    const full = await runs().get(T, r.runId);
    expect(outputHashOf(full.bundle)).toBe(r.outputHash);
    expect(full.bundle.statements.balanceSheet.rows.length).toBeGreaterThan(0);

    // A later posting does not change the frozen run, and the replay still reproduces it at the pinned position.
    await post("main", "late-1", "2027-03-20", [L("BANK", 7000), L("SALES", -7000)]);
    await cell.settle();
    const replay = await runs().replay(T, r.runId);
    expect(replay).toMatchObject({ matches: true, ledgerMatches: true, mappingMatches: true, engineMatches: true, reproduced: r.outputHash });
    expect((await runs().get(T, r.runId)).outputHash).toBe(r.outputHash);
    await runs().discard(T, r.runId, STAFF, "superseded by a fresh run for the tests");
  });

  it("FIN-RPT-04 runs of different contexts are never compared (mixed-context rejection)", async () => {
    const a = await prep("main"), b = await prep("main", { from: "2026-04-01", to: "2026-09-30", comparative: false });
    await expect(runs().compare(T, a.runId, b.runId)).rejects.toMatchObject({ code: "mixed_context" });
    const c = await prep("main");
    const same = await runs().compare(T, a.runId, c.runId);
    expect(same.changed).toEqual([]);
    expect(same.unchanged).toBeGreaterThan(0);
    for (const x of [a, b, c]) await runs().discard(T, x.runId, STAFF, "test cleanup");
  });
});

describe("FIN-RPT-04/17 review and issue", () => {
  it("FIN-RPT-04 review and issue need people other than the preparer; issuing replays the run first", async () => {
    const r = await prep("main");
    await expect(runs().review(T, r.runId, STAFF, "looks right")).rejects.toMatchObject({ code: "maker_checker" });
    await expect(runs().issue(T, r.runId, CONTROLLER)).rejects.toMatchObject({ code: "bad_status" });
    const reviewed = await runs().review(T, r.runId, TREASURER, "Balance sheet and cash flow tie out");
    expect(reviewed).toMatchObject({ status: "reviewed", reviewedBy: TREASURER });
    await expect(runs().issue(T, r.runId, STAFF)).rejects.toMatchObject({ code: "maker_checker" });
    const issued = await runs().issue(T, r.runId, CONTROLLER);
    expect(issued).toMatchObject({ status: "issued", issuedBy: CONTROLLER });
    await expect(runs().discard(T, r.runId, STAFF, "no")).rejects.toMatchObject({ code: "bad_status" });
  });

  it("FIN-RPT-17 gaps are shown explicitly and need a review note; the review view lists standing, checks and gaps", async () => {
    const r = await prep("gaps");
    expect(r.gaps).toBeGreaterThan(0);
    const full = await runs().get(T, r.runId);
    expect(full.checks).toEqual([]);
    expect(full.gapList.some((g) => g.kind === "exception" && /ODDTAG|not_in_mapping|unmapped/i.test(g.text))).toBe(true);
    await expect(runs().review(T, r.runId, TREASURER, "")).rejects.toMatchObject({ code: "gap_note_required" });
    await runs().review(T, r.runId, TREASURER, "Deposit tag to be mapped next quarter; immaterial");
    const view = await runs().reviewView(T, "gaps");
    const row = view.runs.find((x) => x.runId === r.runId)!;
    expect(row.standing?.state).toBe("current");
    expect(row.gapList.length).toBe(r.gaps);
    expect(view.attention.awaitingIssue).toContain(r.runId);

    // Over HTTP: a member with read in the book sees the view; staff may not issue (plan.approve.period).
    const res = await send({ method: "GET", url: `/v1/tenants/${T}/books/gaps/report-runs`, tenant: T, principal: STAFF });
    expect(res.statusCode).toBe(200);
    expect(res.json().runs.map((x: { runId: string }) => x.runId)).toContain(r.runId);
    const denied = await send({ method: "POST", url: `/v1/tenants/${T}/books/gaps/report-runs/${r.runId}/issue`, tenant: T, principal: STAFF, payload: {} });
    expect(denied.statusCode).toBe(403);
  });

  it("FIN-RPT-17 export comes from the frozen run: CSV equals the statements export of its body; JSON carries the manifest", async () => {
    const [issued] = (await runs().list(T, "main")).filter((r) => r.status === "issued");
    const csv = await runs().exportRun(T, issued!.runId, "csv");
    const body = (await runs().get(T, issued!.runId)).bundle;
    expect(csv.content).toBe(cell.reporting.fin.exportStatements(body, "csv").content);
    expect(csv.filename).toMatch(new RegExp(`^report-run-${issued!.runId.slice(0, 8)}-v1\\.csv$`));
    const json = await runs().exportRun(T, issued!.runId, "json");
    expect(json.sha256).toBe(sha256(json.content));
    expect(JSON.parse(json.content).manifest).toMatchObject({ runId: issued!.runId, outputHash: issued!.outputHash, status: "issued" });
  });
});

describe("FIN-RPT-10 correction and reissue", () => {
  it("FIN-RPT-10 a later posting makes the issued run stale; impact lists changed cells, deltas and the journal", async () => {
    const [issued] = (await runs().list(T, "main")).filter((r) => r.status === "issued");
    expect((await runs().standing(T, issued!.runId)).state).toBe("current");
    await expect(runs().prepareReissue(T, issued!.runId, "Customer credit note missed at close", STAFF)).rejects.toMatchObject({ code: "no_change" });

    await post("main", "missed-cn", "2027-03-25", [L("SALES", 3000), L("BANK", -3000)]);
    await cell.settle();
    const st = await runs().standing(T, issued!.runId);
    expect(st).toMatchObject({ state: "stale", laterJournals: 1, mappingChanged: false });
    // A posting dated after the period does not make it stale.
    await post("main", "next-year", "2027-04-05", [L("BANK", 100), L("SALES", -100)]);
    await cell.settle();
    expect((await runs().standing(T, issued!.runId)).laterJournals).toBe(1);

    const imp = await runs().impact(T, issued!.runId);
    expect(imp.journals.map((j) => j.journalId)).toEqual(["main-missed-cn"]);
    expect(imp.changed.length).toBeGreaterThan(0);
    expect(imp.changed.every((c) => c.column === "current")).toBe(true);   // the comparative year is untouched
    const cash = imp.changed.filter((c) => c.statement.match(/cash flow/i) && c.row === "cf:closing-cash");
    expect(cash.map((c) => c.delta)).toEqual(["-300000"]);
    expect(imp.unchanged).toBeGreaterThan(0);
  });

  it("FIN-RPT-10 a reissue carries the bridge and reason, goes through review and issue, and supersedes the original only then", async () => {
    const [orig] = (await runs().list(T, "main")).filter((r) => r.status === "issued");
    await expect(runs().prepareReissue(T, orig!.runId, "short", STAFF)).rejects.toMatchObject({ code: "reason_required" });
    const re = await runs().prepareReissue(T, orig!.runId, "Customer credit note of 25 March missed at close", STAFF);
    expect(re).toMatchObject({ status: "draft", version: 2, supersedes: orig!.runId, seriesId: orig!.seriesId, reason: "Customer credit note of 25 March missed at close" });
    expect(re.context).toEqual(orig!.context);
    const full = await runs().get(T, re.runId);
    expect(full.bridge!.journals.map((j) => j.journalId)).toEqual(["main-missed-cn"]);
    expect(full.bridge!.changed.length).toBeGreaterThan(0);
    await expect(runs().prepareReissue(T, orig!.runId, "Another attempt at the same correction", STAFF)).rejects.toMatchObject({ code: "reissue_open" });

    // Until the reissue is issued, the original stands.
    expect((await runs().get(T, orig!.runId)).status).toBe("issued");
    await runs().review(T, re.runId, TREASURER, "Bridge checked to the credit note");
    await runs().issue(T, re.runId, CONTROLLER);
    const before = await runs().get(T, orig!.runId);
    expect(before).toMatchObject({ status: "superseded", supersededBy: re.runId });
    expect(outputHashOf(before.bundle)).toBe(orig!.outputHash);           // kept as issued, never edited
    expect((await runs().replay(T, orig!.runId)).matches).toBe(true);     // and still reproducible
    const view = await runs().reviewView(T, "main");
    expect(view.runs.find((r) => r.runId === re.runId)!.bridge).toMatchObject({ journals: 1 });
    expect(view.attention.staleIssued).not.toContain(re.runId);
  });
});
