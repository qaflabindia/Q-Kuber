/**
 * Purchasing routes (FIN-PRC-02/04/05), registered by buildServer behind the same signed request authentication.
 * Under /v1/tenants/:tenant/books/:book/purchasing:
 *
 *   GET  /                      every order with its lines' quantities (ordered, cancelled, received, accepted, rejected,
 *                               returned, billed, held, not received, not yet billed), GRNI from the ledger and whether
 *                               the quantities explain it; held invoices; credit notes due
 *   POST /orders                an order { poId?, number, partyId, date, currency, creditDays, lines, freight, freightAccount,
 *                               tolerance, note } (purchasing.manage)
 *   POST /orders/:po/decide     { approved, note } by someone other than its preparer (purchasing.approve)
 *   POST /orders/:po/cancel     { lineNo, qty, reason } unreceived quantity only (purchasing.manage)
 *   POST /returns/:id/credit    { number, date, amount } the supplier's credit note for a debit note (purchasing.manage)
 *
 * Receipts, invoice matches, releases and returns are operations (POST /ops/receive_goods, …).
 */
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { Id, IsoDate, parseAmount } from "@kuber/contracts";
import type { Action, Member } from "@kuber/identity";
import type { Cell } from "./cell.ts";

type Who = (req: FastifyRequest, action: Action, scope?: { book?: string; allBooks?: boolean }) => Promise<{ tenant: string; principal: string; member: Member }>;
type TB = { Params: { tenant: string; book: string } };
const Qty = z.union([z.string(), z.number()]).transform(String).pipe(z.string().regex(/^\d{1,12}(\.\d{1,3})?$/, "a quantity with up to 3 decimals"));
const Price = z.union([z.string(), z.number()]).transform(String).pipe(z.string().regex(/^\d{1,12}(\.\d{1,4})?$/, "a unit price with up to 4 decimals"));
const Paise = z.union([z.string(), z.number()]).transform((v, c) => {
  try { const p = parseAmount(String(v)); if (p < 0n) throw new Error(); return p.toString(); } catch { c.addIssue({ code: "custom", message: `not an amount: ${v}` }); return z.NEVER; }
});
export const OrderBody = z.object({ poId: Id.optional(), number: z.string().trim().min(1).max(60), partyId: Id, date: IsoDate, currency: z.string().regex(/^[A-Z]{3}$/).default("INR"),
  creditDays: z.number().int().min(0).max(365).default(30),
  lines: z.array(z.object({ lineNo: z.number().int().min(1).max(999), itemId: Id.nullable().default(null), description: z.string().trim().min(2).max(300), account: Id.nullable().default(null),
    location: Id.nullable().default(null), qty: Qty, unit: z.string().trim().max(40).default("nos"), price: Price, taxRateBp: z.number().int().min(0).max(5000).default(0),
    varianceAccount: Id.nullable().default(null), requisition: Id.nullable().default(null) })).min(1).max(500),
  freight: Paise.default("0"), freightAccount: Id.nullable().default(null),
  tolerance: z.object({ basis: z.enum(["unit", "line"]).default("unit"), priceBp: z.number().int().min(0).max(10_000).default(0), priceAbs: Paise.default("0"),
    overReceiptBp: z.number().int().min(0).max(10_000).default(0) }).default({ basis: "unit", priceBp: 0, priceAbs: "0", overReceiptBp: 0 }),
  note: z.string().trim().max(1000).nullable().default(null) });

export function registerPurchasingRoutes(app: FastifyInstance, cell: Cell, who: Who) {
  const base = "/v1/tenants/:tenant/books/:book/purchasing";
  app.get<TB>(base, async (req) => {
    const { tenant, principal } = await who(req, "read");
    return cell.purchasing.view(tenant, req.params.book, principal);
  });
  app.post<TB>(`${base}/orders`, async (req, reply) => {
    const { tenant, principal } = await who(req, "purchasing.manage");
    return reply.code(201).send(await cell.purchasing.setOrder(tenant, req.params.book, principal, OrderBody.parse(req.body)));
  });
  app.post<{ Params: { tenant: string; book: string; po: string } }>(`${base}/orders/:po/decide`, async (req) => {
    const { tenant, principal } = await who(req, "purchasing.approve");
    const b = z.object({ approved: z.boolean(), note: z.string().trim().max(1000).default("") }).parse(req.body);
    return cell.purchasing.decideOrder(tenant, req.params.book, principal, req.params.po, b.approved, b.note);
  });
  app.post<{ Params: { tenant: string; book: string; po: string } }>(`${base}/orders/:po/cancel`, async (req) => {
    const { tenant, principal } = await who(req, "purchasing.manage");
    const b = z.object({ lineNo: z.number().int().min(1), qty: Qty, reason: z.string().trim().min(3).max(500) }).parse(req.body);
    return cell.purchasing.cancelLine(tenant, req.params.book, principal, { poId: req.params.po, ...b });
  });
  app.post<{ Params: { tenant: string; book: string; id: string } }>(`${base}/returns/:id/credit`, async (req) => {
    const { tenant, principal } = await who(req, "purchasing.manage");
    const b = z.object({ number: z.string().trim().min(1).max(60), date: IsoDate, amount: Paise }).parse(req.body);
    return cell.purchasing.recordCreditNote(tenant, req.params.book, principal, { returnId: req.params.id, ...b });
  });
}
