/**
 * Payables and receivables routes (FIN-AP-01..04, AP-06, FIN-REV-04..06), registered by buildServer behind the same
 * signed request authentication. Under /v1/tenants/:tenant/books/:book/subledger (side = payable | receivable):
 *
 *   GET  /:side?asOf=&party=                 open items, ageing by due date, disputes, notes, duplicates, statement cases
 *   GET  /:side/ledger?party=&from=&to=      posted party ledger with period totals and running balances
 *   POST /:side/disputes                     dispute an item (subledger.manage): { itemId, amount?, reason }
 *   POST /disputes/:id/resolve               { resolution }
 *   POST /:side/notes                        promise to pay, action, reminder (collections.remind), freeze or unfreeze reminders
 *   POST /:side/duplicates                   two similar items reviewed as different documents: { a, b, reason }
 *   POST /:side/statements                   reconcile a party's statement by document: { partyId, asOf, statementBalance, lines }
 *   POST /cases/:id/resolve                  close a statement difference: { resolution }
 *   GET  /batches                            payment batches (approved, exported, released, voided)
 *   POST /batches/:id/export                 the bank file (payments.export); a second export is marked as a re-export
 *   POST /batches/:id/void                   void an unreleased batch: { reason }
 *
 * Payment proposals, releases, receipts, write-offs, recoveries and credit-loss allowances are operations
 * (POST /ops/:op): payment_proposal, release_payments, settle_payments, reject_payments, record_payment_return, allocate_receipt, apply_unapplied, write_off_receivable,
 * record_recovery, provide_ecl; open_items is the same view as a read operation.
 */
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { Id, IsoDate } from "@kuber/contracts";
import type { Action, Member } from "@kuber/identity";
import type { Cell } from "./cell.ts";

type Who = (req: FastifyRequest, action: Action, scope?: { book?: string; allBooks?: boolean }) => Promise<{ tenant: string; principal: string; member: Member }>;
type TB = { Params: { tenant: string; book: string } };
type TBS = { Params: { tenant: string; book: string; side: string } };
type TBI = { Params: { tenant: string; book: string; id: string } };
const Side = z.enum(["payable", "receivable"]);
const Paise = z.string().regex(/^-?\d{1,14}$/, "whole paise");
const Text = z.string().trim().min(3).max(500);

export function registerSubledgerRoutes(app: FastifyInstance, cell: Cell, who: Who) {
  const s = cell.subledger;
  const base = "/v1/tenants/:tenant/books/:book/subledger";
  const scope = (req: { params: { book: string } }) => ({ book: req.params.book });

  app.get<TBS>(`${base}/:side`, async (req) => {
    const { tenant, principal } = await who(req, "read", scope(req));
    const q = z.object({ asOf: IsoDate.optional(), party: Id.optional() }).parse(req.query);
    return s.view(tenant, req.params.book, principal, Side.parse(req.params.side), q.asOf, q.party);
  });
  app.get<TBS>(`${base}/:side/ledger`, async (req) => {
    const { tenant, principal } = await who(req, "read", scope(req));
    const q = z.object({ party: Id, from: IsoDate, to: IsoDate, offset: z.coerce.number().int().nonnegative().default(0) }).parse(req.query);
    return s.partyLedger(tenant, req.params.book, principal, Side.parse(req.params.side), q);
  });
  app.post<TBS>(`${base}/:side/disputes`, async (req, reply) => {
    const { tenant, principal } = await who(req, "subledger.manage", scope(req));
    const i = z.object({ itemId: Id, amount: z.string().regex(/^\d{1,14}$/).optional(), reason: Text }).parse(req.body);
    return reply.code(201).send(await s.dispute(tenant, req.params.book, principal, { side: Side.parse(req.params.side), ...i }));
  });
  app.post<TBI>(`${base}/disputes/:id/resolve`, async (req) => {
    const { tenant, principal } = await who(req, "subledger.manage", scope(req));
    return s.resolveDispute(tenant, req.params.book, principal, req.params.id, z.object({ resolution: Text }).parse(req.body).resolution);
  });
  app.post<TBS>(`${base}/:side/notes`, async (req, reply) => {
    const i = z.object({ partyId: Id, itemId: Id.nullish(), kind: z.enum(["promise", "action", "reminder", "freeze_reminders", "unfreeze_reminders"]), note: Text,
      amount: z.string().regex(/^\d{1,14}$/).nullish(), promisedFor: IsoDate.nullish() }).parse(req.body);
    const { tenant, principal } = await who(req, i.kind === "reminder" ? "collections.remind" : "subledger.manage", scope(req));
    return reply.code(201).send(await s.note(tenant, req.params.book, principal, { side: Side.parse(req.params.side), ...i }));
  });
  app.post<TBS>(`${base}/:side/duplicates`, async (req) => {
    const { tenant, principal } = await who(req, "subledger.manage", scope(req));
    const i = z.object({ a: Id, b: Id, reason: Text }).parse(req.body);
    return s.reviewDuplicate(tenant, req.params.book, principal, { side: Side.parse(req.params.side), ...i });
  });
  app.post<TBS>(`${base}/:side/statements`, async (req, reply) => {
    const { tenant, principal } = await who(req, "subledger.manage", scope(req));
    const i = z.object({ partyId: Id, asOf: IsoDate, statementBalance: Paise, lines: z.array(z.object({ docNo: z.string().max(100).nullable(), date: IsoDate, amount: Paise,
      kind: z.enum(["invoice", "credit", "payment", "other"]), reference: z.string().max(100).optional() })).max(5000) }).parse(req.body);
    return reply.code(201).send(await s.reconcileStatement(tenant, req.params.book, principal, { side: Side.parse(req.params.side), ...i }));
  });
  app.post<TBI>(`${base}/cases/:id/resolve`, async (req) => {
    const { tenant, principal } = await who(req, "subledger.manage", scope(req));
    return s.resolveCase(tenant, req.params.book, principal, req.params.id, z.object({ resolution: Text }).parse(req.body).resolution);
  });
  app.get<TB>(`${base}/batches`, async (req) => {
    const { tenant, principal } = await who(req, "read", scope(req));
    return s.batches(tenant, req.params.book, principal);
  });
  app.post<TBI>(`${base}/batches/:id/export`, async (req) => {
    const { tenant, principal } = await who(req, "payments.export", scope(req));
    return s.exportBatch(tenant, req.params.book, principal, req.params.id);
  });
  // FIN-AP-05: submission, an unknown outcome and the inquiry that resolves it (treasury roles: payments.export).
  app.post<TBI>(`${base}/batches/:id/submit`, async (req) => {
    const { tenant, principal } = await who(req, "payments.export", scope(req));
    const i = z.object({ channel: z.enum(["bank_portal", "host_to_host", "api"]).default("bank_portal"), submissionRef: z.string().trim().min(3).max(100) }).parse(req.body);
    return s.submitBatch(tenant, req.params.book, principal, req.params.id, i);
  });
  app.post<TBI>(`${base}/batches/:id/unknown`, async (req) => {
    const { tenant, principal } = await who(req, "payments.export", scope(req));
    return s.markUnknown(tenant, req.params.book, principal, req.params.id, z.object({ note: Text }).parse(req.body).note);
  });
  app.post<TBI>(`${base}/batches/:id/inquiry`, async (req) => {
    const { tenant, principal } = await who(req, "payments.export", scope(req));
    const i = z.object({ inquiryRef: z.string().trim().min(3).max(200), finding: z.enum(["received", "not_received", "rejected"]),
      bankReference: z.string().trim().max(100).nullable().optional(), note: Text }).parse(req.body);
    return s.inquire(tenant, req.params.book, principal, req.params.id, i);
  });
  app.post<TBI>(`${base}/batches/:id/void`, async (req) => {
    const { tenant, principal } = await who(req, "payments.export", scope(req));
    return s.voidBatch(tenant, req.params.book, principal, req.params.id, z.object({ reason: Text }).parse(req.body).reason);
  });
}
