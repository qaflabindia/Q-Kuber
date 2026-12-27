import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { Id, IsoDate } from "@kuber/contracts";
import type { Action, Member } from "@kuber/identity";
import { choosePayments } from "@kuber/compute";
import { gatherPayables } from "@kuber/subledger";
import type { Cell } from "./cell.ts";

type Who = (req: FastifyRequest, action: Action, scope?: { book?: string }) => Promise<{ tenant: string; principal: string; member: Member }>;

/**
 * Quantum (Premium): the payment run. A read only: it compares the usual pay order with the best set of bills for the cash
 * free in a bank account. Paying still goes through the payment_proposal operation and a second person's approval.
 */
export function registerQuantumRoutes(app: FastifyInstance, cell: Cell, who: Who, today: () => string) {
  app.get<{ Params: { tenant: string; book: string } }>("/v1/tenants/:tenant/books/:book/quantum/payment-run", async (req) => {
    const book = req.params.book;
    await who(req, "read", { book });
    const { tenant } = await who(req, "quantum.read", { book });
    const q = z.object({ bankAccount: z.string().trim().min(1).max(100).default("BANK").transform((v) => v.toUpperCase()), payOn: IsoDate.optional(),
      dueBy: IsoDate.optional(), limit: z.string().regex(/^\d{1,15}$/).optional(), party: Id.optional() }).parse(req.query);
    const payOn = q.payOn ?? today(), dueBy = q.dueBy ?? payOn;
    const gl = await cell.gl.state(tenant, book);
    const checks: { label: string; ok: boolean; blocking: boolean; detail?: string }[] = [];
    const g = await gatherPayables(cell.subledger, tenant, book, gl, { bankAccount: q.bankAccount, payOn, dueBy }, checks);
    const limit = q.limit === undefined ? null : BigInt(q.limit);
    const budget = limit !== null && limit < g.cash ? limit : g.cash;
    const payable = g.candidates.filter((c) => c.ben.ok);
    const choice = choosePayments(payable.map((c) => ({ id: c.it.itemId, amount: c.free, tier: c.msme ? 0 : c.itc ? 1 : 2 })), budget);
    const usual = new Set(choice.usual), best = new Set(choice.best);
    const supplier = (partyId: string) => g.terms.name(partyId) ?? partyId;
    const text = (xs: [bigint, bigint, bigint]) => ({ msme: xs[0].toString(), itc: xs[1].toString(), other: xs[2].toString(), total: (xs[0] + xs[1] + xs[2]).toString() });
    return {
      bankAccount: q.bankAccount, payOn, dueBy, cash: g.cash.toString(), budget: budget.toString(), proven: choice.proven,
      due: payable.reduce((s, c) => s + c.free, 0n).toString(),
      usual: text(choice.usualByTier), best: text(choice.bestByTier),
      problems: checks.filter((c) => !c.ok).map((c) => `${c.label}${c.detail ? `: ${c.detail}` : ""}`),
      bills: payable.map((c) => ({ itemId: c.it.itemId, supplier: supplier(c.it.partyId), docNo: c.it.docNo, due: c.due, amount: c.free.toString(),
        msme: c.msme, itc: c.itc, usual: usual.has(c.it.itemId), best: best.has(c.it.itemId) })),
      excluded: [...g.excluded.map((e) => ({ itemId: String(e[0]), supplier: String(e[1]), docNo: String(e[2]), amount: String(e[3]), why: String(e[4]) })),
        ...g.candidates.filter((c) => !c.ben.ok).map((c) => ({ itemId: c.it.itemId, supplier: supplier(c.it.partyId), docNo: c.it.docNo ?? "", amount: c.free.toString(), why: c.ben.ok ? "" : c.ben.reason }))],
    };
  });
}
