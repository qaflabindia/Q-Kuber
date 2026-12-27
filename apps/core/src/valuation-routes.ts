import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { can, type Action, type Member } from "@kuber/identity";
import type { Cell } from "./cell.ts";

type Who = (req: FastifyRequest, action: Action, scope?: { book?: string; allBooks?: boolean }) => Promise<{ tenant: string; principal: string; member: Member }>;
type TB = { Params: { tenant: string; book: string } };
type TBI = { Params: { tenant: string; book: string; id: string } };
type TBR = { Params: { tenant: string; book: string; id: string; runId: string } };
type TBS = { Params: { tenant: string; book: string; id: string; sourceId: string } };

/**
 * Valuation & Risk (AVM-001). Signed routes only. The route checks the role for a fast refusal; the service repeats
 * role, book, premium and separation-of-duties checks inside its transaction, so a direct caller gains nothing.
 */
export function registerValuationRoutes(app: FastifyInstance, cell: Cell, who: Who) {
  const base = "/v1/tenants/:tenant/books/:book/valuations";
  const id = (v: string) => z.uuid().parse(v);
  app.get<TB>(`${base}/access`, async (req) => {
    const { tenant, principal, member } = await who(req, "valuation.read");
    const access = await cell.valuation.access(tenant, req.params.book, principal);
    const may = (a: Action) => access.enabled && can(member.role, a);
    return { ...access, canViewLicence: can(member.role, "members.read"), canPrepare: may("valuation.prepare"),
      canRun: may("valuation.run"), canReview: may("valuation.review"), canApprove: may("valuation.approve"), principal };
  });
  app.get<TB>(base, async (req) => {
    const { tenant, principal } = await who(req, "valuation.read");
    return cell.valuation.list(tenant, req.params.book, principal);
  });
  app.post<TB>(`${base}/engagements`, async (req, reply) => {
    const { tenant, principal } = await who(req, "valuation.prepare");
    return reply.code(201).send(await cell.valuation.create(tenant, req.params.book, principal, req.body));
  });
  app.get<TBI>(`${base}/:id`, async (req) => {
    const { tenant, principal } = await who(req, "valuation.read");
    return cell.valuation.detail(tenant, req.params.book, principal, id(req.params.id));
  });
  app.post<TBI>(`${base}/:id/sources`, async (req, reply) => {
    const { tenant, principal } = await who(req, "valuation.prepare");
    return reply.code(201).send(await cell.valuation.registerSource(tenant, req.params.book, principal, id(req.params.id), req.body));
  });
  app.post<TBS>(`${base}/:id/sources/:sourceId/verify`, async (req, reply) => {
    const { tenant, principal } = await who(req, "valuation.review");
    return reply.code(201).send(await cell.valuation.verifySource(tenant, req.params.book, principal, id(req.params.id), id(req.params.sourceId), req.body));
  });
  app.post<TBI>(`${base}/:id/runs`, async (req, reply) => {
    const { tenant, principal } = await who(req, "valuation.prepare");
    return reply.code(201).send(await cell.valuation.prepareRun(tenant, req.params.book, principal, id(req.params.id), req.body));
  });
  app.post<TBR>(`${base}/:id/runs/:runId/execute`, async (req, reply) => {
    const { tenant, principal } = await who(req, "valuation.run");
    return reply.code(201).send(await cell.valuation.executeRun(tenant, req.params.book, principal, id(req.params.id), id(req.params.runId)));
  });
  app.post<TBR>(`${base}/:id/runs/:runId/reviews`, async (req, reply) => {
    const { tenant, principal } = await who(req, "valuation.review");
    return reply.code(201).send(await cell.valuation.reviewRun(tenant, req.params.book, principal, id(req.params.id), id(req.params.runId), req.body));
  });
  app.post<TBR>(`${base}/:id/runs/:runId/approve`, async (req, reply) => {
    const { tenant, principal } = await who(req, "valuation.approve");
    return reply.code(201).send(await cell.valuation.approveRun(tenant, req.params.book, principal, id(req.params.id), id(req.params.runId), req.body));
  });
  app.get<TBR>(`${base}/:id/runs/:runId/report`, async (req) => {
    const { tenant, principal } = await who(req, "valuation.read");
    return cell.valuation.report(tenant, req.params.book, principal, id(req.params.id), id(req.params.runId));
  });
  app.get<TBI>(`${base}/:id/lineage`, async (req) => {
    const { tenant, principal } = await who(req, "valuation.read");
    return cell.valuation.lineage(tenant, req.params.book, principal, id(req.params.id));
  });
}
