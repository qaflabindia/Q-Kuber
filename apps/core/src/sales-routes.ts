/**
 * Sales routes (FIN-REV-03), registered by buildServer behind the same signed request authentication. Under
 * /v1/tenants/:tenant/books/:book/sales:
 *
 *   GET  /?from=&to=             settings, invoices (open, settled, cancelled; IRN status), credit notes, documents pending
 *                                an IRN, the period's GST summary (B2B, B2C large and small, exports, SEZ, credit notes, HSN
 *                                summary, documents issued, tie to the output tax accounts) and gross margin by item
 *   PUT  /settings               { gstin, stateCode, legalName, invoicePrefix, creditNotePrefix, einvoice, receivableAccount,
 *                                revenueAccount, roundOff, hsnDigits } (sales.manage)
 *   POST /documents/:id/irn      { irn, ackNo, ackDate } the e-invoice acknowledgement of an invoice or credit note (sales.manage)
 *
 *   GET  /contracts?asOf=        FIN-REV-01/02 revenue contracts: obligations, what each has earned by the date, billed,
 *                                recognised, and the contract liability or asset
 *   POST /contracts              { contractId, partyId, title, start, end, obligations[], basisNote, ... } (sales.manage)
 *   POST /contracts/:id/approve  { note? } a second person approves the recognition basis (plan.approve)
 *   POST /contracts/:id/evidence { obligationId, milestoneId?, kind, date, evidence } delivery, acceptance or milestone
 *
 * Invoices, credit notes, cancellations and contract revenue are operations (POST /ops/issue_sales_invoice,
 * issue_credit_note, cancel_sales_invoice, recognise_contract_revenue).
 */
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { Id, IsoDate } from "@kuber/contracts";
import type { Action, Member } from "@kuber/identity";
import type { Cell } from "./cell.ts";

type Who = (req: FastifyRequest, action: Action, scope?: { book?: string; allBooks?: boolean }) => Promise<{ tenant: string; principal: string; member: Member }>;
type TB = { Params: { tenant: string; book: string } };
export const SettingsBody = z.object({ gstin: z.string().trim().toUpperCase().regex(/^[0-9]{2}[A-Z0-9]{13}$/, "not a GSTIN").nullable().default(null),
  stateCode: z.string().regex(/^\d{2}$/), legalName: z.string().trim().min(2).max(200), invoicePrefix: z.string().trim().toUpperCase().default("INV"),
  creditNotePrefix: z.string().trim().toUpperCase().default("CN"), einvoice: z.boolean().default(false), receivableAccount: Id.default("DEBTORS"), revenueAccount: Id.default("SALES"),
  roundOff: z.boolean().default(true), hsnDigits: z.union([z.literal(4), z.literal(6)]).default(4) });

const Paise = z.union([z.string(), z.number()]).transform(String).pipe(z.string().regex(/^\d{1,18}$/, "an amount in whole paise"));
export const ContractBody = z.object({ contractId: Id, partyId: Id, title: z.string().trim().min(2).max(200), reference: z.string().trim().max(200).nullable().default(null),
  start: IsoDate, end: IsoDate, creditLimit: Paise.nullable().default(null), billingTerms: z.string().trim().max(1000).nullable().default(null),
  acceptanceTerms: z.string().trim().max(1000).nullable().default(null), basisNote: z.string().trim().min(3).max(1000),
  obligations: z.array(z.object({ obligationId: Id, description: z.string().trim().min(2).max(300), price: Paise, revenueAccount: Id.default("SALESSVC"),
    basis: z.enum(["point_in_time", "straight_line", "milestone"]), start: IsoDate.nullable().default(null), end: IsoDate.nullable().default(null),
    milestones: z.array(z.object({ milestoneId: Id, description: z.string().trim().min(2).max(300), amount: Paise })).max(100).default([]) })).min(1).max(50) });

export function registerSalesRoutes(app: FastifyInstance, cell: Cell, who: Who) {
  const base = "/v1/tenants/:tenant/books/:book/sales";
  app.get<TB>(base, async (req) => {
    const { tenant, principal } = await who(req, "read");
    const today = new Date().toISOString().slice(0, 10);
    const q = z.object({ from: IsoDate.optional(), to: IsoDate.optional() }).parse(req.query);
    const to = q.to ?? today, from = q.from ?? `${to.slice(0, 7)}-01`;
    return cell.sales.view(tenant, req.params.book, principal, from, to);
  });
  app.put<TB>(`${base}/settings`, async (req) => {
    const { tenant, principal } = await who(req, "sales.manage");
    return cell.sales.setSettings(tenant, req.params.book, principal, SettingsBody.parse(req.body));
  });
  app.post<{ Params: { tenant: string; book: string; id: string } }>(`${base}/documents/:id/irn`, async (req) => {
    const { tenant, principal } = await who(req, "sales.manage");
    const b = z.object({ irn: z.string().trim(), ackNo: z.string().trim().min(1).max(40), ackDate: IsoDate }).parse(req.body);
    return cell.sales.recordIrn(tenant, req.params.book, principal, { docId: req.params.id, ...b });
  });
  type TBI = { Params: { tenant: string; book: string; id: string } };
  app.get<TB>(`${base}/contracts`, async (req) => {
    const { tenant, principal } = await who(req, "read");
    const q = z.object({ asOf: IsoDate.optional() }).parse(req.query);
    return cell.sales.contracts(tenant, req.params.book, principal, q.asOf ?? new Date().toISOString().slice(0, 10));
  });
  app.post<TB>(`${base}/contracts`, async (req, reply) => {
    const { tenant, principal } = await who(req, "sales.manage");
    return reply.code(201).send(await cell.sales.defineContract(tenant, req.params.book, principal, ContractBody.parse(req.body)));
  });
  app.post<TBI>(`${base}/contracts/:id/approve`, async (req) => {
    const { tenant, principal } = await who(req, "plan.approve");
    return cell.sales.approveContract(tenant, req.params.book, principal, req.params.id, z.object({ note: z.string().trim().max(1000).nullable().optional() }).parse(req.body ?? {}).note ?? null);
  });
  app.post<TBI>(`${base}/contracts/:id/evidence`, async (req) => {
    const { tenant, principal } = await who(req, "sales.manage");
    const b = z.object({ obligationId: Id, milestoneId: Id.nullable().optional(), kind: z.enum(["delivery", "acceptance", "milestone"]), date: IsoDate,
      evidence: z.string().trim().min(3).max(1000) }).parse(req.body);
    return cell.sales.recordPerformance(tenant, req.params.book, principal, { contractId: req.params.id, ...b, milestoneId: b.milestoneId ?? null });
  });
}
