/**
 * Borrowings routes (FIN-CASH-06), registered by buildServer behind the same signed request authentication.
 * Under /v1/tenants/:tenant/books/:book/loans:
 *
 *   GET  /?from=&to=                     every loan: contract, rate in force, roll-forward (opening + drawdowns − repayments =
 *                                        closing; interest accrued, paid, outstanding), current and non-current split, the
 *                                        remaining schedule, covenant tests due and done; open covenant actions; totals
 *   GET  /:loanId/schedule?asOf=         the full remaining schedule
 *   POST /                               the contract { loanId?, lender, kind, sanctionDate, maturityDate, limit, rate, dayCount,
 *                                        repayment, security, covenants } (loans.manage)
 *   POST /:loanId/rate                   { from, annual, reason } a rate reset (loans.manage)
 *   POST /actions/:actionId              { status: cured | waived, note } close a covenant breach action (loans.manage)
 *
 * Drawdowns, accruals, repayments, fees, current maturities and covenant tests are operations (POST /ops/draw_loan, …).
 */
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { Id, IsoDate, parseAmount } from "@kuber/contracts";
import type { Action, Member } from "@kuber/identity";
import { principalOf, schedule } from "@kuber/loans";
import type { Cell } from "./cell.ts";

type Who = (req: FastifyRequest, action: Action, scope?: { book?: string; allBooks?: boolean }) => Promise<{ tenant: string; principal: string; member: Member }>;
type TB = { Params: { tenant: string; book: string } };
type TL = { Params: { tenant: string; book: string; loanId: string } };
const Paise = z.union([z.string(), z.number()]).transform((v, c) => {
  try { const p = parseAmount(String(v)); if (p <= 0n) throw new Error(); return p.toString(); } catch { c.addIssue({ code: "custom", message: `not a positive amount: ${v}` }); return z.NEVER; }
});
const Pct = z.union([z.string(), z.number()]).transform(String).pipe(z.string().regex(/^\d{1,3}(\.\d{1,6})?$/, "a percentage such as 9.5"));
const Covenant = z.object({ covenantId: Id.optional(), name: z.string().trim().min(2).max(200), metric: z.string().trim().min(2).max(80), comparator: z.enum(["gte", "lte"]),
  threshold: z.union([z.string(), z.number()]).transform(String).pipe(z.string().regex(/^-?\d+(\.\d{1,6})?$/)), everyMonths: z.number().int().min(1).max(12).default(3),
  firstTest: IsoDate, cureDays: z.number().int().min(0).max(365).default(30), owner: z.string().trim().min(3).max(200), definition: z.string().trim().max(1000).nullable().default(null) });
export const LoanBody = z.object({ loanId: Id.optional(), lender: z.string().trim().min(2).max(200), partyId: Id.nullable().default(null), kind: z.enum(["term_loan", "working_capital"]).default("term_loan"),
  reference: z.string().trim().max(100).nullable().default(null), sanctionDate: IsoDate, maturityDate: IsoDate, limit: Paise,
  rate: z.object({ type: z.enum(["fixed", "floating"]).default("fixed"), annual: Pct, benchmark: z.string().trim().max(100).nullable().default(null), spread: Pct.nullable().default(null) }),
  dayCount: z.enum(["ACT/365", "ACT/360"]).default("ACT/365"),
  repayment: z.object({ method: z.enum(["emi", "equal_principal", "bullet"]).default("emi"), instalments: z.number().int().min(1).max(600), everyMonths: z.number().int().min(1).max(12).default(1), firstDue: IsoDate }),
  security: z.string().trim().max(2000).nullable().default(null), covenants: z.array(Covenant).max(20).default([]), closedOn: IsoDate.nullable().default(null) });

export function registerLoanRoutes(app: FastifyInstance, cell: Cell, who: Who) {
  const base = "/v1/tenants/:tenant/books/:book/loans";
  const today = () => new Date().toISOString().slice(0, 10);
  app.get<TB>(base, async (req) => {
    const { tenant, principal } = await who(req, "read");
    const q = z.object({ from: IsoDate.optional(), to: IsoDate.optional() }).parse(req.query);
    const to = q.to ?? today(), from = q.from ?? `${to.slice(0, 4)}-01-01`;
    if (from > to) throw Object.assign(new Error("from is after to"), { statusCode: 400 });
    return cell.loans.view(tenant, req.params.book, principal, from, to);
  });
  app.get<TL>(`${base}/:loanId/schedule`, async (req, reply) => {
    const { tenant } = await who(req, "read");
    const asOf = z.object({ asOf: IsoDate.optional() }).parse(req.query).asOf ?? today();
    const st = await cell.loans.state(tenant, req.params.book), l = st.loans.get(req.params.loanId);
    if (!l) return reply.code(404).send({ error: "no_loan", message: `no loan ${req.params.loanId}` });
    const out = principalOf(await cell.gl.state(tenant, req.params.book), l.loanId, asOf);
    return { loanId: l.loanId, asOf, outstanding: out.toString(), schedule: schedule(l, st.resets.get(l.loanId) ?? [], out, asOf) };
  });
  app.post<TB>(base, async (req, reply) => {
    const { tenant, principal } = await who(req, "loans.manage");
    return reply.code(201).send(await cell.loans.setLoan(tenant, req.params.book, principal, LoanBody.parse(req.body)));
  });
  app.post<TL>(`${base}/:loanId/rate`, async (req) => {
    const { tenant, principal } = await who(req, "loans.manage");
    const b = z.object({ from: IsoDate, annual: Pct, reason: z.string().trim().min(3).max(500) }).parse(req.body);
    await cell.loans.resetRate(tenant, req.params.book, principal, { loanId: req.params.loanId, ...b });
    return { ok: true };
  });
  app.post<{ Params: { tenant: string; book: string; actionId: string } }>(`${base}/actions/:actionId`, async (req) => {
    const { tenant, principal } = await who(req, "loans.manage");
    const b = z.object({ status: z.enum(["cured", "waived"]), note: z.string().trim().min(3).max(2000) }).parse(req.body);
    await cell.loans.resolveAction(tenant, req.params.book, principal, { actionId: req.params.actionId, ...b });
    return { ok: true };
  });
}
