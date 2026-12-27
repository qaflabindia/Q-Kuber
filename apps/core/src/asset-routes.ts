/**
 * Fixed asset routes (FIN-FA-01/02), registered by buildServer behind the same signed request authentication.
 *
 *   Under /v1/tenants/:tenant/books/:book/assets:
 *   GET  /?asOf=YYYY-MM-DD             the register: every asset with its amounts from the ledger, tied to the GL
 *   GET  /movement?from=&to=           opening, additions, capitalised, depreciation, impairment, disposals, closing
 *   POST /                             register an asset or a component (assets.manage)
 *   POST /:id/transfer                 { on, custodian, location, reason } (assets.manage)
 *   GET  /tax?year=2026                Income-tax block schedule of a tax year (April to March), frozen once closed (FIN-FA-03)
 *   POST /:id/tax-block                { blockId, taxCost?, additionalEligible, reason }: put an asset in a block (assets.manage)
 *
 * Tax blocks, closing a tax year and deferred tax are operations (define_tax_block, close_tax_year, provide_deferred_tax).
 * Capitalisation, depreciation, impairment, changes in estimate and disposals are operations
 * (POST /ops/capitalise_asset, run_depreciation, impair_asset, change_asset_estimate, dispose_asset).
 */
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { Id, IsoDate, parseAmount } from "@kuber/contracts";
import type { Action, Member } from "@kuber/identity";
import type { Cell } from "./cell.ts";

type Who = (req: FastifyRequest, action: Action, scope?: { book?: string; allBooks?: boolean }) => Promise<{ tenant: string; principal: string; member: Member }>;
type TB = { Params: { tenant: string; book: string } };
type TBI = { Params: { tenant: string; book: string; id: string } };
const Rupees = z.union([z.string(), z.number()]).transform((v, c) => {
  try { const p = parseAmount(String(v)); if (p < 0n) throw new Error(); return p.toString(); }
  catch { c.addIssue({ code: "custom", message: `not an amount: ${v}` }); return z.NEVER; }
});
const Text = (n: number) => z.string().trim().max(n).nullable().default(null).transform((v) => v || null);
export const AssetRegistration = z.object({
  assetId: Id.optional(), name: z.string().trim().min(2).max(200), assetClass: z.string().trim().min(2).max(80), parentId: Id.nullable().default(null),
  custodian: Text(200), location: Text(200), capexRef: Text(100), costAccount: Id.default("PPE"),
  method: z.enum(["slm", "wdv"]).default("slm"), usefulLifeMonths: z.number().int().positive().max(1200), residualValue: Rupees.default("0"),
  wdvRatePercent: z.number().positive().max(100).optional(),
});

export function registerAssetRoutes(app: FastifyInstance, cell: Cell, who: Who) {
  const base = "/v1/tenants/:tenant/books/:book/assets";
  app.get<TB>(base, async (req) => {
    const { tenant, principal } = await who(req, "read");
    const q = z.object({ asOf: IsoDate.optional() }).parse(req.query);
    return cell.assets.view(tenant, req.params.book, principal, q.asOf ?? new Date().toISOString().slice(0, 10));
  });
  app.get<TB>(`${base}/movement`, async (req) => {
    const { tenant, principal } = await who(req, "read");
    const q = z.object({ from: IsoDate, to: IsoDate }).refine((x) => x.from <= x.to, { message: "from is on or before to" }).parse(req.query);
    return cell.assets.movement(tenant, req.params.book, principal, q.from, q.to);
  });
  app.post<TB>(base, async (req, reply) => {
    const { tenant, principal } = await who(req, "assets.manage");
    const { wdvRatePercent, ...i } = AssetRegistration.parse(req.body);
    return reply.code(201).send(await cell.assets.register(tenant, req.params.book, principal, { ...i, wdvRateBp: wdvRatePercent ? Math.round(wdvRatePercent * 100) : null }));
  });
  app.get<TB>(`${base}/tax`, async (req) => {
    const { tenant, principal } = await who(req, "read");
    const today = new Date().toISOString().slice(0, 10), m = Number(today.slice(5, 7)), y = Number(today.slice(0, 4));
    const q = z.object({ year: z.coerce.number().int().min(1990).max(2200).optional() }).parse(req.query);
    return cell.assets.taxSchedule(tenant, req.params.book, principal, q.year ?? (m >= 4 ? y : y - 1));
  });
  app.post<TBI>(`${base}/:id/tax-block`, async (req) => {
    const { tenant, principal } = await who(req, "assets.manage");
    const i = z.object({ blockId: Id, taxCost: Rupees.nullable().default(null), additionalEligible: z.boolean().default(false), reason: z.string().trim().min(3).max(500) }).parse(req.body);
    return cell.assets.assignBlock(tenant, req.params.book, principal, { assetId: req.params.id, ...i });
  });
  app.post<TBI>(`${base}/:id/transfer`, async (req) => {
    const { tenant, principal } = await who(req, "assets.manage");
    const i = z.object({ on: IsoDate, custodian: Text(200), location: Text(200), reason: z.string().trim().min(3).max(500) }).parse(req.body);
    return cell.assets.transfer(tenant, req.params.book, principal, req.params.id, i);
  });
}
