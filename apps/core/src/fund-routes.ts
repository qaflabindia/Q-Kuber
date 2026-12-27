/**
 * Fund accounting routes (FIN-FUND-01..03), registered by buildServer behind the same signed request authentication.
 * Under /v1/tenants/:tenant/books/:book/funds:
 *
 *   GET  /?from=&to=                     every fund's opening, income, expenditure, corpus, transfers and closing balance,
 *                                        totals by kind, the tie to the ledger, breaches, the fund register, receipts and
 *                                        the transfers and grant recognitions of the period
 *   POST /                               { fundId, name, kind, purpose, donor, startDate, endDate, closedOn, allowedBanks } (funds.manage)
 *   POST /receipts                       { journalId, donorName, donorPartyId, pan, address, amount, mode, fundId, date, section80G }
 *   POST /receipts/:receiptId/cancel     { reason }
 *
 * Grant recognition and transfers between funds are operations (POST /ops/recognise_grant, /ops/transfer_between_funds).
 */
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { Id, IsoDate, parseAmount } from "@kuber/contracts";
import type { Action, Member } from "@kuber/identity";
import type { Cell } from "./cell.ts";

type Who = (req: FastifyRequest, action: Action, scope?: { book?: string; allBooks?: boolean }) => Promise<{ tenant: string; principal: string; member: Member }>;
type TB = { Params: { tenant: string; book: string } };
const Paise = z.union([z.string(), z.number()]).transform((v, c) => {
  try { const p = parseAmount(String(v)); if (p <= 0n) throw new Error(); return p.toString(); } catch { c.addIssue({ code: "custom", message: `not a positive amount: ${v}` }); return z.NEVER; }
});

export function registerFundRoutes(app: FastifyInstance, cell: Cell, who: Who) {
  const base = "/v1/tenants/:tenant/books/:book/funds";
  const today = () => new Date().toISOString().slice(0, 10);
  app.get<TB>(base, async (req) => {
    const { tenant, principal } = await who(req, "read");
    const q = z.object({ from: IsoDate.optional(), to: IsoDate.optional() }).parse(req.query);
    const to = q.to ?? today(), from = q.from ?? `${to.slice(0, 4)}-01-01`;
    if (from > to) throw Object.assign(new Error("from is after to"), { statusCode: 400 });
    return cell.funds.view(tenant, req.params.book, principal, from, to);
  });
  app.post<TB>(base, async (req, reply) => {
    const { tenant, principal } = await who(req, "funds.manage");
    const f = z.object({ fundId: Id.optional(), name: z.string().trim().min(2).max(200), kind: z.enum(["unrestricted", "restricted", "endowment"]),
      purpose: z.string().trim().max(1000).nullable().default(null), donor: z.string().trim().max(200).nullable().default(null), startDate: IsoDate,
      endDate: IsoDate.nullable().default(null), closedOn: IsoDate.nullable().default(null), allowedBanks: z.array(Id).max(10).default([]) })
      .refine((x) => !x.endDate || x.endDate >= x.startDate, "the period ends after it starts").parse(req.body);
    return reply.code(201).send(await cell.funds.setFund(tenant, req.params.book, principal, f));
  });
  app.post<TB>(`${base}/receipts`, async (req, reply) => {
    const { tenant, principal } = await who(req, "funds.manage");
    const r = z.object({ journalId: Id, donorName: z.string().trim().min(2).max(200), donorPartyId: Id.nullable().default(null), pan: z.string().trim().toUpperCase().nullable().default(null),
      address: z.string().trim().max(500).nullable().default(null), amount: Paise, mode: z.enum(["cash", "cheque", "bank", "upi", "kind"]), fundId: Id.nullable().default(null),
      date: IsoDate, section80G: z.boolean().default(true) }).parse(req.body);
    return reply.code(201).send(await cell.funds.issueReceipt(tenant, req.params.book, principal, r));
  });
  app.post<{ Params: { tenant: string; book: string; receiptId: string } }>(`${base}/receipts/:receiptId/cancel`, async (req) => {
    const { tenant, principal } = await who(req, "funds.manage");
    const { reason } = z.object({ reason: z.string().trim().min(3).max(500) }).parse(req.body);
    await cell.funds.cancelReceipt(tenant, req.params.book, principal, req.params.receiptId, reason);
    return { ok: true };
  });
}
