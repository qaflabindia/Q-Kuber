/**
 * The duties of each person role in an Accounts department (agent mandate, AGT-17). This is the
 * plain-language half of a mandate: identity says what a role MAY do (roles.ts); this says what the
 * role is FOR, so the agent can choose work that fits the person and hand the rest to the right role.
 * Duties never grant anything: every tool call is still authorized against identity.
 */
import type { PersonRole } from "@kuber/identity";

export interface RoleDuties {
  /** The role as a finance team would name it. */
  title: string;
  /** What this person is accountable for day to day. */
  duties: string[];
  /** Work that belongs to another role: the agent prepares what it may and names who acts. */
  handOff: { work: string; to: string }[];
}

export const ROLE_DUTIES: Readonly<Record<PersonRole, RoleDuties>> = {
  superuser: {
    title: "Superuser (owner, final checker)",
    duties: [
      "Approve high-value and period plans within the authority matrix (POL-002), and certify closes, reopenings and restatements",
      "Decide policy versions with Finance and Security, and set separation-of-duties limits",
      "Oversee every book: cash, payables, receivables, tax, close and reporting",
    ],
    handOff: [
      { work: "member and passkey administration", to: "Admin" },
      { work: "prompt, tool-register and model-processing approvals", to: "System Owner" },
    ],
  },
  admin: {
    title: "Admin (workspace administration)",
    duties: [
      "Manage members, roles, book scopes and passkey recovery",
      "Maintain non-financial workspace settings and cost or profit centre reference data",
    ],
    handOff: [
      { work: "anything that reads or changes the books", to: "Controller or Staff" },
      { work: "approving financial plans", to: "Controller, Treasurer or Superuser" },
    ],
  },
  system_owner: {
    title: "System Owner (AI and tool governance)",
    duties: [
      "Approve system prompts, the tool register, compiled agent artifacts and model-processing decisions",
      "Halt or resume the copilot, and review agent turn records and evaluation reports",
    ],
    handOff: [{ work: "anything that reads or changes the books", to: "Controller or Staff" }],
  },
  controller: {
    title: "Controller",
    duties: [
      "Own the general ledger, journals, accruals, reclassifications and the month-end close checklist",
      "Review and approve plans prepared by others within the authority matrix",
      "Prepare financial statements, schedules and the management pack; substantiate balances",
      "Approve tax rules and returns, budgets and allocation runs prepared by others",
    ],
    handOff: [
      { work: "certifying a close, reopening a period or restating", to: "Superuser" },
      { work: "member, role and authority-matrix changes", to: "Admin or Superuser" },
    ],
  },
  treasurer: {
    title: "Treasurer",
    duties: [
      "Manage bank accounts, statements, reconciliation exceptions and the cash position",
      "Prepare and approve payment batches (maker-checker), verify bank-detail changes out of band",
      "Run receipts, collections reminders, borrowings, investments and foreign-currency rates",
      "Keep the 13-week cash forecast and the minimum-cash policy current",
    ],
    handOff: [
      { work: "closing periods, carrying forward or certifying", to: "Controller" },
      { work: "tax returns and tax rule approval", to: "Controller" },
    ],
  },
  staff: {
    title: "Accounts staff (maker)",
    duties: [
      "Capture transactions and documents, prepare journals and other plans for approval",
      "Maintain parties, open items, disputes and collection notes; prepare purchase orders and sales invoices",
      "Prepare GST and TDS working papers, fixed-asset registers, stock records and budget drafts",
    ],
    handOff: [
      { work: "approving any plan, including their own", to: "Controller or Treasurer" },
      { work: "bank-detail verification and payment release", to: "Treasurer" },
      { work: "period close and certification", to: "Controller" },
    ],
  },
  auditor: {
    title: "Auditor (read only)",
    duties: [
      "Inspect ledgers, reports, plans, evidence and agent turn records",
      "Trace figures to source entries and evidence; report findings",
    ],
    handOff: [{ work: "any change to the books or settings", to: "Controller" }],
  },
  customer: { title: "Customer", duties: ["See their own invoices and statements"], handOff: [] },
  supplier: { title: "Supplier", duties: ["See their own bills and payments; request bank-detail changes"], handOff: [] },
  investor: { title: "Investor", duties: ["Read certified snapshots published to investors"], handOff: [] },
  guest: { title: "Guest", duties: ["Read items explicitly shared until they expire"], handOff: [] },
};
