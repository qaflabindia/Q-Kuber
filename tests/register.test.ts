/**
 * Requirements traceability register: the checks in scripts/check-register.ts, on in-memory fixtures.
 * Kuber's own register is not published, so it is not checked here. No database needed.
 */
import { describe, expect, it } from "vitest";
import {
  checkRegister, COLUMNS, findTitles, parseRegister, parseTestIds, STATUSES, type EvidenceFile, type Fs,
} from "../scripts/check-register.ts";

// ------------------------------------------------------------------------------------------ fixtures

const TEST_SRC = `
describe("ledger", () => {
  it("posts once", async () => {});
  it.skipIf(!existsSync(join("a", "b")))("posts over nats", async () => {});
  it.skip("posts later", () => {});
  it(\`\${name}: rebuilds\`, () => {});
  it('quotes "inside" titles', () => {});
});
`;

const evidence = (status: Record<string, string>): EvidenceFile => ({
  commit: "abc1234def5678abc1234def5678abc1234def56", dirty: false, ranAt: "2026-09-25T00:00:00Z", command: "vitest",
  summary: { passed: 0, failed: 0, skipped: 0 },
  results: Object.entries(status).map(([title, s]) => ({ file: "tests/x.test.ts", ancestors: ["ledger"], title, status: s })),
});

const memFs = (files: Record<string, string>): Fs => ({ exists: (p) => p in files, read: (p) => {
  if (!(p in files)) throw new Error(`ENOENT ${p}`); return files[p]!;
} });

const fsWith = (ev: EvidenceFile = evidence({ "posts once": "passed", "posts over nats": "passed", 'quotes "inside" titles': "passed" })) =>
  memFs({ "tests/x.test.ts": TEST_SRC, "requirements/evidence/run.json": JSON.stringify(ev) });

const EV = "`requirements/evidence/run.json` at `abc1234`";
const row = (cells: Partial<Record<(typeof COLUMNS)[number], string>> = {}) => {
  const c = { "Requirement ID": "FIN-X-01", "Source section": "§1", "Business owner": "Unassigned — Controller", "Delivery owner": "Engineering",
    Gate: "G0", Status: "verified", "Code/config ref": "`modules/x.ts`", "UAT/test ID": "`tests/x.test.ts::posts once`",
    "Evidence artifact and tested commit": EV, "Finance sign-off": "Pending", "Deferral/expiry": "—", ...cells };
  return `| ${COLUMNS.map((k) => c[k]).join(" | ")} |`;
};
const table = (...rows: string[]) => `# R\n\n| ${COLUMNS.join(" | ")} |\n| ${COLUMNS.map(() => "---").join(" | ")} |\n${rows.join("\n")}\n`;
const check = (md: string, fs: Fs = fsWith()) => { const p = parseRegister(md); return [...p.errors, ...checkRegister(p.rows, fs)]; };

describe("register check on in-memory fixtures", () => {
  it("accepts a verified row with a resolving test and matching passed evidence", () => {
    expect(check(table(row(), row({ "Requirement ID": "FIN-X-02", "UAT/test ID": "`tests/x.test.ts::ledger`<br>`tests/x.test.ts::posts over nats`" }))))
      .toEqual([]);
    expect(check(table(row({ Status: "implemented", "UAT/test ID": "—", "Evidence artifact and tested commit": "—" })))).toEqual([]);
    expect(check(table(row({ Status: "proposed", "UAT/test ID": "—", "Evidence artifact and tested commit": "—" })))).toEqual([]);
  });

  it("rejects a verified row without a test ID", () => {
    expect(check(table(row({ "UAT/test ID": "—" })))).toEqual([expect.stringMatching(/"verified" needs a UAT\/test ID/)]);
  });

  it("rejects an operationally proven row without a test ID", () => {
    const e = check(table(row({ Status: "operationally proven", "Business owner": "A. Person (Controller)", "UAT/test ID": "" })));
    expect(e).toContainEqual(expect.stringMatching(/"operationally proven" needs a UAT\/test ID/));
  });

  it("an operationally proven row must cite a pilot or drill record that passed on a clean tree", () => {
    const pilot = (r: Record<string, unknown>) => JSON.stringify({ kind: "kuber-pilot", dirty: false, failed: 0, fatal: null, ...r });
    const files = (extra: Record<string, string>) => memFs({ "tests/x.test.ts": TEST_SRC, "requirements/evidence/run.json": JSON.stringify(evidence({ "posts once": "passed" })), ...extra });
    const proven = (ev: string) => row({ Status: "operationally proven", "Business owner": "Agent — pilot operator", "Evidence artifact and tested commit": ev });
    const P = "`requirements/evidence/pilot-abc.json`", D = "`requirements/evidence/restore-drill-x.json`";
    expect(check(table(proven(`${P}; ${D}`)), files({ "requirements/evidence/pilot-abc.json": pilot({}), "requirements/evidence/restore-drill-x.json": JSON.stringify({ comparison: { ok: true } }) }))).toEqual([]);
    expect(check(table(proven(EV)), files({}))).toContainEqual(expect.stringMatching(/must cite a pilot or restore-drill record/));        // a test run is not operation
    expect(check(table(proven(P)), files({}))).toContainEqual(expect.stringMatching(/operation record .*pilot-abc.json does not exist/));
    for (const bad of [{ failed: 1 }, { dirty: true }, { fatal: "stopped" }])
      expect(check(table(proven(P)), files({ "requirements/evidence/pilot-abc.json": pilot(bad) }))).toContainEqual(expect.stringMatching(/did not pass on a clean tree/));
    expect(check(table(proven(D)), files({ "requirements/evidence/restore-drill-x.json": JSON.stringify({ comparison: { ok: false } }) })))
      .toContainEqual(expect.stringMatching(/did not pass its comparison/));
    expect(check(table(row({ Status: "operationally proven", "Business owner": "Unassigned — Controller", "Evidence artifact and tested commit": P })),
      files({ "requirements/evidence/pilot-abc.json": pilot({}) }))).toContainEqual(expect.stringMatching(/while the business owner is unassigned/));
  });

  it("rejects a test ID whose title is not in the named file", () => {
    expect(check(table(row({ "UAT/test ID": "`tests/x.test.ts::posts twice`" }))))
      .toContainEqual(expect.stringMatching(/no it\(\)\/describe\(\) titled "posts twice" in tests\/x.test.ts/));
  });

  it("rejects a test ID naming a file that does not exist", () => {
    expect(check(table(row({ "UAT/test ID": "`tests/y.test.ts::posts once`" }))))
      .toContainEqual(expect.stringMatching(/test file tests\/y.test.ts does not exist/));
  });

  it("rejects a test that is unconditionally skipped, and a malformed ID", () => {
    expect(check(table(row({ "UAT/test ID": "`tests/x.test.ts::posts later`" })))).toContainEqual(expect.stringMatching(/marked \.skip/));
    expect(check(table(row({ "UAT/test ID": "`tests/x.test.ts posts once`" })))).toContainEqual(expect.stringMatching(/malformed test ID/));
  });

  it("rejects a verified row without an evidence artifact or tested commit", () => {
    for (const ev of ["—", "`abc1234`", "`requirements/evidence/run.json`"])
      expect(check(table(row({ "Evidence artifact and tested commit": ev }))))
        .toContainEqual(expect.stringMatching(/"verified" needs an evidence artifact and the tested commit/));
    expect(check(table(row({ "Evidence artifact and tested commit": "`requirements/evidence/none.json` at `abc1234`" }))))
      .toContainEqual(expect.stringMatching(/evidence artifact requirements\/evidence\/none.json does not exist/));
  });

  it("rejects evidence for another commit, or where a cited test did not pass", () => {
    expect(check(table(row({ "Evidence artifact and tested commit": "`requirements/evidence/run.json` at `fff9999`" }))))
      .toContainEqual(expect.stringMatching(/is for commit abc1234.*cites fff9999/));
    expect(check(table(row({ "UAT/test ID": "`tests/x.test.ts::posts over nats`" })), fsWith(evidence({ "posts once": "passed", "posts over nats": "skipped" }))))
      .toContainEqual(expect.stringMatching(/records tests\/x.test.ts::posts over nats as skipped, not passed/));
    expect(check(table(row({ "UAT/test ID": "`tests/x.test.ts::ledger`" })), fsWith(evidence({ "posts once": "passed", "posts over nats": "failed" }))))
      .toContainEqual(expect.stringMatching(/::ledger as .*failed.*not passed/));
  });

  it("rejects finance-approved, operationally proven or signed off while the business owner is unassigned", () => {
    expect(check(table(row({ Status: "finance-approved" })))).toContainEqual(expect.stringMatching(/"finance-approved" while the business owner is unassigned/));
    expect(check(table(row({ Status: "operationally proven" })))).toContainEqual(expect.stringMatching(/"operationally proven" while the business owner is unassigned/));
    expect(check(table(row({ "Finance sign-off": "Signed 2026-09-25" })))).toContainEqual(expect.stringMatching(/finance sign-off "Signed 2026-09-25" while the business owner is unassigned/));
    expect(check(table(row({ "Business owner": "", "Finance sign-off": "Approved" })))).toContainEqual(expect.stringMatching(/business owner is unassigned \(empty\)/));
    // a named person may carry the decision
    expect(check(table(row({ "Business owner": "A. Person (Financial Controller)", Status: "finance-approved", "Finance sign-off": "A. Person 2026-09-25" })))).toEqual([]);
  });

  it("rejects a duplicated requirement ID", () => {
    expect(check(table(row(), row()))).toEqual([expect.stringMatching(/duplicate Requirement ID \(first on line 5\)/)]);
  });

  it("rejects a status that is not allowed", () => {
    for (const s of ["done", "Verified", "designed", ""])
      expect(check(table(row({ Status: s })))).toContainEqual(expect.stringMatching(/is not one of/));
    expect(STATUSES).toEqual(["proposed", "finance-approved", "implemented", "verified", "operationally proven", "blocked", "failed"]);
  });

  it("rejects a missing column or a row with the wrong number of cells", () => {
    expect(check(table(row()).replace("| Gate |", "| Stage |"))).toContainEqual(expect.stringMatching(/missing column\(s\): Gate/));
    expect(check(table(row() + " extra |"))).toContainEqual(expect.stringMatching(/12 cells, the header has 11/));
  });
});

describe("title resolution", () => {
  it("finds literal titles through .skipIf(...) and marks .skip; template titles are dynamic", () => {
    const t = findTitles(TEST_SRC);
    expect(t.map((x) => [x.kind, x.title, x.skipped, x.dynamic])).toEqual([
      ["describe", "ledger", false, false], ["it", "posts once", false, false], ["it", "posts over nats", false, false],
      ["it", "posts later", true, false], ["it", "${name}: rebuilds", false, true], ["it", 'quotes "inside" titles', false, false],
    ]);
  });

  it("reads several IDs from one cell, titles containing ';' included", () => {
    expect(parseTestIds("`tests/a.test.ts::one; two`<br>`tests/b.test.ts::three`").refs)
      .toEqual([{ file: "tests/a.test.ts", title: "one; two" }, { file: "tests/b.test.ts", title: "three" }]);
  });
});
