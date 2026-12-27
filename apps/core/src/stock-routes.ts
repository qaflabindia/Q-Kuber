/**
 * Stock routes (FIN-INV-01..03), registered by buildServer behind the same signed request authentication. Under
 * /v1/tenants/:tenant/books/:book/stock:
 *
 *   GET  /?asOf=                 items with quantity by location and batch, value, provision, the tie to the GL,
 *                                movements that need recosting, counts, write-downs and valuation versions
 *   GET  /movement?from=&to=     quantity and value roll-forward by item
 *   POST /items                  { name, baseUnit, units, method, inventoryAccount, cogsAccount, batchTracked, category } (stock.manage)
 *   POST /locations              { locationId, name, active }
 *   POST /transfers              { itemId, qty, unit, from, to, batch, date, reference }: quantity only, no value, no journal
 *   POST /counts                 { itemId, location, batch, date, countedQty, unit, evidence }: recorded; its difference is
 *                                posted by post_count_variance
 *   POST /boms                   { bomId?, outputItemId, outputQty, effectiveFrom, components [{ itemId, qty }], byProducts
 *                                [{ itemId, qty, nrvPerUnit }], conversionCost, note } amounts in rupees; a new version each save
 *
 * Receipts, issues, returns, count differences, write-downs and recosting are operations (POST /ops/receive_stock,
 * issue_stock, return_stock, post_count_variance, write_down_stock, record_production, revalue_stock).
 */
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { Id, IsoDate, parseAmount } from "@kuber/contracts";
import type { Action, Member } from "@kuber/identity";
import { COGS, INVENTORY } from "@kuber/stock";
import type { Cell } from "./cell.ts";

type Who = (req: FastifyRequest, action: Action, scope?: { book?: string; allBooks?: boolean }) => Promise<{ tenant: string; principal: string; member: Member }>;
type TB = { Params: { tenant: string; book: string } };
const Qty = z.union([z.string(), z.number()]).transform((v) => String(v)).refine((v) => /^\d+(\.\d{1,3})?$/.test(v), "a quantity with up to three decimals");
export const StockItemInput = z.object({ itemId: Id.optional(), name: z.string().trim().min(2).max(200), baseUnit: z.string().trim().min(1).max(40),
  units: z.array(z.object({ unit: z.string().trim().min(1).max(40), factor: z.string().regex(/^\d+(\.\d{1,3})?$/) })).max(20).default([]),
  method: z.enum(["fifo", "wavg"]), inventoryAccount: Id.default(INVENTORY), cogsAccount: Id.default(COGS), batchTracked: z.boolean().default(false),
  category: z.enum(["raw_material", "finished_goods", "stock_in_trade", "stores", "other"]).default("stock_in_trade"), active: z.boolean().default(true) });

export function registerStockRoutes(app: FastifyInstance, cell: Cell, who: Who) {
  const base = "/v1/tenants/:tenant/books/:book/stock";
  const today = () => new Date().toISOString().slice(0, 10);
  app.get<TB>(base, async (req) => {
    const { tenant, principal } = await who(req, "read");
    return cell.stock.view(tenant, req.params.book, principal, z.object({ asOf: IsoDate.optional() }).parse(req.query).asOf ?? today());
  });
  app.get<TB>(`${base}/movement`, async (req) => {
    const { tenant, principal } = await who(req, "read");
    const q = z.object({ from: IsoDate, to: IsoDate }).refine((x) => x.from <= x.to).parse(req.query);
    return cell.stock.movement(tenant, req.params.book, principal, q.from, q.to);
  });
  app.post<TB>(`${base}/items`, async (req, reply) => {
    const { tenant, principal } = await who(req, "stock.manage");
    const i = StockItemInput.parse(req.body);
    return reply.code(201).send(await cell.stock.setItem(tenant, req.params.book, principal, i));
  });
  app.post<TB>(`${base}/locations`, async (req, reply) => {
    const { tenant, principal } = await who(req, "stock.manage");
    const i = z.object({ locationId: Id, name: z.string().trim().min(2).max(200), active: z.boolean().default(true) }).parse(req.body);
    return reply.code(201).send(await cell.stock.setLocation(tenant, req.params.book, principal, i));
  });
  app.post<TB>(`${base}/transfers`, async (req, reply) => {
    const { tenant, principal } = await who(req, "stock.manage");
    const i = z.object({ itemId: Id, qty: Qty, unit: z.string().max(40).nullable().default(null), from: Id, to: Id, batch: Id.nullable().default(null), date: IsoDate,
      reference: z.string().trim().max(500).nullable().default(null) }).parse(req.body);
    return reply.code(201).send({ moveId: await cell.stock.transfer(tenant, req.params.book, principal, i) });
  });
  app.post<TB>(`${base}/counts`, async (req, reply) => {
    const { tenant, principal } = await who(req, "stock.manage");
    const i = z.object({ itemId: Id, location: Id, batch: Id.nullable().default(null), date: IsoDate, countedQty: Qty, unit: z.string().max(40).nullable().default(null),
      evidence: z.string().trim().min(3).max(1000) }).parse(req.body);
    return reply.code(201).send({ countId: await cell.stock.count(tenant, req.params.book, principal, i) });
  });
  const Paise = z.union([z.string(), z.number()]).transform((v, c) => {
    try { const p = parseAmount(String(v)); if (p < 0n) throw new Error(); return p.toString(); } catch { c.addIssue({ code: "custom", message: `not an amount: ${v}` }); return z.NEVER; }
  });
  app.post<TB>(`${base}/boms`, async (req, reply) => {
    const { tenant, principal } = await who(req, "stock.manage");
    const b = z.object({ bomId: Id.optional(), outputItemId: Id, outputQty: Qty, effectiveFrom: IsoDate, components: z.array(z.object({ itemId: Id, qty: Qty })).min(1).max(200),
      byProducts: z.array(z.object({ itemId: Id, qty: Qty, nrvPerUnit: Paise })).max(20).default([]), conversionCost: Paise.default("0"),
      note: z.string().trim().max(1000).nullable().default(null), active: z.boolean().default(true) }).parse(req.body);
    return reply.code(201).send(await cell.stock.setBom(tenant, req.params.book, principal, b));
  });
}
