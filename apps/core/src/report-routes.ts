/**
 * Mapped statements and KPI routes (FIN-RPT-01/02), registered by buildServer behind the same
 * signed request authentication. Every route is a read of one book ("read" in that book's scope).
 *
 *   GET /v1/tenants/:tenant/books/:book/statements                     all statements (current + comparative)
 *   GET /v1/tenants/:tenant/books/:book/statements/export?format=csv|json   export with its SHA-256
 *   GET /v1/tenants/:tenant/books/:book/statements/:kind               balance-sheet | profit-and-loss | cash-flow | fund-flow | equity | notes
 *   GET /v1/tenants/:tenant/books/:book/metrics                        KPIs (ids=a,b to select)
 *
 * Design 8.4: certified metric versions for everyone; a draft only for its owner role (and a superuser) in the
 * panel, its drill-down and the catalogue; never in an export. Each response lists what was withheld and why.
 *   GET /v1/tenants/:tenant/books/:book/metrics/catalogue              definitions, versions, certification
 *   GET /v1/tenants/:tenant/books/:book/metrics/export?format=csv|json
 *   GET /v1/tenants/:tenant/books/:book/metrics/:id                    one KPI
 *   GET /v1/tenants/:tenant/books/:book/metrics/:id/drill              journals, balances and open items behind it
 *
 * Query: from, to (default: the book's fiscal year to date), compareFrom / compareTo (default: the same
 * span a year earlier), comparative=false to omit it, fresh=any|require|wait and timeoutMs as for /reports.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { PUBLICATION_FORMATS, ReportFormat, FINANCIAL_STATEMENT_CATALOG, fiscalCalendarOf, IsoDate, principalRole } from "@kuber/contracts";
import type { Action, Member } from "@kuber/identity";
import { FinReportError, fiscalYearOf, type ExportFile, type MetricViewer, type StatementBundle } from "@kuber/reporting";
import { standalonePublication, standaloneStatements } from "./statement-documents.ts";
import { Layout, registerPublication } from "./accounting-registers.ts";
import { isStatutory, statutoryPublication } from "./statutory-publications.ts";
import { publish, statementPublication, kpiPublication } from "./report-publication.ts";
import type { Cell } from "./cell.ts";

type Who = (req: FastifyRequest, action: Action, scope?: { book?: string; allBooks?: boolean }) => Promise<{ tenant: string; principal: string; member: Member }>;
type B = { Params: { tenant: string; book: string } };
type BK = { Params: { tenant: string; book: string; kind: string } };
type BI = { Params: { tenant: string; book: string; id: string } };

const Query = z.object({
  from: IsoDate.optional(), to: IsoDate.optional(), compareFrom: IsoDate.optional(), compareTo: IsoDate.optional(),
  comparative: z.enum(["true", "false"]).optional(), currency: z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/).optional(), ids: z.string().max(500).optional(), format: ReportFormat.optional(),
  fresh: z.enum(["any", "require", "wait"]).optional(), timeoutMs: z.coerce.number().int().min(0).max(30_000).optional(),
});
export function registerReportRoutes(app: FastifyInstance, cell: Cell, who: Who, clock: () => string) {
  const fin = cell.reporting.fin;
  const base = "/v1/tenants/:tenant/books/:book";
  /** The authenticated reader and the validated request (defaults from the book's fiscal year). */
  const input = async (req: FastifyRequest<B>) => {
    const { tenant, principal } = await who(req, "read");
    const q = Query.parse(req.query);
    const st = await cell.gl.state(tenant, req.params.book);
    if (!st.exists) throw new FinReportError("no_book", `book ${req.params.book} does not exist`, 404);
    const today = clock();
    const fy = fiscalYearOf(q.to ?? today, fiscalCalendarOf(st.config));
    const to = q.to ?? (today < fy.to ? today : fy.to);
    const from = q.from ?? fiscalYearOf(to, fiscalCalendarOf(st.config)).from;
    if((q.compareFrom&&!q.compareTo)||(q.compareTo&&!q.compareFrom))throw new FinReportError("invalid_comparative","Choose both comparative dates",400);
    if(q.compareFrom&&q.compareTo&&q.compareFrom>q.compareTo)throw new FinReportError("invalid_comparative","Comparative start must not follow end",400);
    if(from>to)throw new FinReportError("invalid_period","Period start must not follow end",400);
    const viewer = (use: MetricViewer["use"]): MetricViewer => ({ role: principalRole(principal), use });
    return { tenant, q, viewer, params: { from, to, compareFrom: q.compareFrom ?? null, compareTo: q.compareTo ?? null, comparative: q.comparative !== "false", currency: q.currency ?? null },
      opts: { freshness: q.fresh ?? "any", timeoutMs: q.timeoutMs ?? 5_000 } as const };
  };
  const handle = <R extends B>(fn: (req: FastifyRequest<R>, reply: FastifyReply) => Promise<unknown>) => async (req: FastifyRequest<R>, reply: FastifyReply) => {
    try { return await fn(req, reply); }
    catch (e) { if (e instanceof FinReportError) return reply.code(e.status).send({ error: e.code, message: e.message }); throw e; }
  };
  const send = (reply: FastifyReply, f: Pick<ExportFile, "mediaType" | "filename" | "sha256"> & { content: string | Buffer }) => reply.header("content-type", f.mediaType).header("x-content-sha256", f.sha256)
    .header("content-disposition", `attachment; filename="${f.filename}"`).send(f.content);

  app.get<BK>(`${base}/report-writer/:kind/export`, handle<BK>(async (req, reply) => {
    const i = await input(req);
    const kind = z.enum(standaloneStatements).parse(req.params.kind);
    const format = z.enum(PUBLICATION_FORMATS).parse(i.q.format);
    const { principal } = await who(req,"read");
    const doc = await standalonePublication(cell,i.tenant,principal,req.params.book,kind,i.params.from,i.params.to,i.q.currency);
    return send(reply,await publish(doc,await cell.identity.reportBrand(i.tenant),format,`${kind}-${req.params.book}-${i.params.to}`));
  }));

  app.post<B>(`${base}/report-writer/export`, handle(async (req, reply) => {
    const q = Layout.parse(req.body);
    const { tenant, principal } = await who(req, ["itr","epfo","esi"].includes(q.kind) ? "tax.prepare" : "read");
    const book = req.params.book;
    const report = isStatutory(q.kind) ? await statutoryPublication(cell, tenant, book, principal, q)
      : await registerPublication(cell, tenant, book, principal, q);
    return send(reply, await publish(report, await cell.identity.reportBrand(tenant), q.format, [q.kind,book,isStatutory(q.kind) ? q.period : q.from + "-" + q.to].join("-")));
  }));

  app.get<B>(`${base}/statements`, handle(async (req) => { const i = await input(req); return fin.statements(i.tenant, req.params.book, i.params, i.opts); }));
  app.get<B>(`${base}/statements/export`, handle(async (req, reply) => {
    const i = await input(req);
    const bundle = await fin.statements(i.tenant, req.params.book, i.params, i.opts);
    const format = i.q.format ?? "csv";
    return send(reply, format === "csv" || format === "json" ? fin.exportStatements(bundle, format)
      : await publish(statementPublication(bundle), await cell.identity.reportBrand(i.tenant), format, `statements-${bundle.bookId}-${i.params.from}-${i.params.to}`));
  }));
  app.get<BK>(`${base}/statements/:kind`, handle<BK>(async (req, reply) => {
    const k = FINANCIAL_STATEMENT_CATALOG.find((item) => item.route === req.params.kind)?.key;
    if (!k) return reply.code(404).send({ error: "unknown_statement", message: `no statement ${req.params.kind}; one of ${FINANCIAL_STATEMENT_CATALOG.map((item) => item.route).join(", ")}` });
    const i = await input(req);
    const b = await fin.statements(i.tenant, req.params.book, i.params, i.opts);
    return { bookId: b.bookId, book: b.book, mapping: b.mapping, periods: b.periods, basis: b.basis, statement: b.statements[k] };
  }));

  app.get<B>(`${base}/metrics`, handle(async (req) => {
    const i = await input(req);
    return fin.kpis(i.tenant, req.params.book, { ...i.params, ids: i.q.ids?.split(",").map((s) => s.trim()).filter(Boolean) }, { ...i.opts, viewer: i.viewer("view") });
  }));
  app.get<B>(`${base}/metrics/catalogue`, handle(async (req) => { const { principal } = await who(req, "read"); return fin.catalogue({ role: principalRole(principal), use: "view" }); }));
  app.get<B>(`${base}/metrics/export`, handle(async (req, reply) => {
    const i = await input(req);
    const r = await fin.kpis(i.tenant, req.params.book, { ...i.params, ids: i.q.ids?.split(",").map((s) => s.trim()).filter(Boolean) }, { ...i.opts, viewer: i.viewer("report") });
    const format = i.q.format ?? "csv";
    return send(reply, format === "csv" || format === "json" ? fin.exportKpis(r, format)
      : await publish(kpiPublication(r), await cell.identity.reportBrand(i.tenant), format, `kpis-${r.bookId}-${i.params.from}-${i.params.to}`));
  }));
  app.get<BI>(`${base}/metrics/:id`, handle<BI>(async (req) => { const i = await input(req); return fin.kpis(i.tenant, req.params.book, { ...i.params, ids: [req.params.id] }, { ...i.opts, viewer: i.viewer("view") }); }));
  app.get<BI>(`${base}/metrics/:id/drill`, handle<BI>(async (req) => {
    const i = await input(req);
    return fin.kpiDrill(i.tenant, req.params.book, req.params.id, { from: i.params.from, to: i.params.to }, { ...i.opts, viewer: i.viewer("view") });
  }));

  // FIN-RPT-04/10/17: frozen report runs (manifest, replay, standing, impact, reissue, review view, export).
  const runs = cell.reporting.runs;
  type R = { Params: { tenant: string; book: string; run: string } };
  const Body = z.object({ purpose: z.enum(["management", "board", "lender", "statutory", "audit", "tax"]), title: z.string().max(200).optional(), note: z.string().max(1000).optional(),
    reason: z.string().max(1000).optional() }).partial({ purpose: true });
  app.get<B>(`${base}/report-runs`, handle(async (req) => { const { tenant } = await who(req, "read"); return runs.reviewView(tenant, req.params.book); }));
  app.post<B>(`${base}/report-runs`, handle(async (req, reply) => {
    const i = await input(req); const { principal } = await who(req, "plan.prepare"); const b = Body.parse(req.body ?? {});
    return reply.code(201).send(await runs.prepare(i.tenant, req.params.book, { purpose: b.purpose ?? "management", title: b.title, params: i.params }, principal));
  }));
  app.get<R>(`${base}/report-runs/:run`, handle<R>(async (req) => { const { tenant } = await who(req, "read"); return runs.get(tenant, req.params.run); }));
  app.get<R>(`${base}/report-runs/:run/replay`, handle<R>(async (req) => { const { tenant } = await who(req, "read"); return runs.replay(tenant, req.params.run); }));
  app.get<R>(`${base}/report-runs/:run/impact`, handle<R>(async (req) => { const { tenant } = await who(req, "read"); return runs.impact(tenant, req.params.run); }));
  app.get<R>(`${base}/report-runs/:run/export`, handle<R>(async (req, reply) => {
    const { tenant } = await who(req, "read"); const format = Query.parse(req.query).format ?? "csv";
    if (await runs.bookOfRun(tenant, req.params.run) !== req.params.book) throw new FinReportError("no_run", "No report run in this book", 404);
    if (format === "csv" || format === "json") return send(reply, await runs.exportRun(tenant, req.params.run, format));
    const run = await runs.get(tenant, req.params.run);
    return send(reply, await publish(statementPublication(run.bundle, run), await cell.identity.reportBrand(tenant), format, `report-run-${run.runId}-v${run.version}-${run.status}`));
  }));
  app.post<R>(`${base}/report-runs/:run/review`, handle<R>(async (req) => { const { tenant, principal } = await who(req, "plan.approve"); return runs.review(tenant, req.params.run, principal, Body.parse(req.body ?? {}).note ?? ""); }));
  app.post<R>(`${base}/report-runs/:run/issue`, handle<R>(async (req) => { const { tenant, principal } = await who(req, "plan.approve.period"); return runs.issue(tenant, req.params.run, principal); }));
  app.post<R>(`${base}/report-runs/:run/discard`, handle<R>(async (req) => { const { tenant, principal } = await who(req, "plan.prepare"); return runs.discard(tenant, req.params.run, principal, Body.parse(req.body ?? {}).note ?? ""); }));
  app.post<R>(`${base}/report-runs/:run/reissue`, handle<R>(async (req, reply) => {
    const { tenant, principal } = await who(req, "plan.prepare"); return reply.code(201).send(await runs.prepareReissue(tenant, req.params.run, Body.parse(req.body ?? {}).reason ?? "", principal));
  }));
}
