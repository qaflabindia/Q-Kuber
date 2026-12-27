/**
 * AGT-38 saved scripts against real Postgres (migrations 001-003): each run records the inputs it read, sealed,
 * even when the code version is unchanged; search ranks every key's separately sealed title before limiting,
 * and fills in titles of rows saved before titles were kept. The sandbox is a fake; no model or network calls.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import postgres from "postgres";
import type { Cell } from "@kuber/core";
import { SavedScripts, skillRuntimeTools, type RuntimePorts } from "../apps/core/src/agent/skill-runtime.ts";
import { enrol, startCell } from "./helpers.ts";

const T = "skilldb", B = "main", PERSON = "controller:asha";
const who = { tenant: T, book: B, principal: "agent", onBehalfOf: PERSON };
let cell: Cell, stop: () => Promise<void>, owner: ReturnType<typeof postgres>;
let output = '{"total":100}';

beforeAll(async () => {
  const started = await startCell({ value: "2026-11-28" }, {
    codingExecutor: { workspace: async (req: { action: string }) => (req.action === "bash" ? { exitCode: 0, output } : { exitCode: 0, output: "" }) } as unknown as Cell["codingExecutor"],
  });
  cell = started.cell; stop = started.stop;
  owner = postgres(started.db.ownerUrl, { max: 1, onnotice: () => undefined });
  await enrol(cell, T, [PERSON], [B]);
});
afterAll(async () => { await owner?.end(); await stop?.(); });

const revPath = (y: number) => `/v1/tenants/${T}/books/${B}/reports/revenue?from=${y}-04-01&to=${y + 1}-03-31`;
const data: Record<string, unknown> = {
  [revPath(2025)]: { currency: "INR", lines: [{ account: "4000", amount: "100.00" }] },
  [revPath(2026)]: { currency: "INR", lines: [{ account: "4000", amount: 250 }] },
};
const ports: RuntimePorts = { read: async ({ path }) => ({ status: 200, body: JSON.stringify(data[path] ?? {}) }), routes: () => [], skillDigest: async () => null };
const files = [{ path: "run.py", content: "print(1)" }];
const tool = (name: string) => skillRuntimeTools(cell, who, ports).find((t) => t.name === name)!;

async function turn(year: number) {
  const tools = skillRuntimeTools(cell, who, ports), t = (n: string) => tools.find((x) => x.name === n)!;
  await t("kuber_find_script").run({ key: "revenue-total" });
  const read = JSON.parse((await t("kuber_read_api").run({ path: revPath(year), key: "revenue-total", saveAs: "data/rev.json" })).text);
  const ran = JSON.parse((await t("kuber_run_script").run({ key: "revenue-total", files, command: "python3 run.py" })).text);
  const saved = JSON.parse((await t("kuber_save_script").run({ key: "revenue-total", title: "Total revenue for a year", files, command: "python3 run.py" })).text);
  return { read, ran, saved };
}

describe("saved-script runs on Postgres", () => {
  it("records each run's inputs sealed, keeps one code version, and the next find goes by the latest run", async () => {
    const first = await turn(2025);
    expect(first.saved).toMatchObject({ version: 1, saved: true, inputs: [{ route: revPath(2025), period: "2025-04-01..2026-03-31", units: "INR", cutoff: "2026-03-31" }] });
    output = '{"total":250}';
    const second = await turn(2026);
    expect(second.read.vsLastRun.differences.join("\n")).toMatch(/schema: lines\[\]\.amount string → number/);
    expect(second.saved).toMatchObject({ version: 1, saved: false, inputs: [{ route: revPath(2026), period: "2026-04-01..2027-03-31" }] });
    const third = await turn(2026);
    expect(third.ran.sameInputsAs).toMatchObject({ version: 1, result: '{"total":250}' });

    const rows = await owner<{ version: number; inputs: string; input_digest: string }[]>`
      SELECT version,inputs,input_digest FROM agent.saved_script_runs WHERE tenant_id=${T} AND script_key='revenue-total' ORDER BY at`;
    expect(rows).toHaveLength(3);
    expect(rows.every((r) => r.version === 1 && /^[0-9a-f]{64}$/.test(r.input_digest))).toBe(true);
    expect(rows[1]!.input_digest).not.toBe(rows[0]!.input_digest);
    expect(rows[2]!.input_digest).toBe(rows[1]!.input_digest);
    for (const r of rows) expect(r.inputs).not.toMatch(/revenue|2026-04-01|"INR"/); // sealed, not plain; bare INR can occur by chance in ciphertext
    expect((await owner`SELECT count(*)::int AS n FROM agent.saved_scripts WHERE tenant_id=${T} AND script_key='revenue-total'`)[0]!.n).toBe(1);

    const found = JSON.parse((await tool("kuber_find_script").run({ key: "revenue-total" })).text);
    expect(found.lastRun.inputs[0]).toMatchObject({ query: revPath(2026), period: "2026-04-01..2027-03-31" });
    expect(found.routes).toEqual(["/v1/tenants/:tenant/books/:book/reports/revenue?from=&to="]);
  });

  it("finds a title word in a script whose key sorts after 210 others, filling in missing titles once", async () => {
    const store = new SavedScripts(cell);
    const body = (title: string) => ({ title, files: [{ path: "run.py", content: "x".repeat(18_000) }], command: "python3 run.py", routes: [], shapes: {} });
    for (let i = 0; i < 210; i++) await store.save(T, B, PERSON, `aa-calc-${String(i).padStart(3, "0")}`, body(`Generic calculation ${i}`), null, { ok: true });
    await store.save(T, B, PERSON, "zz-tds-run", body("Withholding tax on vendor payments"), null, { ok: true });
    // Rows saved before titles were kept.
    await owner`UPDATE agent.saved_scripts SET title=NULL WHERE tenant_id=${T} AND script_key IN ('zz-tds-run','aa-calc-007')`;

    const hits = await store.similar(T, B, "withholding on payments", 3, 200);
    expect(hits.map((h) => h.key)).toEqual(["zz-tds-run"]);
    expect(hits.capped).toBeUndefined();
    const titles = await owner<{ script_key: string; title: string | null }[]>`SELECT script_key,title FROM agent.saved_scripts WHERE tenant_id=${T} AND book_id=${B}`;
    expect(titles.every((r) => r.title !== null)).toBe(true);
    expect(titles.find((r) => r.script_key === "zz-tds-run")!.title).not.toMatch(/Withholding/);
    expect((await store.similar(T, B, "withholding", 3, 200)).map((h) => h.key)).toEqual(["zz-tds-run"]);

    const capped = await store.similar(T, B, "withholding", 3, 50, 100);
    expect(capped).toHaveLength(0);
    expect(capped.capped).toBe(true);
  });
});
