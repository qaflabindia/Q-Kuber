import { describe, expect, it } from "vitest";
import { Key, SavedScripts, UNREADABLE, runtimeMethod, shapeOf, skillRuntimeTools, type RuntimePorts } from "../apps/core/src/agent/skill-runtime.ts";
import type { Cell } from "../apps/core/src/cell.ts";

const who = { tenant: "t1", book: "company", principal: "agent", onBehalfOf: "superuser:maya" };
type Call = Record<string, unknown>;
function fake(results: Array<{ exitCode: number | null; output: string; operation?: string; state?: string }> = [], saved: { script_key: string; version: number; title: string }[] = []) {
  const calls: Call[] = [], authorized: string[] = [];
  const tx = async (strings: TemplateStringsArray) => strings.join("?").includes("DISTINCT ON") ? saved.map((x) => ({ script_key: x.script_key, version: x.version, body: JSON.stringify({ title: x.title }) })) : [];
  const cell = {
    store: { tenantTx: async (_t: string, fn: (t: typeof tx) => unknown) => fn(tx), keys: async () => ({ openJson: (b: string) => JSON.parse(b), sealJson: (x: unknown) => JSON.stringify(x) }) },
    identity: { authorize: async (_t: string, p: string) => { authorized.push(p); return {}; } },
    codingExecutor: { workspace: async (req: Call) => { calls.push(req); return results.shift() ?? { exitCode: 0, output: "" }; } },
  } as unknown as Cell;
  return { cell, calls, authorized };
}
const reads: { path: string; principal: string }[] = [];
const ports = (over: Partial<RuntimePorts> = {}): RuntimePorts => ({
  read: async ({ path, principal }) => { reads.push({ path, principal }); return { status: 200, body: JSON.stringify({ rate: "92.9189", rateDate: "2026-11-24", rateSource: "ECB" }) }; },
  routes: () => ["/v1/tenants/:tenant/fx/rates/lookup", "/v1/tenants/:tenant/books/:book/cash", "/v1/tenants/:tenant/keys", "/v1/tenants/:tenant/devices/:id", "/v1/health"],
  skillDigest: async () => null, ...over,
});
const tool = (tools: ReturnType<typeof skillRuntimeTools>, name: string) => tools.find((t) => t.name === name)!;

describe("skill runtime: code written at runtime from plain text", () => {
  it("offers the five runtime tools, none of which changes the books", () => {
    const tools = skillRuntimeTools(fake().cell, who, ports());
    expect(tools.map((t) => t.name).sort()).toEqual(["kuber_api_routes", "kuber_find_script", "kuber_read_api", "kuber_run_script", "kuber_save_script"]);
    expect(tools.every((t) => t.readOnly)).toBe(true);
  });

  it("reads the method from the Markdown file at runtime", () => {
    const m = runtimeMethod();
    expect(m).toContain("kuber_find_script");
    expect(m).toContain("kuber_save_script");
    expect(m).toMatch(/Never change the books/);
  });

  it("lists this workspace's read routes, never credential or device routes", async () => {
    const r = await tool(skillRuntimeTools(fake().cell, who, ports()), "kuber_api_routes").run({ query: "" });
    const out = JSON.parse(r.text) as { routes: string[] };
    expect(out.routes).toContain("/v1/tenants/:tenant/fx/rates/lookup");
    expect(out.routes.some((x) => /keys|devices|health/.test(x))).toBe(false);
    const fx = JSON.parse((await tool(skillRuntimeTools(fake().cell, who, ports()), "kuber_api_routes").run({ query: "rates" })).text) as { routes: string[] };
    expect(fx.routes).toEqual(["/v1/tenants/:tenant/fx/rates/lookup"]);
  });

  it("reads as the person, in this workspace and book only", async () => {
    const f = fake();
    const read = tool(skillRuntimeTools(f.cell, who, ports()), "kuber_read_api");
    const ok = await read.run({ path: "/v1/tenants/{tenant}/fx/rates/lookup?from=USD&to=INR&type=spot&date=2026-11-25" });
    expect(ok.isError).toBeFalsy();
    expect(reads.at(-1)).toEqual({ path: "/v1/tenants/t1/fx/rates/lookup?from=USD&to=INR&type=spot&date=2026-11-25", principal: "superuser:maya" });
    expect(JSON.parse(ok.text).shape).toBe("{rate:string,rateDate:string,rateSource:string}");
    await expect(read.run({ path: "/v1/tenants/other/fx/rates" })).rejects.toThrow(/this workspace/);
    await expect(read.run({ path: "/v1/tenants/t1/keys" })).rejects.toThrow(/never readable/);
    await expect(read.run({ path: "/v1/tenants/t1/books/group/cash" })).rejects.toThrow(/book company/);
    await expect(read.run({ path: "/v1/tenants/t1/../t2/cash" })).rejects.toThrow();
    expect(f.authorized.every((p) => p === "superuser:maya")).toBe(true);
  });

  it("saves a read as a file in the script's own workspace", async () => {
    const f = fake();
    const r = await tool(skillRuntimeTools(f.cell, who, ports()), "kuber_read_api").run({ path: "/v1/tenants/t1/fx/rates/lookup?from=USD&to=INR", key: "convert-currency", saveAs: "data/rate.json" });
    expect(JSON.parse(r.text).savedAs).toBe("data/rate.json");
    expect(f.calls[0]).toMatchObject({ action: "write", path: "data/rate.json", project: "convert-currency" });
    expect(String(f.calls[0]!.workspace)).toMatch(/^[0-9a-f]{64}$/);
  });

  it("returns a refused read to the model so it can fix the parameters", async () => {
    const r = await tool(skillRuntimeTools(fake().cell, who, ports({ read: async () => ({ status: 400, body: JSON.stringify({ error: "validation", message: "date is required" }) }) })), "kuber_read_api")
      .run({ path: "/v1/tenants/t1/fx/rates/lookup?from=USD" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("date is required");
  });

  it("writes the files, runs the command and waits for it to finish", async () => {
    const f = fake([{ exitCode: 0, output: "" }, { exitCode: null, output: "", operation: "00000000-0000-4000-8000-000000000001", state: "running" }, { exitCode: 0, output: '{"usd":"309976.30"}' }]);
    const r = await tool(skillRuntimeTools(f.cell, who, ports()), "kuber_run_script").run({ key: "convert-currency", files: [{ path: "run.py", content: "print(1)" }], command: "python3 run.py" });
    expect(r.isError).toBe(false);
    expect(JSON.parse(r.text).output).toContain("309976.30");
    expect(f.calls.map((c) => c.action)).toEqual(["write", "bash", "status"]);
  });

  it("refuses unsafe file paths and keys", async () => {
    const run = tool(skillRuntimeTools(fake().cell, who, ports()), "kuber_run_script");
    await expect(run.run({ key: "x", files: [], command: "ls" })).rejects.toThrow();
    await expect(run.run({ key: "convert-currency", files: [{ path: "../etc/passwd", content: "" }], command: "ls" })).rejects.toThrow();
    await expect(run.run({ key: "convert-currency", files: [{ path: "/abs", content: "" }], command: "ls" })).rejects.toThrow();
    expect(Key.safeParse("Convert Currency").success).toBe(false);
  });

  it("knows which routes are never readable", () => {
    for (const p of ["/v1/tenants/t/keys", "/v1/tenants/t/passkeys/x", "/v1/tenants/t/sessions", "/v1/tenants/t/devices/1", "/v1/tenants/t/recovery?x=1", "/v1/tenants/t/mcp-grants"]) expect(UNREADABLE.test(p)).toBe(true);
    for (const p of ["/v1/tenants/t/fx/rates/lookup", "/v1/tenants/t/books/b/trial-balance", "/v1/tenants/t/parties"]) expect(UNREADABLE.test(p)).toBe(false);
  });

  it("describes data by its shape, not its values", () => {
    expect(shapeOf({ b: [{ x: 1 }], a: "s", c: null })).toBe("{a:string,b:[{x:number}],c:null}");
    expect(shapeOf({ a: { b: { c: { d: 1 } } } })).toBe("{a:{b:{c:{…}}}}");
  });
});

import { scriptChecks } from "../apps/core/src/agent/checker.ts";
describe("skill runtime done-check", () => {
  it("fails a task whose successful script was not saved, and passes once it is", () => {
    const ran = { tool: "kuber_run_script", ok: true, args: { key: "convert-currency" } };
    expect(scriptChecks([ran])).toHaveLength(1);
    expect(scriptChecks([ran])[0]).toContain("convert-currency");
    expect(scriptChecks([ran, { tool: "kuber_save_script", ok: true, args: { key: "convert-currency" } }])).toEqual([]);
    expect(scriptChecks([ran, { tool: "kuber_save_script", ok: false, args: { key: "convert-currency" } }])).toHaveLength(1);
    expect(scriptChecks([{ ...ran, ok: false }])).toEqual([]);
    expect(scriptChecks([{ tool: "kuber_cash_position", ok: true, args: {} }])).toEqual([]);
    // A saved script that was found must be re-run, not replaced by a figure worked out by hand.
    expect(scriptChecks([], ["cash-usd-convert"])[0]).toContain("not re-run");
    expect(scriptChecks([{ tool: "kuber_run_script", ok: true, args: { key: "cash-usd-convert" } }, { tool: "kuber_save_script", ok: true, args: { key: "cash-usd-convert" } }], ["cash-usd-convert"])).toEqual([]);
  });
});

describe("skill runtime reuse across wordings", () => {
  it("before writing a new script, points to a similar saved one once", async () => {
    const f = fake([], [{ script_key: "cash-usd-fx-lookup2", version: 1, title: "Convert INR cash to USD with the ECB rate" }]);
    const run = tool(skillRuntimeTools(f.cell, who, ports()), "kuber_run_script");
    const first = await run.run({ key: "cash-usd-convert", files: [], command: "python3 run.py" });
    expect(first.isError).toBe(true);
    expect(JSON.parse(first.text).similar[0].key).toBe("cash-usd-fx-lookup2");
    expect(f.calls).toHaveLength(0);
    const second = await run.run({ key: "cash-usd-convert", files: [], command: "python3 run.py" });
    expect(second.isError).toBe(false);
    expect(f.calls.map((c) => c.action)).toEqual(["bash"]);
  });

  it("finds a script saved under another key for the same work", async () => {
    const f = fake([], [{ script_key: "cash-usd-fx-lookup2", version: 1, title: "Convert INR cash to USD with the ECB rate" }, { script_key: "aged-debtors", version: 2, title: "Aged receivables by region" }]);
    const r = await tool(skillRuntimeTools(f.cell, who, ports()), "kuber_find_script").run({ key: "usd-cash-balance", task: "show cash balance in USD" });
    const out = JSON.parse(r.text);
    expect(out.saved).toBeNull();
    expect(out.similar.map((x: { key: string }) => x.key)).toEqual(["cash-usd-fx-lookup2"]);
  });
});

import { differences, fieldTypes, inferMeaning, routeTemplate } from "../apps/core/src/agent/skill-runtime.ts";
/** An in-memory agent.saved_scripts / saved_script_runs, enough for save, find, runs and sameInputs. */
function memoryCell(sandboxOut: () => { exitCode: number | null; output: string } = () => ({ exitCode: 0, output: "" })) {
  const scripts: { key: string; version: number; digest: string; skill: string | null; body: string; title: string; at: Date }[] = [];
  const runs: { run_id: string; key: string; version: number; ok: boolean; ms: number | null; summary: string | null; inputs: string | null; input_digest: string | null; at: Date }[] = [];
  let tick = 0;
  const tx = async (strings: TemplateStringsArray, ...v: unknown[]) => {
    const q = strings.join("?");
    if (q.includes("pg_advisory_xact_lock") || q.includes("DISTINCT ON")) return [];
    if (q.startsWith("INSERT INTO agent.saved_scripts")) { scripts.push({ key: v[2] as string, version: v[3] as number, digest: v[4] as string, skill: v[5] as string | null, body: v[6] as string, title: v[8] as string, at: new Date(++tick * 1000) }); return []; }
    if (q.trim().startsWith("INSERT INTO agent.saved_script_runs")) {
      runs.push({ run_id: v[1] as string, key: v[3] as string, version: v[4] as number, ok: v[6] as boolean, ms: v[7] as number | null, summary: v[8] as string | null, inputs: v[9] as string | null, input_digest: v[10] as string | null, at: new Date(++tick * 1000) });
      return [];
    }
    const key = v[2] as string;
    const mine = (xs: typeof runs) => xs.filter((r) => r.key === key).sort((a, b) => b.at.getTime() - a.at.getTime());
    if (q.includes("FROM agent.saved_script_runs") && q.includes("input_digest=")) return mine(runs).filter((r) => r.ok && r.inputs && r.input_digest === v[3]).slice(0, 1);
    if (q.includes("FROM agent.saved_script_runs")) return mine(runs).slice(0, v[3] as number);
    if (q.includes("FROM agent.saved_scripts")) {
      const s = scripts.filter((x) => x.key === key).sort((a, b) => b.version - a.version)[0];
      return s ? [{ version: s.version, digest: s.digest, skill_digest: s.skill, body: s.body, created_at: s.at }] : [];
    }
    throw new Error(`unexpected SQL: ${q}`);
  };
  const cell = {
    store: { tenantTx: async (_t: string, fn: (t: typeof tx) => unknown) => fn(tx), keys: async () => ({ openJson: (b: string) => JSON.parse(b), sealJson: (x: unknown) => JSON.stringify(x) }) },
    identity: { authorize: async () => ({}) },
    codingExecutor: { workspace: async (req: Call) => (req.action === "bash" ? sandboxOut() : { exitCode: 0, output: "" }) },
  } as unknown as Cell;
  return { cell, scripts, runs };
}
const revenue = (year: number, amount: string | number) => ({ currency: "INR", lines: [{ account: "4000", amount }], year });
const revPath = (y: number) => `/v1/tenants/t1/books/company/reports/revenue?from=${y}-04-01&to=${y + 1}-03-31`;
const revPorts = (data: Record<string, unknown>): RuntimePorts => ({ read: async ({ path }) => ({ status: 200, body: JSON.stringify(data[path] ?? {}) }), routes: () => [], skillDigest: async () => null });
const files = [{ path: "run.py", content: "import json;d=json.load(open('data/rev.json'));print(json.dumps({'total':sum(float(l['amount']) for l in d['lines'])}))" }];

describe("saved scripts record the inputs of every run", () => {
  it("infers period, units and cutoff from the query or the data, and keeps the route as a template", () => {
    expect(inferMeaning(revPath(2025), {})).toEqual({ period: "2025-04-01..2026-03-31", units: null, cutoff: "2026-03-31", basis: { period: "query", cutoff: "query" } });
    expect(inferMeaning("/v1/tenants/t1/fx/rates/lookup?from=USD&to=INR&date=2026-11-25", { rateDate: "2026-11-24" }))
      .toEqual({ period: "as at 2026-11-25", units: "USD/INR", cutoff: "2026-11-25", basis: { period: "query", units: "query", cutoff: "query" } });
    expect(inferMeaning("/v1/tenants/t1/books/company/cash", { currency: "INR", asOf: "2026-11-28T10:00:00Z" }))
      .toMatchObject({ units: "INR", cutoff: "2026-11-28T10:00:00Z", basis: { units: "data", cutoff: "data" } });
    expect(routeTemplate(revPath(2025), "t1", "company")).toBe("/v1/tenants/:tenant/books/:book/reports/revenue?from=&to=");
    expect(fieldTypes(revenue(2025, "1.00"))).toEqual({ currency: "string", "lines[].account": "string", "lines[].amount": "string", year: "number" });
  });

  it("a 2026 run of unchanged code is recorded against 2026, and the next find and read go by it, not by version 1", async () => {
    const m = memoryCell();
    const ports = revPorts({ [revPath(2025)]: revenue(2025, "100.00"), [revPath(2026)]: revenue(2026, 250) });
    // Run 1: 2025 data, amounts as strings.
    let tools = skillRuntimeTools(m.cell, who, ports);
    await tool(tools, "kuber_find_script").run({ key: "revenue-total" });
    await tool(tools, "kuber_read_api").run({ path: revPath(2025), key: "revenue-total", saveAs: "data/rev.json" });
    await tool(tools, "kuber_run_script").run({ key: "revenue-total", files, command: "python3 run.py" });
    const s1 = JSON.parse((await tool(tools, "kuber_save_script").run({ key: "revenue-total", title: "Total revenue for a year", files, command: "python3 run.py",
      routes: [revPath(2025)], shapes: {} })).text);
    expect(s1).toMatchObject({ version: 1, saved: true, inputs: [{ file: "data/rev.json", route: revPath(2025), period: "2025-04-01..2026-03-31", units: "INR", cutoff: "2026-03-31" }] });
    expect(JSON.parse(m.scripts[0]!.body).routes).toEqual(["/v1/tenants/:tenant/books/:book/reports/revenue?from=&to="]);
    expect(JSON.parse(m.scripts[0]!.title)).toBe("Total revenue for a year");

    // Run 2, a new task: same code, 2026 data, amount now a number.
    tools = skillRuntimeTools(m.cell, who, ports);
    const found = JSON.parse((await tool(tools, "kuber_find_script").run({ key: "revenue-total" })).text);
    expect(found.routes).toEqual(["/v1/tenants/:tenant/books/:book/reports/revenue?from=&to="]);
    expect(found.lastRun.inputs[0]).toMatchObject({ query: revPath(2025), period: "2025-04-01..2026-03-31" });
    expect(found.check).toMatch(/templates/);
    const read = JSON.parse((await tool(tools, "kuber_read_api").run({ path: revPath(2026), key: "revenue-total", saveAs: "data/rev.json" })).text);
    expect(read.vsLastRun.sameData).toBe(false);
    expect(read.vsLastRun.differences.join("\n")).toMatch(/query: last run read .*from=2025.* this read is .*from=2026/);
    expect(read.vsLastRun.differences.join("\n")).toMatch(/period: 2025-04-01\.\.2026-03-31 → 2026-04-01\.\.2027-03-31/);
    expect(read.vsLastRun.differences.join("\n")).toMatch(/schema: lines\[\]\.amount string → number/);
    await tool(tools, "kuber_run_script").run({ key: "revenue-total", files, command: "python3 run.py" });
    const s2 = JSON.parse((await tool(tools, "kuber_save_script").run({ key: "revenue-total", title: "Total revenue for a year", files, command: "python3 run.py",
      routes: [revPath(2025)], shapes: {} })).text);
    expect(s2).toMatchObject({ version: 1, saved: false, inputs: [{ route: revPath(2026), period: "2026-04-01..2027-03-31" }] });
    expect(m.scripts).toHaveLength(1);
    expect(m.runs).toHaveLength(2);
    const rec = JSON.parse(m.runs[1]!.inputs!);
    expect(rec.sources[0]).toMatchObject({ route: revPath(2026), observed: true, fields: { "lines[].amount": "number" } });
    expect(rec.sources[0].dataDigest).toMatch(/^[0-9a-f]{64}$/);

    // The next find reports the 2026 run, not version 1's 2025 route.
    const again = JSON.parse((await tool(skillRuntimeTools(m.cell, who, ports), "kuber_find_script").run({ key: "revenue-total" })).text);
    expect(again.version).toBe(1);
    expect(again.lastRun.inputs[0]).toMatchObject({ query: revPath(2026), period: "2026-04-01..2027-03-31" });
    expect(again.runs.map((r: { period: string }) => r.period)).toEqual(["2026-04-01..2027-03-31", "2025-04-01..2026-03-31"]);
  });

  it("says when code and input bytes match an earlier successful run, with its result", async () => {
    const m = memoryCell(() => ({ exitCode: 0, output: 'working\n{"total":250}' }));
    const ports = revPorts({ [revPath(2026)]: revenue(2026, 250) });
    const turn = async () => {
      const tools = skillRuntimeTools(m.cell, who, ports);
      await tool(tools, "kuber_find_script").run({ key: "revenue-total" });
      await tool(tools, "kuber_read_api").run({ path: revPath(2026), key: "revenue-total", saveAs: "data/rev.json" });
      const ran = JSON.parse((await tool(tools, "kuber_run_script").run({ key: "revenue-total", files, command: "python3 run.py" })).text);
      await tool(tools, "kuber_save_script").run({ key: "revenue-total", title: "Total revenue for a year", files, command: "python3 run.py" });
      return ran;
    };
    expect((await turn()).sameInputsAs).toBeUndefined();
    expect(JSON.parse(m.runs[0]!.inputs!).result).toBe('{"total":250}');
    const second = await turn();
    expect(second.sameInputsAs).toMatchObject({ version: 1, result: '{"total":250}', inputs: [{ route: revPath(2026), period: "2026-04-01..2027-03-31" }] });
    // Different code: no match.
    const tools = skillRuntimeTools(m.cell, who, ports);
    await tool(tools, "kuber_find_script").run({ key: "revenue-total" });
    await tool(tools, "kuber_read_api").run({ path: revPath(2026), key: "revenue-total", saveAs: "data/rev.json" });
    expect(JSON.parse((await tool(tools, "kuber_run_script").run({ key: "revenue-total", files, command: "python3 run.py --v2" })).text).sameInputsAs).toBeUndefined();
  });

  it("refuses to save until every input has a period, units and cutoff, and never against the query that was read", async () => {
    const m = memoryCell();
    const path = "/v1/tenants/t1/books/company/ledger/lines?from=2026-04-01&to=2026-06-30";
    const tools = skillRuntimeTools(m.cell, who, revPorts({ [path]: { lines: [{ amount: 5 }] } }));
    await tool(tools, "kuber_find_script").run({ key: "q1-lines" });
    await tool(tools, "kuber_read_api").run({ path, key: "q1-lines", saveAs: "data/lines.json" });
    const save = (inputs: unknown[]) => tool(tools, "kuber_save_script").run({ key: "q1-lines", title: "Q1 ledger lines", files, command: "python3 run.py", inputs });
    const noUnits = await save([]);
    expect(noUnits.isError).toBe(true);
    expect(JSON.parse(noUnits.text).problems[0]).toMatch(/data\/lines\.json .*units/);
    const stale = await save([{ file: "data/lines.json", units: "INR", period: "2025-04-01..2025-06-30" }]);
    expect(JSON.parse(stale.text).problems[0]).toMatch(/period is 2026-04-01\.\.2026-06-30 in the query/);
    const unread = await save([{ file: "data/lines.json", units: "INR" }, { file: "data/old.json", period: "FY2025", units: "INR", cutoff: "2026-03-31" }]);
    expect(JSON.parse(unread.text).problems[0]).toMatch(/data\/old\.json was not read/);
    expect(m.runs).toHaveLength(0);
    const ok = JSON.parse((await save([{ file: "data/lines.json", units: "INR" }])).text);
    expect(ok.inputs[0]).toMatchObject({ period: "2026-04-01..2026-06-30", units: "INR", cutoff: "2026-06-30", basis: { period: "query", units: "declared", cutoff: "query" } });
  });

  it("names each difference from the last run, field by field", () => {
    const a = { file: "f", route: "/a?y=2025", template: "/a?y=", observed: true, shape: "", fields: { x: "string", gone: "number" }, schemaDigest: "1", dataDigest: "d1", bytes: 1, readAt: null, period: "FY2025", units: "INR", cutoff: "2026-03-31", basis: {} };
    const b = { ...a, route: "/a?y=2026", fields: { x: "number", added: "string" }, schemaDigest: "2", period: "FY2026", cutoff: "2027-03-31" };
    expect(differences(a, b)).toEqual(["query: last run read /a?y=2025, this read is /a?y=2026", "period: FY2025 → FY2026", "cutoff: 2026-03-31 → 2027-03-31", "schema: added added (string); gone removed; x string → number"]);
  });
});

describe("saved-script search ranks every key before limiting", () => {
  /** agent.saved_scripts with DISTINCT ON paging by key, the title column and its one-time fill-in; counts body opens. */
  function library(rows: { key: string; title: string; legacy?: boolean }[]) {
    const table = rows.map((r) => ({ key: r.key, version: 1, title: r.legacy ? null as string | null : JSON.stringify(r.title), body: JSON.stringify({ title: r.title, files: [], command: "" }) }));
    let bodyOpens = 0, updates = 0;
    const tx = async (strings: TemplateStringsArray, ...v: unknown[]) => {
      const q = strings.join("?");
      if (q.includes("DISTINCT ON")) {
        const after = v[2] as string, limit = v[3] as number;
        return table.filter((r) => r.key > after).sort((a, b) => a.key.localeCompare(b.key)).slice(0, limit)
          .map((r) => ({ script_key: r.key, version: r.version, title: r.title, body: r.title === null ? r.body : null }));
      }
      if (q.trim().startsWith("UPDATE agent.saved_scripts SET title")) { updates++; const r = table.find((x) => x.key === v[3] && x.title === null); if (r) r.title = v[0] as string; return []; }
      throw new Error(`unexpected SQL: ${q}`);
    };
    const keys = { openJson: (b: string) => { const x = JSON.parse(b); if (typeof x === "object") bodyOpens++; return x; }, sealJson: (x: unknown) => JSON.stringify(x) };
    const cell = { store: { tenantTx: async (_t: string, fn: (t: typeof tx) => unknown) => fn(tx), keys: async () => keys } } as unknown as Cell;
    return { store: new SavedScripts(cell), table, opens: () => bodyOpens, updates: () => updates };
  }
  const crowd = (n: number, legacy = false) => Array.from({ length: n }, (_, i) => ({ key: `aa-calc-${String(i).padStart(3, "0")}`, title: `Generic calculation ${i}`, legacy }));
  const target = { key: "zz-asset-run", title: "Depreciation schedule by asset class" };

  it("finds a title word in a script whose key sorts after 210 others, in pages of 200 or in one", async () => {
    for (const page of [200, 500]) {
      const lib = library([...crowd(210), target]);
      const hits = await lib.store.similar("t1", "company", "show the depreciation schedule", 3, page);
      expect(hits.map((h) => h.key)).toEqual(["zz-asset-run"]);
      expect(hits.capped).toBeUndefined();
      expect(lib.opens()).toBe(0); // titles only: no script body was opened
    }
  });

  it("fills in the title of a script saved before titles were kept, once", async () => {
    const lib = library([...crowd(210, true), { ...target, legacy: true }]);
    expect((await lib.store.similar("t1", "company", "depreciation", 3, 200)).map((h) => h.key)).toEqual(["zz-asset-run"]);
    expect(lib.opens()).toBe(211);
    expect(lib.updates()).toBe(211);
    expect(lib.table.every((r) => r.title !== null)).toBe(true);
    expect((await lib.store.similar("t1", "company", "depreciation", 3, 200)).map((h) => h.key)).toEqual(["zz-asset-run"]);
    expect(lib.opens()).toBe(211); // the second search opened no bodies
  });

  it("says when the safety cap stopped the search", async () => {
    const lib = library([...crowd(210), target]);
    const hits = await lib.store.similar("t1", "company", "depreciation", 3, 50, 100);
    expect(hits).toHaveLength(0);
    expect(hits.capped).toBe(true);
    const all = await lib.store.similar("t1", "company", "generic calculation", 3, 50, 100);
    expect(all.map((h) => h.key)).toEqual(["aa-calc-000", "aa-calc-001", "aa-calc-002"]);
  });
});
