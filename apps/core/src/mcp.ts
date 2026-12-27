/**
 * Q-Kuber as an MCP server (Streamable HTTP, stateless). External agents authenticate with a bearer
 * token that maps to one tenant, one book and an agent principal. An agent principal can simulate
 * anything in its book and commit only what policy lets agents do; everything else waits for a
 * person. The book limit holds at commit too: tools check it, and the grant is registered as an
 * agent membership scoped to that book, which the operations guard enforces.
 *
 * KUBER_MCP_TOKENS='{"<token>": {"tenant": "laksh-personal", "book": "main", "principal": "agent:claude-desktop"}}'
 */
import { zteEnabled } from "@kuber/contracts/zte";
import { createHash, timingSafeEqual } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { Cell } from "./cell.ts";
import { reportWriterTools } from "./report-writer-tools.ts";
import { kuberTools, type ToolSpec, type Who } from "./tools.ts";
import { stableId } from "@kuber/contracts";
import { ToolRegister, loadRegister } from "./copilot/governance/register.ts";
import { ZteGuard, type ZtePre, type ZteToolEntry } from "./zte/guard.ts";

const Grant = z.object({ tenant: z.string().min(1), book: z.string().min(1), principal: z.string().regex(/^agent:[\w.@-]+$/, "MCP principals must be agent:<name>") });
const digest = (s: string) => createHash("sha256").update(s).digest();

export function parseGrants(json: string | undefined): Map<string, Who> {
  if (!json) return new Map();
  const raw = z.record(z.string().min(24, "tokens must be at least 24 characters"), Grant).parse(JSON.parse(json));
  return new Map(Object.entries(raw).map(([t, g]) => [digest(t).toString("hex"), g]));
}

/** Constant-time lookup: compare digests so neither token length nor prefix leaks through timing. */
export function authenticate(grants: Map<string, Who>, header: string | undefined): Who | null {
  const m = /^Bearer\s+(.+)$/i.exec(header ?? "");
  if (!m) return null;
  const d = digest(m[1]!.trim());
  for (const [k, who] of grants) if (timingSafeEqual(Buffer.from(k, "hex"), d)) return who;
  return null;
}

/** MCP structured content must be an object: a list result (for example kuber_accounts) is sent as { items }. */
const structured = (v: unknown): Record<string, unknown> => Array.isArray(v) ? { items: v } : v && typeof v === "object" ? v as Record<string, unknown> : {};

const ZTE_MCP_INSTRUCTIONS = "This workspace runs Zero Trust Execution: every tool call is checked and recorded on Q-Kuber's trust ledger before it runs. A ZTE refusal is final: tell the person rather than retrying. An action that needs a person's approval returns an evidence id: ask the person to approve it in Q-Kuber, then send exactly the same call again.";

let register: ToolRegister | null = null;
const reg = () => (register ??= new ToolRegister(loadRegister()));
const guards = new WeakMap<Cell, ZteGuard>();
/** One guard per cell, so repeated refusals of the same agent are counted across its requests. */
const guardFor = (cell: Cell) => { let g = guards.get(cell); if (!g) guards.set(cell, g = new ZteGuard(cell)); return g; };

/** ZTE Pre for a commit: the plan is this book's, unchanged, still open and committable by an agent; its effect sets the tier. */
async function commitPre(cell: Cell, who: Who, args: Record<string, unknown>): Promise<ZtePre> {
  const planId = typeof args.planId === "string" ? args.planId : "", hash = typeof args.hash === "string" ? args.hash : "";
  const plan = planId ? await cell.ops.get(who.tenant, planId).catch(() => null) : null;
  if (!plan || plan.bookId !== who.book) return { ok: false, reason: "plan_mismatch", detail: "no such plan in this book" };
  if (plan.hash !== hash) return { ok: false, reason: "plan_mismatch", detail: "the plan's hash does not match: simulate it again" };
  if (plan.status !== "proposed") return { ok: false, reason: "stale_precondition", detail: `the plan is ${plan.status}` };
  if (plan.needsPerson) return { ok: false, reason: "needs_person", detail: "a person must commit this plan in Q-Kuber" };
  const op = reg().file.tools.find((t) => t.op === plan.op);
  return { ok: true, risk: op?.onCommit === "irreversible" ? "R4" : "R3" };
}

/** Every MCP tool call passes the ZTE guard first (Auth, Scope, Ctx, Pre, LogReady); only a permitted call runs. */
export function zteTools(cell: Cell, who: Who, tools: ToolSpec[], guard = guardFor(cell)): ToolSpec[] {
  // An outside agent's calls of one day form one chain on the trust ledger.
  const turnId = stableId("zte-mcp", `${who.tenant}|${who.book}|${who.principal}|${new Date().toISOString().slice(0, 10)}`);
  return tools.map((t): ToolSpec => ({ ...t,
    async run(args, signal) {
      const e = reg().get(t.name);
      const entry: ZteToolEntry | null = e ? { reversibility: e.reversibility, dataClasses: e.dataClasses, permission: e.permission, risk: e.risk } : null;
      const off = e ? await cell.identity.toolDisabled(who.tenant, t.name).catch(() => false) : false;
      const v = await guard.decide({ channel: "mcp", tenant: who.tenant, book: who.book, agent: who.principal, onBehalfOf: who.onBehalfOf ?? who.principal,
        turnId, tool: t.name, args: args ?? {}, entry,
        scope: !e ? { ok: false, reason: "not_registered", detail: `${t.name} is not in the tool register`, breach: true }
          : off ? { ok: false, reason: "switched_off", detail: `${t.name} is switched off for this workspace`, breach: false } : { ok: true },
        ctx: { ok: true },
        ...(t.name === "kuber_commit" ? { pre: () => commitPre(cell, who, args ?? {}) } : {}) });
      if (v.stopped) return { isError: true, text: v.message };
      return t.run(args, signal);
    } }));
}

export function mcpServer(cell: Cell, who: Who): Server {
  // ZTE: in a protected workspace every tool call passes the guard: refused calls are recorded and breaches flagged.
  const zte = zteEnabled(who.tenant);
  const server = new Server({ name: "kuber", version: "0.1.0" }, {
    capabilities: { tools: {} },
    instructions: (zte ? ZTE_MCP_INSTRUCTIONS + " " : "") + "Q-Kuber keeps double-entry books. The tenant-designated report writer can save presentation settings using the current profile version. Financial changes are simulated first: call a kuber_* operation to get a plan, show the user its checks and effects, and call kuber_commit only with the plan's planId and hash. Period operations (close, carry forward, allocate, rebalance) and anything above policy limits wait for a person in Q-Kuber; say so rather than retrying. Amounts are rupees in inputs and paise in raw data. Use kuber_accounts for account ids.",
  });
  const all = [...kuberTools(cell, who), ...reportWriterTools(cell, who)];
  const tools = zte ? zteTools(cell, who, all) : all;
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: tools.map((t) => ({ name: t.name, title: t.title, description: t.description, inputSchema: t.inputSchema as never,
      annotations: { readOnlyHint: t.readOnly, destructiveHint: false, idempotentHint: t.readOnly, openWorldHint: false } })),
  }));
  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const t = tools.find((x) => x.name === req.params.name);
    if (!t) return { isError: true, content: [{ type: "text", text: `Unknown tool ${req.params.name}` }] };
    try {
      const r = await t.run((req.params.arguments ?? {}) as Record<string, unknown>);
      return { ...(r.isError ? { isError: true } : {}), content: [{ type: "text", text: r.text }], structuredContent: structured(r.plan ?? r.data) };
    } catch (e) {
      return { isError: true, content: [{ type: "text", text: e instanceof Error ? e.message : String(e) }] };
    }
  });
  return server;
}

export function registerMcp(app: FastifyInstance, cell: Cell, grants: Map<string, Who>) {
  // Each grant becomes an agent member limited to its book, so the ops guard enforces the same
  // scope for plans and commits (A12). Registered once, on the first MCP request.
  let synced: Promise<void> | null = null;
  app.post("/mcp", async (req, reply) => {
    const who = authenticate(grants, req.headers.authorization);
    if (!who) return reply.code(401).header("www-authenticate", 'Bearer realm="kuber"').send({ error: "unauthorized", message: "MCP needs a Q-Kuber agent token" });
    synced ??= cell.identity.syncAgentGrants([...grants.values()]).catch((e) => { synced = null; throw e; });
    await synced;
    const server = mcpServer(cell, who);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    reply.hijack();
    reply.raw.on("close", () => { void transport.close(); void server.close(); });
    await server.connect(transport);
    await transport.handleRequest(req.raw, reply.raw, req.body);
  });
  const notAllowed = { jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed: this server is stateless; use POST" }, id: null };
  app.get("/mcp", async (_req, reply) => reply.code(405).send(notAllowed));
  app.delete("/mcp", async (_req, reply) => reply.code(405).send(notAllowed));
}
