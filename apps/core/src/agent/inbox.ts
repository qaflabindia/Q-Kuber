/**
 * The approval inbox (AGT-19): one place where a person sees what waits for them in a book.
 *
 *   forYou       plans this person may approve now, including the ones Q-Kuber prepared for them (the
 *                identity guard is asked, so the list honours role, amount band, conflicts and, when the
 *                workspace requires a second approver, separation of duties);
 *   notYours     plans waiting for approval that this person may not approve, with the reason;
 *   yours        plans this person prepared or the agent prepared for them that they may not approve
 *                themself (role, band, or a second approver is required): they wait for someone else;
 *   handOffs     hand-offs addressed to the person's role, and those they raised;
 *   memory       what the agent remembers for them and for the book (book proposals to confirm);
 *   tasks        their agent tasks waiting for an answer.
 */
import type { Plan } from "@kuber/ops";
import { can, type Action, type PersonRole } from "@kuber/identity";
import type { Cell } from "../cell.ts";
import { Collaboration, type HandOff, type MemoryItem } from "./collab.ts";

export interface InboxPlan { planId: string; op: string; title: string; summary: string; createdAt: string; preparedBy: string; preparedByAgent: boolean; reason?: string;
  /** For plans this person may approve: the full plan, so the card can show it and take the approval. */
  plan?: Plan }
export interface Inbox {
  forYou: InboxPlan[]; notYours: InboxPlan[]; yours: InboxPlan[];
  handOffs: { toMe: HandOff[]; fromMe: HandOff[] };
  memory: MemoryItem[]; mayConfirmMemory: boolean;
  tasksWaiting: number;
}

const view = (p: Plan, reason?: string): InboxPlan => ({
  planId: p.planId, op: p.op, title: p.title, summary: p.summary, createdAt: p.createdAt, preparedBy: p.requestedBy ?? p.createdBy, preparedByAgent: p.createdBy === "agent:copilot",
  ...(reason ? { reason } : {}),
});

export async function inbox(cell: Cell, tenant: string, book: string, principal: string): Promise<Inbox> {
  const collab = new Collaboration(cell);
  const member = await cell.identity.authorize(tenant, principal, "self", { book });
  const mayRead = await cell.identity.authorize(tenant, principal, "read", { book }).then(() => true, () => false);
  const forYou: InboxPlan[] = [], notYours: InboxPlan[] = [], yours: InboxPlan[] = [];
  if (mayRead) {
    const pending = (await cell.ops.pendingPage(tenant, book, { limit: 50 })).items.filter((p) => p.kind === "write" && p.status === "proposed");
    for (const p of pending) {
      const preparer = p.requestedBy ?? p.createdBy;
      const own = preparer === principal || (await cell.identity.isSamePerson(tenant, preparer, principal));
      try {
        await cell.identity.check({ step: "commit", tenant, book, principal, op: { name: p.op, kind: p.kind, gate: p.gate }, plan: p, probe: true });
        forYou.push({ ...view(p), plan: p });
      } catch (e) {
        const reason = e instanceof Error ? e.message.replace(/^[^:]*denied:\s*/i, "") : "You may not approve this plan.";
        if (own) yours.push(view(p, reason)); else notYours.push(view(p, reason));
      }
    }
  }
  const [handOffs, memory] = await Promise.all([collab.handOffs(tenant, book, principal), collab.memories(tenant, book, principal)]);
  let tasksWaiting = 0;
  try {
    const [row] = await cell.store.tenantTx(tenant, (tx) => tx<{ n: number }[]>`SELECT count(*)::int AS n FROM agent.orchestrator_tasks WHERE tenant_id=${tenant} AND book_id=${book} AND principal=${principal} AND status='waiting'`);
    tasksWaiting = row?.n ?? 0;
  } catch { /* the task table is optional context */ }
  return { forYou, notYours, yours, handOffs, memory, mayConfirmMemory: can(member.role as PersonRole, "plan.approve" as Action), tasksWaiting };
}
