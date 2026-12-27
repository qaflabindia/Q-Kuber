/**
 * Tax routes (FIN-TAX-01..04), registered by buildServer behind the same signed request authentication.
 * Rules are tenant-wide; everything else is per book.
 *
 *   GET  /v1/tenants/:tenant/tax/rules                        the rule register (every version)
 *   POST /v1/tenants/:tenant/tax/rules                        propose a version (tax.prepare)
 *   POST /v1/tenants/:tenant/tax/rules/starters               propose the starter catalogue (each still needs review)
 *   POST /v1/tenants/:tenant/tax/rules/:id/:version/approve   a reviewer other than the preparer approves it (tax.approve)
 *   Under /v1/tenants/:tenant/books/:book/tax:
 *   GET  /                                  cases, GSTR-2B imports, eligibility decisions, returns
 *   GET  /reconciliation?period=YYYY-MM     input credit against GSTR-2B, every invoice with a status, bridged to the GL
 *   POST /gstr2b                            import a month's GSTR-2B: { period, lines }
 *   POST /eligibility                       { journalId, eligible, reason }
 *   GET  /tds                               deductions, deposits, challans, what is outstanding and late
 *   GET  /compute?form=&period=             a return's figures from the books now
 *   POST /returns                           prepare (or amend) a return: { form, period }
 *   POST /returns/:id/review                { decision: approved | returned, note }
 *   POST /returns/:id/submit                { channel }
 *   POST /returns/:id/acknowledge           { ackNo, ackDate, documentHash? }
 *   POST /returns/:id/reject                { reason }: stays unfiled; a case is raised
 *   POST /cases/:id/resolve                 { resolution }
 *
 * TDS deductions and deposits and input-credit reversals are operations (POST /ops/deduct_tds, deposit_tds, reverse_itc).
 */
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { Id, IsoDate } from "@kuber/contracts";
import type { Action, Member } from "@kuber/identity";
import type { Cell } from "./cell.ts";

type Who = (req: FastifyRequest, action: Action, scope?: { book?: string; allBooks?: boolean }) => Promise<{ tenant: string; principal: string; member: Member }>;
type TB = { Params: { tenant: string; book: string } };
type TBI = { Params: { tenant: string; book: string; id: string } };
const Paise = z.string().regex(/^\d{1,14}$/);
const Month = z.string().regex(/^\d{4}-\d{2}$/);
const Form = z.enum(["GSTR-1", "GSTR-3B", "26Q"]);
const Text = z.string().trim().min(3).max(1000);
const Rule = z.object({ kind: z.enum(["gst", "tds"]), code: z.string().trim().min(1).max(40), title: z.string().trim().min(3).max(200),
  rateBp: z.number().int().min(0).max(10_000), rateNoPanBp: z.number().int().min(0).max(10_000).nullable().default(null),
  thresholdSingle: Paise.nullable().default(null), thresholdYear: Paise.nullable().default(null),
  trigger: z.enum(["earlier_of_credit_or_payment", "payment", "credit", "supply"]), depositDay: z.number().int().min(1).max(31).nullable().default(null),
  effectiveFrom: IsoDate, effectiveTo: IsoDate.nullable().default(null), source: z.string().trim().min(5).max(500), notes: z.string().max(1000).nullable().default(null),
  ruleId: Id.optional() });

export function registerTaxRoutes(app: FastifyInstance, cell: Cell, who: Who) {
  const t = cell.tax;
  const root = "/v1/tenants/:tenant/tax/rules";
  app.get(root, async (req) => { const { tenant } = await who(req, "read", { allBooks: true }); return t.rules(tenant); });
  app.post(root, async (req, reply) => { const { tenant, principal } = await who(req, "tax.prepare", { allBooks: true }); return reply.code(201).send(await t.proposeRule(tenant, principal, Rule.parse(req.body))); });
  app.post(`${root}/starters`, async (req, reply) => { const { tenant, principal } = await who(req, "tax.prepare", { allBooks: true }); return reply.code(201).send(await t.proposeStarters(tenant, principal)); });
  app.post<{ Params: { tenant: string; id: string; version: string } }>(`${root}/:id/:version/approve`, async (req) => {
    const { tenant, principal } = await who(req, "tax.approve", { allBooks: true });
    return t.approveRule(tenant, principal, req.params.id, z.coerce.number().int().positive().parse(req.params.version));
  });

  const base = "/v1/tenants/:tenant/books/:book/tax";
  app.get<TB>(base, async (req) => { const { tenant, principal } = await who(req, "read"); return t.view(tenant, req.params.book, principal); });
  app.get<TB>(`${base}/reconciliation`, async (req) => {
    const { tenant } = await who(req, "read");
    return t.reconciliation(tenant, req.params.book, z.object({ period: Month }).parse(req.query).period);
  });
  app.post<TB>(`${base}/gstr2b`, async (req, reply) => {
    const { tenant, principal } = await who(req, "tax.prepare");
    const i = z.object({ period: Month, lines: z.array(z.object({ supplierGstin: z.string().trim().toUpperCase().length(15), docNo: z.string().trim().min(1).max(40), date: IsoDate,
      taxable: Paise, tax: Paise, itcAvailable: z.boolean().default(true) })).max(50_000) }).parse(req.body);
    return reply.code(201).send(await t.import2b(tenant, req.params.book, principal, i.period, i.lines));
  });
  app.post<TB>(`${base}/eligibility`, async (req) => {
    const { tenant, principal } = await who(req, "tax.prepare");
    const i = z.object({ journalId: Id, eligible: z.boolean(), reason: Text }).parse(req.body);
    return t.decideEligibility(tenant, req.params.book, principal, i.journalId, i.eligible, i.reason);
  });
  app.get<TB>(`${base}/tds`, async (req) => { const { tenant, principal } = await who(req, "read"); return t.tdsRegister(tenant, req.params.book, principal); });
  app.get<TB>(`${base}/compute`, async (req) => {
    const { tenant } = await who(req, "read");
    const q = z.object({ form: Form, period: z.string().min(7).max(10) }).parse(req.query);
    return t.compute(tenant, req.params.book, q.form, q.period);
  });
  app.post<TB>(`${base}/returns`, async (req, reply) => {
    const { tenant, principal } = await who(req, "tax.prepare");
    const i = z.object({ form: Form, period: z.string().min(7).max(10) }).parse(req.body);
    return reply.code(201).send(await t.prepareReturn(tenant, req.params.book, principal, i.form, i.period));
  });
  app.post<TBI>(`${base}/returns/:id/review`, async (req) => {
    const { tenant, principal } = await who(req, "tax.approve");
    const i = z.object({ decision: z.enum(["approved", "returned"]), note: z.string().trim().max(1000).nullable().default(null) }).parse(req.body);
    return t.review(tenant, req.params.book, principal, req.params.id, i.decision, i.note || null);
  });
  app.post<TBI>(`${base}/returns/:id/submit`, async (req) => {
    const { tenant, principal } = await who(req, "tax.approve");
    return t.submit(tenant, req.params.book, principal, req.params.id, z.object({ channel: z.string().trim().min(2).max(100) }).parse(req.body).channel);
  });
  app.post<TBI>(`${base}/returns/:id/acknowledge`, async (req) => {
    const { tenant, principal } = await who(req, "tax.prepare");
    const i = z.object({ ackNo: z.string().trim().min(3).max(100), ackDate: IsoDate, documentHash: z.string().length(64).nullable().optional() }).parse(req.body);
    return t.acknowledge(tenant, req.params.book, principal, req.params.id, i);
  });
  app.post<TBI>(`${base}/returns/:id/reject`, async (req) => {
    const { tenant, principal } = await who(req, "tax.prepare");
    return t.reject(tenant, req.params.book, principal, req.params.id, z.object({ reason: Text }).parse(req.body).reason);
  });
  app.post<TBI>(`${base}/cases/:id/resolve`, async (req) => {
    const { tenant, principal } = await who(req, "tax.prepare");
    return t.resolveCase(tenant, req.params.book, principal, req.params.id, z.object({ resolution: Text }).parse(req.body).resolution);
  });
}
