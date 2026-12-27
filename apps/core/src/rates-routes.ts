/**
 * Exchange rates routes (FIN-FX-01..03), registered by buildServer behind the same signed request authentication.
 *
 *   Under /v1/tenants/:tenant/fx:
 *   GET  /rates?base=&quote=&from=&to=&pending=1   the rates table (newest first), the policy and how many await approval
 *   GET  /rates/lookup?from=USD&to=INR&date=&type=  the rate a posting on that date would use, with its provenance
 *   GET  /gaps?from=&to=                           business days, month ends and months with no usable rate, stale pairs (the pairs the books use)
 *   POST /rates                                    { source, rates: [{ date, base, quote, rate, type }] } (fx.rates): wait for approval
 *   POST /rates/import                             { format: "ecb" | "csv", text, source } (fx.rates): wait for approval
 *   POST /rates/approve                            { rateIds } (fx.approve; not the recorder)
 *   POST /rates/:id/reject                         { reason } (fx.approve)
 *   POST /policy                                   { pivots, maxAgeDays, trustedFeeds } (fx.approve)
 *   POST /feeds/ecb                                fetch the ECB reference rates now (fx.approve); approved when ECB is a trusted feed
 *   GET  /books                                    each book's functional currency, reporting currency and its changes
 *
 *   Under /v1/tenants/:tenant/books/:book:
 *   POST /reporting-currency                       { currency, from, reason } (account.close): report in another currency from a date
 */
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { IsoDate } from "@kuber/contracts";
import type { Action, Member } from "@kuber/identity";
import type { Cell } from "./cell.ts";

type Who = (req: FastifyRequest, action: Action, scope?: { book?: string; allBooks?: boolean }) => Promise<{ tenant: string; principal: string; member: Member }>;
type T = { Params: { tenant: string } };
const Ccy = z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/);
const Type = z.enum(["spot", "average", "closing"]);
const Rate = z.object({ date: IsoDate, base: Ccy, quote: Ccy, rate: z.union([z.string(), z.number()]).transform(String), type: Type.default("spot") });

export function registerRatesRoutes(app: FastifyInstance, cell: Cell, who: Who) {
  const base = "/v1/tenants/:tenant/fx";
  const today = () => new Date().toISOString().slice(0, 10);
  app.get<T>(`${base}/rates`, async (req) => {
    const { tenant, principal } = await who(req, "read", { allBooks: true });
    const q = z.object({ base: Ccy.optional(), quote: Ccy.optional(), from: IsoDate.optional(), to: IsoDate.optional(), pending: z.string().optional(), limit: z.coerce.number().int().min(1).max(5000).optional() }).parse(req.query);
    return cell.rates.list(tenant, principal, { ...q, pending: q.pending === "1" || q.pending === "true" });
  });
  app.get<T>(`${base}/rates/lookup`, async (req) => {
    const { tenant, principal } = await who(req, "read", { allBooks: true });
    const q = z.object({ from: Ccy, to: Ccy, date: IsoDate.optional(), type: Type.default("spot") }).parse(req.query);
    const r = await cell.rates.lookup(tenant, principal, q.from, q.to, q.type, q.date ?? today());
    return r ?? { rate: null, message: `no approved ${q.type} rate for ${q.from}/${q.to} on ${q.date ?? today()}` };
  });
  app.get<T>(`${base}/gaps`, async (req) => {
    const { tenant, principal } = await who(req, "read", { allBooks: true });
    const q = z.object({ from: IsoDate.optional(), to: IsoDate.optional() }).parse(req.query);
    const to = q.to ?? today(), from = q.from ?? `${to.slice(0, 7)}-01`;
    if (from > to) throw Object.assign(new Error("from is after to"), { statusCode: 400 });
    const books = await Promise.all((await cell.reporting.bookIds(tenant)).map((b) => cell.gl.state(tenant, b)));
    return cell.rates.gaps(tenant, principal, books, from, to);
  });
  app.post<T>(`${base}/rates`, async (req, reply) => {
    const { tenant, principal } = await who(req, "fx.rates", { allBooks: true });
    const b = z.object({ source: z.string().trim().min(2).max(200), rates: z.array(Rate).min(1).max(5000) }).parse(req.body);
    return reply.code(201).send(await cell.rates.record(tenant, principal, b.rates, b.source));
  });
  app.post<T>(`${base}/rates/import`, async (req, reply) => {
    const { tenant, principal } = await who(req, "fx.rates", { allBooks: true });
    const b = z.object({ format: z.enum(["ecb", "csv"]), text: z.string().min(10).max(5_000_000), source: z.string().trim().min(2).max(200) }).parse(req.body);
    return reply.code(201).send(await cell.rates.importFile(tenant, principal, b.format, b.text, b.source));
  });
  app.post<T>(`${base}/rates/approve`, async (req) => {
    const { tenant, principal } = await who(req, "fx.approve", { allBooks: true });
    const b = z.object({ rateIds: z.array(z.string().min(1)).min(1).max(5000) }).parse(req.body);
    return cell.rates.approve(tenant, principal, b.rateIds);
  });
  app.post<{ Params: { tenant: string; id: string } }>(`${base}/rates/:id/reject`, async (req) => {
    const { tenant, principal } = await who(req, "fx.approve", { allBooks: true });
    const b = z.object({ reason: z.string().trim().min(3).max(500) }).parse(req.body);
    await cell.rates.reject(tenant, principal, req.params.id, b.reason);
    return { rejected: req.params.id };
  });
  app.post<T>(`${base}/policy`, async (req) => {
    const { tenant, principal } = await who(req, "fx.approve", { allBooks: true });
    const b = z.object({ pivots: z.array(Ccy).max(5), maxAgeDays: z.number().int().min(0).max(31), trustedFeeds: z.array(z.string().trim().min(2).max(60)).max(20) }).parse(req.body);
    return cell.rates.setPolicy(tenant, principal, b);
  });
  app.post<T>(`${base}/feeds/ecb`, async (req) => {
    const { tenant } = await who(req, "fx.approve", { allBooks: true });
    return cell.rates.fetchEcb(tenant);
  });
  app.get<T>(`${base}/books`, async (req) => {
    const { tenant } = await who(req, "read", { allBooks: true });
    return Promise.all((await cell.reporting.bookIds(tenant)).map(async (bookId) => {
      const c = (await cell.gl.state(tenant, bookId)).config;
      return { bookId, functionalCurrency: c.functionalCurrency.code, reportingCurrency: c.reportingCurrency ?? c.functionalCurrency.code, changes: c.reportingCurrencyChanges ?? [] };
    }));
  });
  app.post<{ Params: { tenant: string; book: string } }>("/v1/tenants/:tenant/books/:book/reporting-currency", async (req) => {
    const { tenant, principal } = await who(req, "account.close", { book: req.params.book });
    const b = z.object({ currency: Ccy, from: IsoDate, reason: z.string().trim().min(3).max(500) }).parse(req.body);
    await cell.gl.execute(tenant, req.params.book, { kind: "SetReportingCurrency", currency: b.currency, from: b.from, reason: b.reason }, { principal });
    const s = await cell.gl.state(tenant, req.params.book);
    return { reportingCurrency: s.config.reportingCurrency, changes: s.config.reportingCurrencyChanges ?? [] };
  });
}
