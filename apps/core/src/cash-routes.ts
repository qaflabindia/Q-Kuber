/**
 * Cash position and forecast routes (FIN-CASH-04/05), registered by buildServer behind the same signed request
 * authentication. Under /v1/tenants/:tenant/books/:book/cash:
 *
 *   GET  /position?asOf=                ledger, bank balance and its age, restricted, uncleared, approved outflows, usable cash,
 *                                       undrawn committed facilities and usable liquidity, by account
 *   GET  /forecast?asOf=&weeks=         weekly opening + receipts − disbursements = closing; lowest week and first shortfall
 *   POST /restrictions                  { glAccountId, amount, reason, from, until } (cash.manage)
 *   POST /restrictions/:id/release      { on, reason }
 *   POST /facilities                    { lender, limit, loanAccountId, committed, expiresOn }
 *   POST /policy                        { minimumCash, horizonWeeks }
 *   POST /forecast/items                an override of an open item, or a manual receipt or disbursement
 *   POST /forecast/items/:id/realise    { journalId }: the actual replaces the forecast
 *   POST /forecast/items/:id/remove     { reason }
 *   GET  /forecast/recurring-proposals?asOf=          recurring receipts/payments seen in repeated confirmed payment messages
 *   POST /forecast/recurring-proposals/:id/accept     { owner?, until?, probabilityPercent? }: becomes a recurring forecast item
 *   POST /forecast/recurring-proposals/:id/dismiss    { reason }: not a standing arrangement; not proposed again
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
const Text = z.string().trim().min(3).max(500);

export function registerCashRoutes(app: FastifyInstance, cell: Cell, who: Who) {
  const base = "/v1/tenants/:tenant/books/:book/cash";
  const today = () => new Date().toISOString().slice(0, 10);
  app.get<TB>(`${base}/position`, async (req) => {
    const { tenant, principal } = await who(req, "read");
    return cell.cash.position(tenant, req.params.book, principal, z.object({ asOf: IsoDate.optional() }).parse(req.query).asOf ?? today());
  });
  app.get<TB>(`${base}/forecast`, async (req) => {
    const { tenant, principal } = await who(req, "read");
    const q = z.object({ asOf: IsoDate.optional(), weeks: z.coerce.number().int().min(1).max(52).optional() }).parse(req.query);
    return cell.cash.forecast(tenant, req.params.book, principal, q.asOf ?? today(), q.weeks);
  });
  app.post<TB>(`${base}/restrictions`, async (req, reply) => {
    const { tenant, principal } = await who(req, "cash.manage");
    const i = z.object({ glAccountId: Id, amount: Paise, reason: Text, from: IsoDate, until: IsoDate.nullable().default(null) }).parse(req.body);
    return reply.code(201).send(await cell.cash.restrict(tenant, req.params.book, principal, i));
  });
  app.post<TBI>(`${base}/restrictions/:id/release`, async (req) => {
    const { tenant, principal } = await who(req, "cash.manage");
    const i = z.object({ on: IsoDate, reason: Text }).parse(req.body);
    return cell.cash.release(tenant, req.params.book, principal, req.params.id, i.on, i.reason);
  });
  app.post<TB>(`${base}/facilities`, async (req, reply) => {
    const { tenant, principal } = await who(req, "cash.manage");
    const i = z.object({ facilityId: Id.optional(), lender: z.string().trim().min(2).max(200), limit: Paise, loanAccountId: Id, committed: z.boolean(), expiresOn: IsoDate.nullable().default(null) }).parse(req.body);
    return reply.code(201).send(await cell.cash.setFacility(tenant, req.params.book, principal, i));
  });
  app.post<TB>(`${base}/policy`, async (req) => {
    const { tenant, principal } = await who(req, "cash.manage");
    return cell.cash.setPolicy(tenant, req.params.book, principal, z.object({ minimumCash: Paise, horizonWeeks: z.number().int().min(4).max(52).default(13) }).parse(req.body));
  });
  app.post<TB>(`${base}/forecast/items`, async (req, reply) => {
    const { tenant, principal } = await who(req, "cash.manage");
    const i = z.object({ itemId: Id.optional(), kind: z.enum(["override", "manual"]), ref: z.string().max(200).nullable().default(null), direction: z.enum(["in", "out"]).nullable().default(null),
      amount: Paise.nullable().default(null), date: IsoDate, probabilityPercent: z.number().min(0).max(100).default(100), owner: z.string().trim().min(2).max(200),
      confidence: z.enum(["high", "medium", "low"]).default("medium"), description: Text, recurrence: z.enum(["none", "weekly", "monthly"]).default("none"), until: IsoDate.nullable().default(null) }).parse(req.body);
    const { probabilityPercent, ...rest } = i;
    return reply.code(201).send(await cell.cash.setItem(tenant, req.params.book, principal, { ...rest, probabilityBp: Math.round(probabilityPercent * 100) }));
  });
  app.post<TBI>(`${base}/forecast/items/:id/realise`, async (req) => {
    const { tenant, principal } = await who(req, "cash.manage");
    return cell.cash.realise(tenant, req.params.book, principal, req.params.id, z.object({ journalId: Id }).parse(req.body).journalId);
  });
  app.post<TBI>(`${base}/forecast/items/:id/remove`, async (req) => {
    const { tenant, principal } = await who(req, "cash.manage");
    return cell.cash.removeItem(tenant, req.params.book, principal, req.params.id, z.object({ reason: Text }).parse(req.body).reason);
  });
  app.get<TB>(`${base}/forecast/recurring-proposals`, async (req) => {
    const { tenant, principal } = await who(req, "read");
    return cell.cash.recurringProposals(tenant, req.params.book, principal, z.object({ asOf: IsoDate.optional() }).parse(req.query).asOf ?? today());
  });
  app.post<TBI>(`${base}/forecast/recurring-proposals/:id/accept`, async (req, reply) => {
    const { tenant, principal } = await who(req, "cash.manage");
    const i = z.object({ owner: z.string().trim().min(2).max(200).optional(), until: IsoDate.nullable().default(null),
      probabilityPercent: z.number().min(1).max(100).default(100) }).parse(req.body ?? {});
    return reply.code(201).send(await cell.cash.acceptRecurringProposal(tenant, req.params.book, principal, Id.parse(req.params.id),
      { owner: i.owner, until: i.until, probabilityBp: Math.round(i.probabilityPercent * 100) }));
  });
  app.post<TBI>(`${base}/forecast/recurring-proposals/:id/dismiss`, async (req) => {
    const { tenant, principal } = await who(req, "cash.manage");
    return cell.cash.dismissRecurringProposal(tenant, req.params.book, principal, Id.parse(req.params.id), z.object({ reason: Text }).parse(req.body).reason);
  });
}
