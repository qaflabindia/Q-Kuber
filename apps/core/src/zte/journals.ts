/**
 * ZTE mandates: the authority a person gives one agent in one book (named accounts, a per-journal limit, a cumulative budget
 * and an expiry). The guard (guard.ts) judges an autonomous agent's postings against it. A person grants it after a fresh
 * passkey step-up and can revoke it at any time; the agent cannot widen it.
 *
 * The journal-posting pilot (10 to 12 Dec 2026) that posted through a separate ZTE route is gone: agents post with their
 * ordinary tools, through the guard. Its evidence stays on `<tenant>/zte/<book>/<requestId>` and is still readable.
 */
import type { TransactionSql } from "postgres";
import { stepUpFresh } from "@kuber/auth";
import { uuid, type EventData } from "@kuber/contracts";
import { ZteMandateRequest, zteEnabled, zteMandateStream, ZTE_JOURNAL_POLICY_VERSION } from "@kuber/contracts/zte";
import { AccessDenied, IdentityError } from "@kuber/identity";
import type { BookState } from "@kuber/gl";
import type { Cell } from "../cell.ts";

type CellPort = Pick<Cell, "identity" | "store" | "gl">;
type Who = { tenant: string; principal: string; book: string };

type Mandate = { granted: EventData<"ZteMandateGranted">; used: bigint; revoked: boolean };
async function loadMandate(cell: CellPort, w: Who, mandateId: string, tx?: TransactionSql): Promise<Mandate | null> {
  const events = await cell.store.readStream(w.tenant, zteMandateStream(w.tenant, w.book, mandateId), 0, tx);
  const granted = events.find(e => e.type === "ZteMandateGranted")?.data as EventData<"ZteMandateGranted"> | undefined;
  if (!granted) return null;
  const used = events.filter(e => e.type === "ZteMandateUsed")
    .reduce((n, e) => n + BigInt((e.data as EventData<"ZteMandateUsed">).amountMinor), 0n);
  return { granted, used, revoked: events.some(e => e.type === "ZteMandateRevoked") };
}

/** An account an agent may post to: in the chart, a posting account, open, and not a control account. */
const postable = (s: BookState, accountId: string) => {
  const a = s.accounts.get(accountId);
  return !!a && !a.isGroupAccount && !a.isControl && !s.closed.has(accountId);
};
/** A person gives one agent journal-posting authority in one book. Needs journal.post (checked by the route) and a fresh step-up. */
export async function grantZteMandate(cell: CellPort, w: Who, input: unknown, stepUpAt: number | undefined, now = () => new Date()) {
  if (!zteEnabled(w.tenant)) throw new AccessDenied("ZTE is disabled for this workspace");
  if (w.principal.startsWith("agent:")) throw new AccessDenied("Only a person can grant a ZTE mandate");
  const m = ZteMandateRequest.parse(input);
  if (!stepUpFresh({ principal: w.principal, su: stepUpAt }, now().getTime()))
    throw new IdentityError("step_up_required", "Confirm with your passkey before giving an agent posting authority", 403);
  const state = await cell.gl.state(w.tenant, w.book);
  const bad = m.accounts.filter(a => !postable(state, a));
  if (!state.exists || bad.length) throw new IdentityError("zte_mandate_accounts", `Not a postable non-control account: ${bad.join(", ") || "book"}`, 422);
  const mandateId = uuid();
  const data: EventData<"ZteMandateGranted"> = { mandateId, bookId: w.book, grantee: m.grantee, grantor: w.principal, accounts: m.accounts,
    maxJournalMinor: m.maxJournalMinor, budgetMinor: m.budgetMinor, expiresAt: new Date(now().getTime() + m.hours * 3_600_000).toISOString(),
    policyVersion: ZTE_JOURNAL_POLICY_VERSION };
  await cell.store.tenantTx(w.tenant, async tx => {
    await cell.identity.authorize(w.tenant, w.principal, "journal.post", { book: w.book }, tx);
    await cell.store.append("agent", w.tenant, { streamId: zteMandateStream(w.tenant, w.book, mandateId), expected: 0,
      events: [{ type: "ZteMandateGranted", data }] }, { principal: w.principal }, tx);
  });
  return data;
}

/** Halt: no further journal is accepted under the mandate. Journals already committed stay until reversed. */
export async function revokeZteMandate(cell: CellPort, w: Who, mandateId: string, reason: string) {
  if (!zteEnabled(w.tenant)) throw new AccessDenied("ZTE is disabled for this workspace");
  if (w.principal.startsWith("agent:")) throw new AccessDenied("Only a person can revoke a ZTE mandate");
  return cell.gl.transact(w.tenant, w.book, async b => {           // under the book lock: no post can race the revocation
    const m = await loadMandate(cell, w, mandateId, b.tx);
    if (!m) throw new IdentityError("not_found", "No such mandate", 404);
    if (m.revoked) return { mandateId, revoked: true };
    await cell.identity.authorize(w.tenant, w.principal, "journal.post", { book: w.book }, b.tx);
    await cell.store.append("agent", w.tenant, { streamId: zteMandateStream(w.tenant, w.book, mandateId), expected: "any",
      events: [{ type: "ZteMandateRevoked", data: { mandateId, bookId: w.book, reason, by: w.principal } }] }, { principal: w.principal }, b.tx);
    return { mandateId, revoked: true };
  });
}

/** The mandate and what is left of it, for the grantor, the grantee or anyone who may post in the book. */
export async function zteMandate(cell: CellPort, w: Who, mandateId: string) {
  const m = await loadMandate(cell, w, mandateId);
  if (!m) return null;
  const { budgetMinor } = m.granted;
  return { ...m.granted, usedMinor: m.used.toString(), remainingMinor: (BigInt(budgetMinor) - m.used).toString(), revoked: m.revoked };
}

import { bookStream, verifyChain, type BookTx } from "@kuber/gl";
import type { Plan } from "@kuber/ops";
import { canonical } from "@kuber/contracts";
import type { ZteVerdict } from "./guard.ts";

type Failure = "scope_exceeded" | "budget_exhausted" | "mandate_invalid" | "stale_precondition";
const debit = (j: Plan["journals"][number]) =>
  j.lines.reduce((n, l) => n + (BigInt(l.amount) > 0n ? BigInt(l.amount) : 0n), 0n);

/** Run at proposal time and again inside the book lock, serialized with revocation and other consumers. */
export async function postingCheck(cell: CellPort, w: Who, plan: Plan, id: unknown, b?: BookTx): Promise<Failure | null> {
  const state = b?.state ?? await cell.gl.state(w.tenant, w.book);
  if (plan.bookId !== w.book || plan.basisVersion !== state.version || plan.blocked) return "stale_precondition";
  if (!plan.journals.length) return null;
  if (typeof id !== "string" || !/^[a-f0-9-]{36}$/i.test(id)) return "mandate_invalid";
  const m = await loadMandate(cell, w, id, b?.tx);
  if (!m || m.revoked || m.granted.grantee !== w.principal || m.granted.bookId !== w.book ||
      m.granted.policyVersion !== ZTE_JOURNAL_POLICY_VERSION || Date.parse(m.granted.expiresAt) <= Date.now()) return "mandate_invalid";
  await cell.identity.permit(w.tenant, w.principal, "capture", { book: w.book }, b?.tx);
  await cell.identity.authorize(w.tenant, m.granted.grantor, "journal.post", { book: w.book }, b?.tx);
  let total = m.used;
  for (const j of plan.journals) {
    if (j.lines.some(l => !m.granted.accounts.includes(l.accountId) || !postable(state, l.accountId))) return "scope_exceeded";
    const amount = debit(j);
    if (amount <= 0n || amount > BigInt(m.granted.maxJournalMinor)) return "scope_exceeded";
    total += amount;
  }
  return total > BigInt(m.granted.budgetMinor) ? "budget_exhausted" : null;
}

export function postingFence(cell: CellPort, w: Who, args: Record<string, unknown>, v: ZteVerdict) {
  return async (b: BookTx, plan: Plan) => {
    const reason = await postingCheck(cell, w, plan, args.mandateId, b);
    if (reason || v.decision !== "permit" || !v.expiresAt || Date.parse(v.expiresAt) <= Date.now() ||
        args.planId !== plan.planId || args.hash !== plan.hash) throw new Error(reason ?? "ZTE commit binding expired or changed");
    const version = b.version, head = b.state.lastHash;
    return async () => {
      const events = await cell.store.readStream(w.tenant, bookStream(w.tenant, w.book), version, b.tx);
      const journals = events.filter(e => e.type === "JournalPosted");
      if (verifyChain(events, head) !== null || journals.length !== plan.journals.length) throw new Error("ZTE journal chain mismatch");
      for (const [index, j] of plan.journals.entries()) {
        const actual = journals[index]!.data as EventData<"JournalPosted">;
        const lines = (xs: typeof j.lines | typeof actual.lines) =>
          canonical(xs.map(l => [l.accountId, l.amount, l.dimensions ?? {}]));
        if (actual.journalId !== j.journalId || actual.txnDate !== j.txnDate || actual.narration !== j.narration ||
            actual.voucherType !== j.voucherType || lines(actual.lines) !== lines(j.lines) ||
            actual.lines.reduce((sum,l) => sum + BigInt(l.amount), 0n) !== 0n) throw new Error("ZTE journal content mismatch");
        const mandateId = String(args.mandateId);
        await cell.store.append("agent", w.tenant, { streamId: zteMandateStream(w.tenant, w.book, mandateId), expected: "any",
          events: [{ type: "ZteMandateUsed", data: { mandateId, bookId: w.book, requestId: v.requestId,
            journalId: j.journalId, amountMinor: debit(j).toString() } }] }, { principal: w.principal }, b.tx);
      }
    };
  };
}
