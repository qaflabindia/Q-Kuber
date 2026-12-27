/**
 * Investment routes (FIN-INS-01), registered by buildServer behind the same signed request authentication.
 * Under /v1/tenants/:tenant/books/:book/investments:
 *
 *   GET  /?from=&to=        every instrument: holding, remaining lots, cost, fair value adjustment, carrying amount, latest
 *                           price with source, time and staleness, market value; the period's purchases, sales, realised
 *                           gains, dividends, interest and fair value changes; stale prices; custodian reconciliations
 *   POST /                  an instrument { instrumentId?, name, isin, kind, classification, term, holder, custodian, account,
 *                           priceSource, maxPriceAgeDays } (investments.manage)
 *   POST /prices            { prices: [{ instrumentId, date, price, source }] } (investments.manage)
 *   POST /reconcile         { custodian, asOf, holdings: [{ isin | instrumentId, name?, quantity, value? }] } a custodian's
 *                           holding statement against the books (investments.manage)
 *
 * Purchases, sales, income and revaluations are operations (POST /ops/buy_investment, …).
 */
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { Id, IsoDate, parseAmount } from "@kuber/contracts";
import type { Action, Member } from "@kuber/identity";
import type { Cell } from "./cell.ts";

type Who = (req: FastifyRequest, action: Action, scope?: { book?: string; allBooks?: boolean }) => Promise<{ tenant: string; principal: string; member: Member }>;
type TB = { Params: { tenant: string; book: string } };
const Isin = z.string().trim().toUpperCase().pipe(z.string().regex(/^[A-Z]{2}[A-Z0-9]{9}\d$/, "a 12-character ISIN"));
const Qty = z.union([z.string(), z.number()]).transform(String).pipe(z.string().regex(/^\d{1,15}(\.\d{1,4})?$/, "a quantity with up to 4 decimals"));
const Paise = z.union([z.string(), z.number()]).transform((v, c) => {
  try { return parseAmount(String(v)).toString(); } catch { c.addIssue({ code: "custom", message: `not an amount: ${v}` }); return z.NEVER; }
});
export const InstrumentBody = z.object({ instrumentId: Id.optional(), name: z.string().trim().min(2).max(200), isin: Isin.nullable().default(null),
  kind: z.enum(["equity", "mutual_fund", "bond", "debenture", "fixed_deposit", "other"]), classification: z.enum(["fvtpl", "fvoci", "amortised_cost", "cost", "lower_of_cost_fv"]),
  term: z.enum(["non_current", "current"]).default("non_current"), holder: z.string().trim().max(200).nullable().default(null), custodian: z.string().trim().max(200).nullable().default(null),
  account: z.string().trim().max(100).nullable().default(null), priceSource: z.string().trim().max(200).nullable().default(null), maxPriceAgeDays: z.number().int().min(0).max(400).default(7),
  closedOn: IsoDate.nullable().default(null) });

export function registerInvestmentRoutes(app: FastifyInstance, cell: Cell, who: Who) {
  const base = "/v1/tenants/:tenant/books/:book/investments";
  const today = () => new Date().toISOString().slice(0, 10);
  app.get<TB>(base, async (req) => {
    const { tenant, principal } = await who(req, "read");
    const q = z.object({ from: IsoDate.optional(), to: IsoDate.optional() }).parse(req.query);
    const to = q.to ?? today(), from = q.from ?? `${to.slice(0, 4)}-01-01`;
    if (from > to) throw Object.assign(new Error("from is after to"), { statusCode: 400 });
    return cell.investments.view(tenant, req.params.book, principal, from, to);
  });
  app.post<TB>(base, async (req, reply) => {
    const { tenant, principal } = await who(req, "investments.manage");
    return reply.code(201).send(await cell.investments.setInstrument(tenant, req.params.book, principal, InstrumentBody.parse(req.body)));
  });
  app.post<TB>(`${base}/prices`, async (req) => {
    const { tenant, principal } = await who(req, "investments.manage");
    const b = z.object({ prices: z.array(z.object({ instrumentId: Id, date: IsoDate, price: z.union([z.string(), z.number()]).transform(String).pipe(z.string().regex(/^\d{1,12}(\.\d{1,6})?$/, "a price with up to 6 decimals")),
      source: z.string().trim().min(2).max(200) })).min(1).max(2000) }).parse(req.body);
    return cell.investments.recordPrices(tenant, req.params.book, principal, b.prices);
  });
  app.post<TB>(`${base}/reconcile`, async (req) => {
    const { tenant, principal } = await who(req, "investments.manage");
    const b = z.object({ custodian: z.string().trim().min(2).max(200), asOf: IsoDate,
      holdings: z.array(z.object({ instrumentId: Id.nullable().optional(), isin: Isin.nullable().optional(), name: z.string().trim().max(200).optional(), quantity: Qty, value: Paise.nullable().optional() })).max(2000) }).parse(req.body);
    return cell.investments.reconcile(tenant, req.params.book, principal, b);
  });
}
