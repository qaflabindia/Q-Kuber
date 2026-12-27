/**
 * ZTE over HTTP: whether a workspace runs ZTE, a person's answer to an escalated action, mandates, and the evidence of the
 * earlier pilots. The guard itself (guard.ts) is not an HTTP route: it sits inside every path an agent acts through.
 */
import type { FastifyInstance, FastifyRequest } from "fastify";
import { stepUpFresh } from "@kuber/auth";
import { type EventData } from "@kuber/contracts";
import { ZTE_GUARD_POLICY_VERSION, ZteEscalationAnswer, agentTurnStream, riskRank, zteEnabled, zteStream } from "@kuber/contracts/zte";
import { AccessDenied, IdentityError, type Action } from "@kuber/identity";
import { ToolRegister, loadRegister } from "../copilot/governance/register.ts";
import type { Cell } from "../cell.ts";
import { zteApprovalExpiry, zteApprovalStream } from "./guard.ts";
import { grantZteMandate, revokeZteMandate, zteMandate } from "./journals.ts";
import { z } from "zod";

type CellPort = Pick<Cell, "identity" | "store" | "gl">;
type Bindings = { tenant: string; principal: string; book: string };

let register: ToolRegister | null = null;
const registerEntry = (tool: string) => (register ??= new ToolRegister(loadRegister())).get(tool);

/**
 * The signed-in person the agent was copiloting for answers an escalated action, in place in the chat (laksh, 13 Dec 2026);
 * for an outside agent with no person, an Admin of the book. They must hold the tool's own permission (plan.approve to commit a plan);
 * an R4 answer needs a fresh passkey step-up. The answer is bound to that exact action and is recorded on the asking turn's
 * GASTI chain (through its turnId) and kept where the guard looks for it.
 */
export async function answerZteEscalation(cell: CellPort, w: Bindings, turnId: string, requestId: string, input: unknown,
  stepUpAt: number | undefined, now = () => new Date()) {
  if (!zteEnabled(w.tenant)) throw new AccessDenied("ZTE is disabled for this workspace");
  if (w.principal.startsWith("agent:") || w.principal.startsWith("system:")) throw new AccessDenied("Only a person can answer a ZTE escalation");
  const answer = ZteEscalationAnswer.parse(input);
  const events = await cell.store.readStream(w.tenant, agentTurnStream(w.tenant, turnId));
  const asked = events.map((e) => e.data as EventData<"ZteDecisionRecorded">)
    .find((d, i) => events[i]!.type === "ZteDecisionRecorded" && d.requestId === requestId && d.decision === "escalate");
  if (!asked || asked.bookId !== w.book || !asked.actionDigest || !asked.tool) throw new IdentityError("not_found", "No such ZTE escalation in this book", 404);
  // The signed-in person the agent was copiloting for answers; for an outside agent acting for no person, an Admin of the book.
  const forPerson = !!asked.onBehalfOf && !asked.onBehalfOf.startsWith("agent:") && !asked.onBehalfOf.startsWith("system:");
  if (forPerson && asked.onBehalfOf !== w.principal) throw new AccessDenied("Only the person the agent acted for can answer this escalation");
  if (!forPerson) await cell.identity.authorize(w.tenant, w.principal, "settings.manage", { book: w.book });
  const permission = (registerEntry(asked.tool)?.permission ?? "plan.approve") as Action;
  await cell.identity.authorize(w.tenant, w.principal, permission, { book: w.book });
  if (answer.approve && riskRank(asked.risk) >= 4 && !stepUpFresh({ principal: w.principal, su: stepUpAt }, now().getTime()))
    throw new IdentityError("step_up_required", "Confirm with your passkey before approving this action", 403);
  if (asked.policyVersion !== ZTE_GUARD_POLICY_VERSION) throw new AccessDenied("The execution policy changed. Request a new decision.");
  const prior = await cell.store.readStream(w.tenant, zteApprovalStream(w.tenant, asked.actionDigest));
  if (prior.some(e => e.type === "ZteEscalationAnswered" && (e.data as EventData<"ZteEscalationAnswered">).requestId === requestId))
    throw new IdentityError("already_answered", "This escalation has already been answered", 409);
  const data: EventData<"ZteEscalationAnswered"> = { requestId, bookId: w.book, turnId, tool: asked.tool, actionDigest: asked.actionDigest,
    approve: answer.approve, by: w.principal, reason: answer.reason, expiresAt: zteApprovalExpiry(now()) };
  await cell.store.tenantTx(w.tenant, (tx) => cell.store.append("agent", w.tenant, { streamId: zteApprovalStream(w.tenant, asked.actionDigest!),
    expected: prior.length, events: [{ type: "ZteEscalationAnswered", data }] }, { principal: w.principal }, tx));
  return data;
}

/** The evidence of one request of the earlier read and journal pilots, digests only, for the principal who made it or the grantor. */
export async function zteEvidence(cell: CellPort, who: Bindings, requestId: string) {
  const events = await cell.store.readStream(who.tenant, zteStream(who.tenant, who.book, requestId));
  const decision = events.find(e => e.type === "ZteDecisionRecorded")?.data as EventData<"ZteDecisionRecorded"> | undefined;
  if (!decision) return null;
  let grantor: string | undefined;
  if (decision.mandateId) {
    const mandate = await cell.store.readStream(who.tenant, `${who.tenant}/zte-mandate/${who.book}/${decision.mandateId}`);
    grantor = (mandate.find(e => e.type === "ZteMandateGranted")?.data as EventData<"ZteMandateGranted"> | undefined)?.grantor;
  }
  if (decision.principal !== who.principal && grantor !== who.principal) return null;
  const outcome = events.find(e => e.type === "ZteOutcomeRecorded");
  const recovery = events.find(e => e.type === "ZteRecoveryRecorded");
  return { decision, outcome: (outcome?.data ?? null) as EventData<"ZteOutcomeRecorded"> | null,
    recovery: (recovery?.data ?? null) as EventData<"ZteRecoveryRecorded"> | null };
}

type Options = {
  cell: CellPort;
  who(req: FastifyRequest, action: "read" | "journal.post"): Promise<{ tenant: string; principal: string }>;
  /** The signed principal, with no role check: an agent is authorised by its grant on the book. */
  signed(req: FastifyRequest): { tenant: string; principal: string };
  /** When the person last confirmed with their passkey (the BFF's `su` claim). */
  stepUpAt?(req: FastifyRequest): number | undefined;
};
const Reason = z.strictObject({ reason: z.string().min(3).max(500) });
const uuidOr404 = (id: string) => { if (!/^[0-9a-f-]{36}$/.test(id)) throw new IdentityError("not_found", "Not found", 404); return id; };

export async function zteRoutes(app: FastifyInstance, opts: Options) {
  const path = "/v1/tenants/:tenant/books/:book/zte";
  type Book = { Params: { tenant: string; book: string } };
  type Id = { Params: { tenant: string; book: string; id: string } };
  app.get<Book>(`${path}/access`, async req => ({ enabled: zteEnabled((await opts.who(req, "read")).tenant) }));

  app.post<{ Params: { tenant: string; book: string; turnId: string; requestId: string } }>(`${path}/escalations/:turnId/:requestId`, { bodyLimit: 4096 }, async req => {
    const person = await opts.who(req, "read");
    return answerZteEscalation(opts.cell, { ...person, book: req.params.book }, uuidOr404(req.params.turnId), uuidOr404(req.params.requestId),
      req.body, opts.stepUpAt?.(req));
  });

  /** A person reads with the read action; an agent (which holds no person role) reads with its grant on the book. */
  const reader = async (req: FastifyRequest<Book>) => {
    const signed = opts.signed(req);
    if (!signed.principal.startsWith("agent:")) return opts.who(req, "read");
    await opts.cell.identity.permit(signed.tenant, signed.principal, "capture", { book: req.params.book });
    return signed;
  };
  app.get<{ Params: { tenant: string; book: string; requestId: string } }>(`${path}/executions/:requestId`, async (req, reply) => {
    const who = await reader(req);
    if (!zteEnabled(who.tenant)) throw new AccessDenied("ZTE is disabled for this workspace");
    if (!/^[0-9a-f-]{36}$/.test(req.params.requestId)) return reply.code(404).send({ error: "not_found" });
    reply.header("cache-control", "no-store");
    return (await zteEvidence(opts.cell, { ...who, book: req.params.book }, req.params.requestId)) ?? reply.code(404).send({ error: "not_found" });
  });

  app.post<Book>(`${path}/mandates`, { bodyLimit: 8192 }, async (req, reply) => {
    const person = await opts.who(req, "journal.post");
    return reply.code(201).send(await grantZteMandate(opts.cell, { ...person, book: req.params.book }, req.body, opts.stepUpAt?.(req)));
  });
  app.get<Id>(`${path}/mandates/:id`, async req => {
    const who = await reader(req);
    if (!zteEnabled(who.tenant)) throw new AccessDenied("ZTE is disabled for this workspace");
    const m = await zteMandate(opts.cell, { ...who, book: req.params.book }, uuidOr404(req.params.id));
    if (!m || (m.grantee !== who.principal && m.grantor !== who.principal)) throw new IdentityError("not_found", "No such mandate", 404);
    return m;
  });
  app.post<Id>(`${path}/mandates/:id/revoke`, async req => {
    const person = await opts.who(req, "journal.post");
    return revokeZteMandate(opts.cell, { ...person, book: req.params.book }, uuidOr404(req.params.id), Reason.parse(req.body).reason);
  });
}
