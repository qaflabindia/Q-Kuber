/**
 * Budgets, spending control, cost allocation and the management pack (FIN-PLAN-01..03, FIN-COST-01, FIN-RPT-03),
 * registered by buildServer behind the same signed request authentication. Under /v1/tenants/:tenant/books/:book:
 *
 *   GET  /budgets?on=                         current budget, its baseline, the latest forecast, control by line, versions,
 *                                             transfers, requests and overdue ratifications
 *   GET  /budgets/versions/:id                one version as a table: a row per account, a column per month, a whole year of actuals beside it
 *   POST /budgets/versions                    { kind, name, fiscalYearFrom, fiscalYearTo, basis, cash, control, dimension, revises, asOf, assumptions }
 *   POST /budgets/versions/:id/lines          { lines: [{ accountId, segment, month, amount, driver, owner }] } (draft only)
 *   POST /budgets/versions/:id/submit
 *   POST /budgets/versions/:id/withdraw       { reason } (budget.manage; the preparer or submitter, before a decision)
 *   POST /budgets/versions/:id/decide         { approved, note } (budget.approve; not the preparer)
 *   POST /budgets/transfers                   { versionId, fromAccountId, fromSegment, toAccountId, toSegment, amount, reason }
 *   POST /budgets/transfers/:id/decide        { approved, note }
 *   POST /budgets/requests                    { accountId, segment, amount, date, description, partyId, override?, emergency? } (spend.request)
 *   POST /budgets/requests/:id/decide         { approved, note }
 *   POST /budgets/requests/:id/ratify         { note } (budget.override)
 *   POST /budgets/requests/:id/close          { reason }: cancel what is left of a commitment
 *   GET  /allocations                         rules and runs
 *   POST /allocations/rules                   { name, sequence, dimension, source, accounts, drivers, basis, active }
 *   POST /allocations/runs                    { dimension, from, to }
 *   POST /allocations/runs/:id/decide         { approved, note }
 *   GET  /profitability?dimension=&from=&to=  contribution and fully allocated margin by segment
 *   POST /covenants                           { name, lender, metricId, comparator, threshold, active }
 *   POST /management-actions                  { title, owner, due, status, ref, note }
 *   GET  /management-pack?from=&to=           the monthly management pack
 *   GET  /analysis                            built forecasts, accuracy exclusions, bridge models and recent bridge runs
 *   POST /forecasts/build                     { name, fiscalYearFrom, fiscalYearTo, asOf, dimension, assumptions, drivers, overlays } (FIN-PLAN-04)
 *   GET  /forecasts/:id/rebuild               rebuild from the frozen snapshot and from the ledger as it stood at the build
 *   GET  /forecasts/accuracy?asOf=&ids=       error by horizon at a date, exclusions and months not yet ended disclosed
 *   POST /forecasts/exclusions                { accountId, month, reason, active }
 *   POST /bridges/models                      { modelId?, name, lines } (FIN-COST-02)
 *   POST /bridges/models/:id/decide           { approved, note } (budget.approve; not the preparer)
 *   POST /bridges/runs                        { modelId, versionId, from, to, quantities }
 *   POST /bridges/runs/:id/explain            { component, lineId, text, evidence }: supported with evidence, otherwise a hypothesis
 */
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { Id, IsoDate } from "@kuber/contracts";
import type { Action, Member } from "@kuber/identity";
import type { Cell } from "./cell.ts";
import { managementPack } from "./management-pack.ts";

type Who = (req: FastifyRequest, action: Action, scope?: { book?: string; allBooks?: boolean }) => Promise<{ tenant: string; principal: string; member: Member }>;
type TB = { Params: { tenant: string; book: string } };
type TBI = { Params: { tenant: string; book: string; id: string } };
const Paise = z.string().regex(/^\d{1,14}$/);
const Text = z.string().trim().min(3).max(1000);
const Note = z.string().trim().max(1000).default("");
const Decision = z.object({ approved: z.boolean(), note: Note });

export function registerPlanningRoutes(app: FastifyInstance, cell: Cell, who: Who) {
  const base = "/v1/tenants/:tenant/books/:book";
  const p = () => cell.planning;
  app.get<TB>(`${base}/budgets`, async (req) => {
    const { tenant, principal } = await who(req, "read");
    return p().view(tenant, req.params.book, principal, z.object({ on: IsoDate.optional() }).parse(req.query).on);
  });
  // One version as a table: account by month for its whole fiscal year, beside a whole year of actuals.
  app.get<TBI>(`${base}/budgets/versions/:id`, async (req) => {
    const { tenant, principal } = await who(req, "read");
    return p().versionTable(tenant, req.params.book, principal, req.params.id);
  });
  app.post<TB>(`${base}/budgets/versions`, async (req, reply) => {
    const { tenant, principal } = await who(req, "budget.manage");
    const i = z.object({ versionId: Id.optional(), kind: z.enum(["budget", "forecast", "scenario"]), name: z.string().trim().min(2).max(200), fiscalYearFrom: IsoDate, fiscalYearTo: IsoDate,
      basis: z.enum(["accrual", "invoiced"]).default("accrual"), cash: z.boolean().default(false), control: z.enum(["hard", "soft", "none"]).optional(), dimension: Id.nullable().default(null),
      revises: Id.nullable().default(null), asOf: IsoDate.nullable().default(null), assumptions: z.string().trim().max(2000).nullable().default(null) }).parse(req.body);
    return reply.code(201).send(await p().createVersion(tenant, req.params.book, principal, { ...i, control: i.control ?? (i.kind === "budget" ? "hard" : "none") }));
  });
  app.post<TBI>(`${base}/budgets/versions/:id/lines`, async (req) => {
    const { tenant, principal } = await who(req, "budget.manage");
    const i = z.object({ lines: z.array(z.object({ accountId: Id, segment: Id.nullable().default(null), month: z.string().regex(/^\d{4}-\d{2}$/), amount: Paise,
      driver: z.string().trim().max(500).nullable().default(null), owner: z.string().trim().min(2).max(200) })).max(20_000) }).parse(req.body);
    return p().setLines(tenant, req.params.book, principal, req.params.id, i.lines);
  });
  app.post<TBI>(`${base}/budgets/versions/:id/submit`, async (req) => {
    const { tenant, principal } = await who(req, "budget.manage");
    return p().submit(tenant, req.params.book, principal, req.params.id);
  });
  app.post<TBI>(`${base}/budgets/versions/:id/withdraw`, async (req) => {
    const { tenant, principal } = await who(req, "budget.manage");
    const i = z.object({ reason: z.string().trim().min(3).max(1000) }).strict().parse(req.body);
    return p().withdraw(tenant, req.params.book, principal, req.params.id, i.reason);
  });
  app.post<TBI>(`${base}/budgets/versions/:id/decide`, async (req) => {
    const { tenant, principal } = await who(req, "budget.approve");
    const i = Decision.parse(req.body);
    return p().decide(tenant, req.params.book, principal, req.params.id, i.approved, i.note);
  });
  app.post<TB>(`${base}/budgets/transfers`, async (req, reply) => {
    const { tenant, principal } = await who(req, "budget.manage");
    const i = z.object({ versionId: Id, fromAccountId: Id, fromSegment: Id.nullable().default(null), toAccountId: Id, toSegment: Id.nullable().default(null), amount: Paise, reason: Text }).parse(req.body);
    return reply.code(201).send({ transferId: await p().requestTransfer(tenant, req.params.book, principal, i) });
  });
  app.post<TBI>(`${base}/budgets/transfers/:id/decide`, async (req) => {
    const { tenant, principal } = await who(req, "budget.approve");
    const i = Decision.parse(req.body);
    return p().decideTransfer(tenant, req.params.book, principal, req.params.id, i.approved, i.note);
  });
  app.post<TB>(`${base}/budgets/requests`, async (req, reply) => {
    const { tenant, principal } = await who(req, "spend.request");
    const i = z.object({ accountId: Id, segment: Id.nullable().default(null), amount: Paise, date: IsoDate, description: Text, partyId: Id.nullable().default(null),
      override: z.object({ reason: Text }).nullable().default(null), emergency: z.object({ reason: Text, ratifyBy: IsoDate }).nullable().default(null) }).parse(req.body);
    return reply.code(201).send(await p().requestSpend(tenant, req.params.book, principal, i));
  });
  app.post<TBI>(`${base}/budgets/requests/:id/decide`, async (req) => {
    const { tenant, principal } = await who(req, "budget.approve");
    const i = Decision.parse(req.body);
    return p().decideSpend(tenant, req.params.book, principal, req.params.id, i.approved, i.note);
  });
  app.post<TBI>(`${base}/budgets/requests/:id/ratify`, async (req) => {
    const { tenant, principal } = await who(req, "budget.override");
    return p().ratify(tenant, req.params.book, principal, req.params.id, z.object({ note: Note }).parse(req.body).note);
  });
  app.post<TBI>(`${base}/budgets/requests/:id/close`, async (req) => {
    const { tenant, principal } = await who(req, "budget.manage");
    return p().closeCommitment(tenant, req.params.book, principal, req.params.id, z.object({ reason: Text }).parse(req.body).reason);
  });
  app.get<TB>(`${base}/allocations`, async (req) => {
    const { tenant, principal } = await who(req, "read");
    return p().allocations(tenant, req.params.book, principal);
  });
  app.post<TB>(`${base}/allocations/rules`, async (req, reply) => {
    const { tenant, principal } = await who(req, "budget.manage");
    const i = z.object({ ruleId: Id.optional(), name: z.string().trim().min(2).max(200), sequence: z.number().int().min(0).max(1000), dimension: Id, source: Id, accounts: z.array(Id).max(500).default([]),
      drivers: z.array(z.object({ segment: Id, quantity: z.string().regex(/^\d+(\.\d{1,6})?$/) })).min(1).max(500), basis: z.string().trim().min(2).max(500), active: z.boolean().default(true) }).parse(req.body);
    return reply.code(201).send(await p().setRule(tenant, req.params.book, principal, i));
  });
  app.post<TB>(`${base}/allocations/runs`, async (req, reply) => {
    const { tenant, principal } = await who(req, "budget.manage");
    const i = z.object({ dimension: Id, from: IsoDate, to: IsoDate }).parse(req.body);
    return reply.code(201).send(await p().prepareRun(tenant, req.params.book, principal, i.dimension, i.from, i.to));
  });
  app.post<TBI>(`${base}/allocations/runs/:id/decide`, async (req) => {
    const { tenant, principal } = await who(req, "budget.approve");
    const i = Decision.parse(req.body);
    return p().decideRun(tenant, req.params.book, principal, req.params.id, i.approved, i.note);
  });
  app.get<TB>(`${base}/profitability`, async (req) => {
    const { tenant, principal } = await who(req, "read");
    const q = z.object({ dimension: Id, from: IsoDate, to: IsoDate }).parse(req.query);
    return p().profitability(tenant, req.params.book, principal, q.dimension, q.from, q.to);
  });
  app.post<TB>(`${base}/covenants`, async (req, reply) => {
    const { tenant, principal } = await who(req, "budget.manage");
    const i = z.object({ covenantId: Id.optional(), name: z.string().trim().min(2).max(200), lender: z.string().trim().min(2).max(200), metricId: Id, comparator: z.enum(["gte", "lte"]),
      threshold: z.string().regex(/^-?\d+(\.\d{1,6})?$/), active: z.boolean().default(true) }).parse(req.body);
    return reply.code(201).send(await p().setCovenant(tenant, req.params.book, principal, i));
  });
  app.post<TB>(`${base}/management-actions`, async (req, reply) => {
    const { tenant, principal } = await who(req, "budget.manage");
    const i = z.object({ actionId: Id.optional(), title: z.string().trim().min(3).max(500), owner: z.string().trim().min(2).max(200), due: IsoDate, status: z.enum(["open", "done", "dropped"]).default("open"),
      ref: z.string().trim().max(500).nullable().default(null), note: z.string().trim().max(2000).nullable().default(null) }).parse(req.body);
    return reply.code(201).send(await p().setAction(tenant, req.params.book, principal, i));
  });
  app.get<TB>(`${base}/analysis`, async (req) => {
    const { tenant, principal } = await who(req, "read");
    return p().bridges(tenant, req.params.book, principal);
  });
  const Month = z.string().regex(/^\d{4}-\d{2}$/);
  app.post<TB>(`${base}/forecasts/build`, async (req, reply) => {
    const { tenant, principal } = await who(req, "budget.manage");
    const i = z.object({ versionId: Id.optional(), name: z.string().trim().min(2).max(200), fiscalYearFrom: IsoDate, fiscalYearTo: IsoDate, asOf: IsoDate, dimension: Id.nullable().default(null),
      assumptions: z.string().trim().max(2000).nullable().default(null),
      drivers: z.array(z.object({ accountId: Id, segment: Id.nullable().default(null), method: z.enum(["run_rate", "growth", "seasonal", "fixed"]).default("run_rate"),
        lookbackMonths: z.number().int().min(1).max(24).default(3), growthPct: z.string().regex(/^-?\d{1,3}(\.\d{1,4})?$/).default("0"), amount: Paise.default("0"),
        owner: z.string().trim().min(2).max(200), note: z.string().trim().max(500).nullable().default(null) })).min(1).max(5000),
      overlays: z.array(z.object({ accountId: Id, segment: Id.nullable().default(null), month: Month, amount: z.string().regex(/^-?\d{1,14}$/), reason: Text, owner: z.string().trim().min(2).max(200) })).max(5000).default([]) }).parse(req.body);
    return reply.code(201).send(await p().buildForecast(tenant, req.params.book, principal, i));
  });
  app.get<TBI>(`${base}/forecasts/:id/rebuild`, async (req) => {
    const { tenant, principal } = await who(req, "read");
    return p().rebuildForecast(tenant, req.params.book, principal, req.params.id);
  });
  app.get<TB>(`${base}/forecasts/accuracy`, async (req) => {
    const { tenant, principal } = await who(req, "read");
    const q = z.object({ asOf: IsoDate, ids: z.string().optional() }).parse(req.query);
    return p().forecastAccuracy(tenant, req.params.book, principal, q.asOf, q.ids ? q.ids.split(",").filter(Boolean) : undefined);
  });
  app.post<TB>(`${base}/forecasts/exclusions`, async (req, reply) => {
    const { tenant, principal } = await who(req, "budget.manage");
    const i = z.object({ exclusionId: Id.optional(), accountId: Id, month: Month.nullable().default(null), reason: Text, active: z.boolean().default(true) }).parse(req.body);
    return reply.code(201).send(await p().setExclusion(tenant, req.params.book, principal, i));
  });
  app.post<TB>(`${base}/bridges/models`, async (req, reply) => {
    const { tenant, principal } = await who(req, "budget.manage");
    const i = z.object({ modelId: Id.optional(), name: z.string().trim().min(2).max(200), lines: z.array(z.object({ lineId: Id, label: z.string().trim().min(1).max(200), kind: z.enum(["revenue", "cost"]),
      accounts: z.array(Id).min(1).max(200), segment: Id.nullable().default(null), family: z.string().trim().max(100).nullable().default(null), unit: z.string().trim().max(40).nullable().default(null),
      inputUnit: z.string().trim().max(40).nullable().default(null) })).min(1).max(500) }).parse(req.body);
    return reply.code(201).send(await p().setBridgeModel(tenant, req.params.book, principal, i));
  });
  app.post<TBI>(`${base}/bridges/models/:id/decide`, async (req) => {
    const { tenant, principal } = await who(req, "budget.approve");
    const i = Decision.parse(req.body);
    return p().decideBridgeModel(tenant, req.params.book, principal, req.params.id, i.approved, i.note);
  });
  const QtyText = z.union([z.string(), z.number()]).transform(String).pipe(z.string().regex(/^\d{1,15}(\.\d{1,4})?$/)).nullable().default(null);
  app.post<TB>(`${base}/bridges/runs`, async (req, reply) => {
    const { tenant, principal } = await who(req, "budget.manage");
    const i = z.object({ modelId: Id, versionId: Id, from: IsoDate, to: IsoDate,
      quantities: z.array(z.object({ lineId: Id, budgetQty: QtyText, actualQty: QtyText, budgetInput: QtyText, actualInput: QtyText })).max(500).default([]) }).parse(req.body);
    return reply.code(201).send(await p().runBridge(tenant, req.params.book, principal, i));
  });
  app.post<TBI>(`${base}/bridges/runs/:id/explain`, async (req, reply) => {
    const { tenant, principal } = await who(req, "budget.manage");
    const i = z.object({ component: z.enum(["volume", "mix", "price", "rate", "efficiency", "other", "unmapped"]), lineId: Id.nullable().default(null), text: z.string().trim().min(3).max(2000),
      evidence: z.string().trim().max(500).nullable().default(null) }).parse(req.body);
    return reply.code(201).send(await p().explainBridge(tenant, req.params.book, principal, { runId: req.params.id, ...i, evidence: i.evidence || null }));
  });
  app.get<TB>(`${base}/management-pack`, async (req) => {
    const { tenant, principal } = await who(req, "read");
    const q = z.object({ from: IsoDate, to: IsoDate }).refine((x) => x.from <= x.to, "the period starts after it ends").parse(req.query);
    return managementPack(cell, tenant, principal, req.params.book, q.from, q.to);
  });
}
