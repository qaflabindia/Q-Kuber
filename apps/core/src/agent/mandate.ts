/**
 * The agent's mandate (AGT-17, the "conscious layer"): who the agent works for in this task and what
 * that person may do, built from identity at the start of every task segment and re-built on resume.
 *
 *   - It is facts, not authority. Every tool call is still authorized against identity and the tool
 *     register (governance/register.ts); the mandate only lets the agent plan within those limits
 *     instead of discovering them as refusals.
 *   - It filters the tool index: a tool whose permission the person lacks is never offered.
 *   - It names duties and hand-offs, so out-of-mandate work becomes a hand-off to the right role.
 *
 * The rendered text goes into the system prompt ({{mandate}}) and the middleware's `mandate` input.
 */
import { createHash } from "node:crypto";
import { can, prefixOf, ACTIONS, type Action, type PersonRole } from "@kuber/identity";
import type { Cell } from "../cell.ts";
import { attentionCounts } from "../agent-tools.ts";
import { ROLE_DUTIES } from "./duties.ts";

export interface Mandate {
  principal: string;
  displayName: string;
  role: string;
  roleTitle: string;
  book: string;
  /** null: every book in the workspace. */
  books: string[] | null;
  /** Identity actions the person holds (the tool index is filtered by these). */
  actions: Action[];
  instanceOperator: boolean;
  duties: string[];
  handOff: { work: string; to: string }[];
  /** plan.approve authority in this book: "none", "unlimited" or paise as a string (POL-002 matrix). */
  approvalLimit: "none" | "unlimited" | string;
  /** The workspace requires a second approver: the person never approves the plans prepared for them. Absent or false: they approve them. */
  secondApprover?: boolean;
  delegations: { action: string; maxPaise: string; validTo: string }[];
  openWork: { label: string; count: number }[];
  /** The rendered mandate the model reads. */
  text: string;
  /** sha256 of the text: recorded with the task so a resumed segment can tell the mandate changed. */
  hash: string;
}

/** What each action lets the person do, in the words a finance team uses. Unlisted actions are summarised by name. */
const ACTION_WORDS: Partial<Record<Action, string>> = {
  read: "read ledgers, reports, plans and evidence",
  capture: "capture transactions and documents",
  "plan.prepare": "prepare plans (journals, payments, reconciliations and other changes) for approval",
  "plan.approve": "approve plans prepared by others",
  "plan.approve.period": "approve period operations (close, carry forward, allocate, rebalance)",
  "draft.decide": "approve or reject drafted entries",
  "journal.ratify": "ratify automatic postings",
  "journal.edit": "make controlled corrections to posted entries",
  "period.lock": "lock periods",
  "rules.manage": "manage classification rules",
  "party.manage": "maintain parties and request bank-detail changes",
  "party.bank.verify": "verify bank-detail changes out of band",
  "bank.manage": "manage the book's bank accounts and bank exceptions",
  "payments.export": "export approved payment batches",
  "subledger.manage": "manage disputes, collection notes and party reconciliations",
  "tax.prepare": "prepare GST and TDS working papers and returns",
  "tax.approve": "approve tax rules and returns",
  "budget.manage": "prepare budgets, forecasts and allocations",
  "budget.approve": "approve budgets and spending requests",
  "cash.manage": "manage restricted cash, facilities and the cash forecast",
  "loans.manage": "manage borrowings",
  "investments.manage": "manage investments",
  "purchasing.manage": "raise purchase orders",
  "purchasing.approve": "approve purchase orders",
  "sales.manage": "issue sales invoices and credit notes",
  "stock.manage": "maintain stock items, locations and counts",
  "assets.manage": "maintain the fixed-asset register",
  "members.manage": "manage members",
  "settings.manage": "change workspace settings",
  "authority.manage": "change the authority matrix and separation of duties",
  "agent.system": "approve prompts, tools and model processing, and halt the copilot",
  "instance.manage": "operate the Q-Kuber instance and its development workspace",
};

const rupees = (paise: string) => {
  const p = BigInt(paise);
  return `₹${(p / 100n).toLocaleString("en-IN")}${p % 100n ? `.${(p % 100n).toString().padStart(2, "0")}` : ""}`;
};

/** May the person behind this mandate use a tool that needs `permission`? (Upfront filter; identity still decides per call.) */
export function mandateAdmits(m: Pick<Mandate, "actions" | "instanceOperator">, permission: string): boolean {
  if (permission === "instance.manage" && !m.instanceOperator) return false;
  return (m.actions as string[]).includes(permission);
}

export async function buildMandate(cell: Cell, who: { tenant: string; book: string; principal: string }): Promise<Mandate> {
  const member = await cell.identity.member(who.tenant, who.principal);
  if (!member) throw Object.assign(new Error(`${who.principal} is not a member of this workspace`), { statusCode: 403 });
  const role = member.role as PersonRole;
  const duties = ROLE_DUTIES[role] ?? { title: role, duties: [], handOff: [] };
  const actions = (ACTIONS as readonly Action[]).filter((a) => can(role, a));
  const instanceOperator = cell.instanceOperators.some((o) => o.tenant === who.tenant && o.principal === who.principal);

  let approvalLimit: Mandate["approvalLimit"] = "none";
  if (can(role, "plan.approve")) {
    const band = prefixOf(member.principal) === "approver" ? "approver" : role;
    const limit = await cell.store.tenantTx(who.tenant, (tx) => cell.identity.authority.limitOf(tx, who.tenant, "plan.approve", who.book, band)).catch(() => null);
    approvalLimit = limit === null ? "unlimited" : limit.toString();
  }
  const now = new Date().toISOString();
  const delegations = (await cell.identity.authority.delegations(who.tenant, { principal: who.principal }).catch(() => []))
    .filter((d) => d.grantee === who.principal && d.status === "active" && d.current && (d.books === null || d.books.includes(who.book)) && d.validTo >= now.slice(0, 10))
    .map((d) => ({ action: d.action, maxPaise: d.maxPaise, validTo: d.validTo }));

  const openWork: Mandate["openWork"] = [];
  if (can(role, "read")) {
    try {
      const c = await attentionCounts(cell, who.tenant, who.book, member.books === null);
      const add = (label: string, count: number) => { if (count) openWork.push({ label, count }); };
      add("drafts in review", c.drafts); add("drafts awaiting approval", c.awaitingApproval); add("automatic postings to ratify", c.ratifications);
      add("plans waiting for approval", c.plans); add("close tasks overdue", c.closeTasksOverdue);
    } catch { /* open work is context, not a precondition */ }
  }
  try {
    const [row] = await cell.store.tenantTx(who.tenant, (tx) => tx<{ waiting: number; blocked: number }[]>`
      SELECT count(*) FILTER (WHERE status='waiting')::int AS waiting, count(*) FILTER (WHERE status='blocked')::int AS blocked
      FROM agent.orchestrator_tasks WHERE tenant_id=${who.tenant} AND book_id=${who.book} AND principal=${who.principal}`);
    if (row?.waiting) openWork.push({ label: "agent tasks waiting for their answer", count: row.waiting });
    if (row?.blocked) openWork.push({ label: "agent tasks needing attention", count: row.blocked });
  } catch { /* the task table is optional context */ }

  const base = {
    principal: member.principal, displayName: member.displayName || member.principal, role, roleTitle: duties.title,
    book: who.book, books: member.books, actions, instanceOperator, duties: duties.duties, handOff: duties.handOff,
    approvalLimit, secondApprover: (await cell.identity.settings(who.tenant)).requireSecondApprover, delegations, openWork,
  };
  const text = renderMandate(base);
  return { ...base, text, hash: createHash("sha256").update(text).digest("hex") };
}

export function renderMandate(m: Omit<Mandate, "text" | "hash">): string {
  const may = m.actions.filter((a) => a !== "self" && a !== "copilot" && (a !== "instance.manage" || m.instanceOperator))
    .map((a) => ACTION_WORDS[a] ?? a.replaceAll(".", " "));
  const authority = m.approvalLimit === "none"
    ? "They cannot approve plans. Everything you prepare waits for an approver (Controller, Treasurer or Superuser)."
    : m.secondApprover
      ? m.approvalLimit === "unlimited"
        ? "They may approve plans prepared by someone else, with no amount limit in this book. This workspace requires a second approver. They never approve their own plans."
        : `They may approve plans prepared by someone else up to ${rupees(m.approvalLimit)} each in this book (authority matrix, POL-002). Larger plans go to a higher approver. This workspace requires a second approver. They never approve their own plans.`
      : m.approvalLimit === "unlimited"
        ? "They approve the plans you prepare for them themself, with no amount limit in this book (no second approver is needed). Tell them the plan waits for their approval."
        : `They approve the plans you prepare for them themself, up to ${rupees(m.approvalLimit)} each in this book (authority matrix, POL-002; no second approver is needed). Larger plans go to a higher approver. Tell them what waits for their approval.`;
  const lines = [
    "## Your mandate (facts from Q-Kuber identity; binding for this task)",
    `You work for ${m.displayName} (${m.principal}), role ${m.roleTitle}, in book ${m.book}. Books in scope: ${m.books === null ? "every book in the workspace" : m.books.join(", ")}.`,
    `They may: ${may.length ? may.join("; ") : "nothing beyond their own profile"}.`,
    authority,
    ...(m.delegations.length ? [`Delegated authority: ${m.delegations.map((d) => `${d.action} up to ${rupees(d.maxPaise)} until ${d.validTo}`).join("; ")}.`] : []),
    "Their duties:",
    ...m.duties.map((d) => `- ${d}`),
    ...(m.handOff.length ? ["Outside their role (prepare what they may, then hand it off with kuber_hand_off to the role that acts; never attempt it):", ...m.handOff.map((h) => `- ${h.work}: ${h.to}`)] : []),
    `Open work now: ${m.openWork.length ? m.openWork.map((w) => `${w.label} ${w.count}`).join("; ") : "nothing recorded"}.`,
    "Stay inside this mandate. Tools outside it are not offered. A refusal from a tool is final for this task: report it and the role that can act.",
  ];
  return lines.join("\n");
}
