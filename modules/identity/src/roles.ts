/**
 * Roles and permissions (finding F02; role model v2, implementation design 6.3, decided 25 September
 * 2026). Deny by default: an action is allowed only when the member's role lists it.
 *
 * Principals are identifiers recorded in sealed history, so they are never renamed. A principal's
 * prefix is its role or a legacy alias of that role (`owner:laksh` is a Superuser), and the
 * membership row must agree, so a principal cannot claim a role it was not given. New principals
 * use the new prefixes (`superuser:asha`, `staff:pia`).
 *
 *   Internal  superuser (Checker, top authority), admin, system_owner, controller, treasurer,
 *             staff (Maker), auditor
 *   Agent     agent (Maker, `agent:*`), agent_checker (the deterministic policy engine, `agent:policy`)
 *   External  customer, supplier (each bound to one party), investor, guest
 */
import { POLICY_CHECKER, ROLE_ALIASES } from "@kuber/contracts";

export { POLICY_CHECKER };
export const PERSON_ROLES = [
  "superuser", "admin", "system_owner", "controller", "treasurer", "staff", "auditor",
  "customer", "supplier", "investor", "guest",
] as const;
export type PersonRole = (typeof PERSON_ROLES)[number];
export const AGENT_ROLES = ["agent", "agent_checker"] as const;
/** Every role of the model: the people's roles and the two agent roles. */
export const ROLES = [...PERSON_ROLES, ...AGENT_ROLES] as const;
export type Role = (typeof ROLES)[number];

/** External roles see their own records only (party-bound, published or shared items). */
export const EXTERNAL_ROLES: ReadonlySet<Role> = new Set<Role>(["customer", "supplier", "investor", "guest"]);
/** Customer and Supplier memberships are bound to one party of the party master. */
export const PARTY_BOUND_ROLES: ReadonlySet<Role> = new Set<Role>(["customer", "supplier"]);

/**
 * Legacy principal prefixes and the role their memberships were migrated to (role model v2).
 * `approver` principals stay bounded by the POL-002 `approver` band while the matrix is enabled.
 * controller and auditor are unchanged.
 */
export const LEGACY_ALIASES = ROLE_ALIASES as Readonly<Record<string, PersonRole>>;
/** A legacy role name, accepted where a role is given (it stands for the role it maps to). */
export type LegacyRole = "owner" | "approver" | "preparer" | "member";
/** The reason recorded on MemberRoleChanged events written by the role model migration. */
export const ROLE_MODEL_V2_REASON = "role model v2";


export const ACTIONS = [
  "self",                 // own membership, passkeys and sessions (every person)
  "read",                 // reports, ledgers, plans, drafts, evidence
  "book.open", "account.add", "journal.post", "period.lock", "rules.manage",
  "capture",              // statements and chat lines (become drafts; policy decides posting)
  "draft.decide",         // approve or reject a drafted entry
  "journal.ratify",       // ratify or correct an auto-posted entry
  "journal.edit",         // controlled reversal-plus-replacement of a posted transaction
  "plan.prepare",         // simulate a write operation (stored as a proposal)
  "plan.approve",         // commit a policy-gated plan
  "plan.approve.period",  // commit a period operation (close, carry forward, allocate, rebalance)
  "plan.discard",         // withdraw someone else's proposal (anyone may withdraw their own)
  "policy.commit",        // commit a plan or posting an active policy clears for L3/L4 (agent:policy only)
  "copilot",
  "members.read", "members.manage",
  "instance.manage",      // System Owner only, and additionally bound to the deployment's operator list: Q-Kuber's own containers and source
  "code.manage",          // Superuser (tenant) and System Owner (system): isolated coding sandbox, public web research, plugin store (sidecars)
  "centre.manage",        // book-scoped cost/profit-centre reference configuration; no journal effects
  "settings.manage",      // non-financial workspace settings
  "authority.manage",     // separation-of-duties settings, POL-002 amount bands (authority changes)
  // Finance controls:
  "access.review",        // FIN-MDM-05: record dispositions on the periodic access and master-change review
  "conflicts.manage",     // FIN-MDM-04: flag or clear related-party conflicts between members and parties
  "autonomy.manage",      // FIN-OPS-03: halt or resume autonomous posting (kill switch)
  "incident.manage",      // FIN-OPS-02: open, update and close financial incidents
  "account.close",        // close an account, change its statement mapping or mandatory dimensions (FIN-MDM-02)
  "party.manage",         // create a party, change its details, request a bank-detail change (maker, FIN-MDM-03)
  "party.bank.verify",    // record the out-of-band verification of a bank-detail change, or reject it (checker)
  "party.bank.release",   // release a verified bank-detail change: lifts the payment hold (fresh approval)
  // Cash and banks (FIN-CASH-01..03):
  "bank.manage",          // register the book's own bank accounts (sealed numbers) and resolve bank exceptions
  // Payables and receivables (FIN-AP-01..04, AP-06, FIN-REV-04..06):
  "subledger.manage",     // disputes, collection notes, duplicate reviews, party statement reconciliations and their cases
  "collections.remind",   // record a payment reminder sent to a customer (configured authority: treasury and above)
  "payments.export",      // export an approved payment batch to the bank file, or void an unreleased batch
  // GST and TDS (FIN-TAX-01..04):
  "tax.prepare",          // propose tax rules, import GSTR-2B, decide credit eligibility, prepare returns, record acknowledgements
  "tax.approve",          // review tax rules against their source and returns before submission; record a submission
  // Fixed assets (FIN-FA-01/02):
  "assets.manage",        // register fixed assets and record transfers of custodian or location (FIN-FA-01/02)
  // Cash position and forecast (FIN-CASH-04/05):
  "cash.manage",          // restricted cash, credit facilities, forecast assumptions and the minimum-cash policy (Treasurer)
  // Budgets, spending control and cost allocation (FIN-PLAN-01..03, FIN-COST-01, FIN-RPT-03):
  "budget.manage",        // prepare budget, forecast and scenario versions, transfers, allocation rules and runs, covenants, corrective actions
  "budget.approve",       // approve versions, transfers, spending requests and allocation runs prepared by someone else (Controller, Superuser)
  "budget.override",      // authorise spending above a hard budget limit, and ratify emergency spending (Controller, Superuser)
  "spend.request",        // ask to spend against the approved budget: the request reserves the amount until it is decided
  // Stock (FIN-INV-01..03):
  "stock.manage",         // items, units and locations; transfers between locations; recording physical counts
  // Exchange rates (FIN-FX-02/03):
  "fx.rates",             // record exchange rates in the tenant's rates table (manually or from a file)
  "fx.approve",           // approve or reject rates recorded by someone else; set the rates policy (pivots, age, trusted feeds)
  // Fund accounting (FIN-FUND-01..03):
  "funds.manage",         // set up funds and their restrictions; issue and cancel donation receipts
  // Borrowings (FIN-CASH-06):
  "loans.manage",         // loan contracts, rate resets and covenants; closing covenant breach actions (cured or waived)
  // Valuation & Risk, premium (AVM-001); separation of duties is enforced on recorded principals by the module:
  "valuation.read",       // engagements, evidence, results and reports
  "valuation.prepare",    // mandates, source references and frozen run inputs
  "valuation.run",        // execute a frozen run through its validated model
  "quantum.read",         // quantum engines, jobs and results (Premium)
  "quantum.run",          // build and solve a problem; produces estimates and drafts, never a posting
  "valuation.review",     // verify sources and accept or challenge results others produced
  "valuation.approve",    // release a reviewed result others produced; never the preparer or executor
  // Investments (FIN-INS-01):
  "investments.manage",   // instruments and their classification, prices with source and time, custodian reconciliations
  // Purchasing (FIN-PRC-02/04/05):
  "purchasing.manage",    // purchase orders and their tolerances, cancelling unreceived quantity, recording supplier credit notes
  "purchasing.approve",   // approve or reject a purchase order raised by someone else
  // Sales invoicing (FIN-REV-03):
  "sales.manage",         // the seller's GST registration, number series and accounts; recording e-invoice IRNs
  // Legacy migration (FIN-MIG-01..03):
  "migration.manage",     // FIN-MIG-01..03: migration projects, source imports, mapping approval, rehearsal, loads, rollback (Controller/Operations)
  // Reporting to outsiders:
  "snapshot.publish",     // mark a certified snapshot published (or not) to investors
  "share.grant",          // share a certified snapshot or a report with a guest until an expiry
  // AI system accountability (TAGOF):
  "agent.system",         // tool register, prompt and artifact approvals, copilot halt, model-processing approval
  "agent.turns.read",     // agent turn records and evaluation reports
  // Policy lifecycle (F16): two different people approve a policy version before it is relied on.
  "policy.approve.finance",  // Finance sign-off of a registered policy version (Controller, Superuser)
  "policy.approve.security", // Security sign-off of a registered policy version (System Owner, Superuser)
  // External roles (party-bound or item-bound; filtered at the module boundary):
  "portal.customer.read", "portal.customer.query",
  "portal.supplier.read", "portal.supplier.bank_request",
  "investor.read",        // certified snapshots published to investors
  "share.read",           // items explicitly shared with this guest, until expiry
] as const;
export type Action = (typeof ACTIONS)[number];

const EXTERNAL_ACTIONS = new Set<Action>(["portal.customer.read", "portal.customer.query", "portal.supplier.read", "portal.supplier.bank_request",
  "investor.read", "share.read"]);
/** Actions only the policy engine performs. */
const POLICY_ONLY = new Set<Action>(["policy.commit"]);
/** Controller as before role model v2: everything internal except member and settings management and authority changes. */
const CONTROLLER_EXCLUDED = new Set<Action>(["members.manage", "settings.manage", "authority.manage", "agent.system", "policy.approve.security", "instance.manage", "code.manage"]);
/**
 * Instance administration (start, stop and exec on Q-Kuber's containers, reading Q-Kuber's source, proposing changes to
 * Q-Kuber) belongs to the system, not to a tenant: only the System Owner holds it, through the Q-Kuber assistant, and never
 * a tenant's Superuser (separation of duties, 29 Nov 2026).
 */
const SYSTEM_ONLY = new Set<Action>(["instance.manage"]);

/**
 * The instance's system book: opened at startup in each instance-operator workspace, it is where the System Owner lands
 * and works to manage the instance. It holds no business; the System Owner may read only this book (laksh, 9 Dec 2026).
 */
export const SYSTEM_BOOK = "Kuber";

const set = (xs: Action[]) => new Set<Action>(xs);
const PERMISSIONS: Record<Role, ReadonlySet<Action>> = {
  // Everything within its band, including authority changes and agent.system as the ultimate authority.
  superuser: set(ACTIONS.filter((a) => !EXTERNAL_ACTIONS.has(a) && !POLICY_ONLY.has(a) && !SYSTEM_ONLY.has(a))),
  // Members, passkey recovery, non-financial settings. No financial action and no ledger reads.
  admin: set(["self", "members.read", "members.manage", "settings.manage", "centre.manage"]),
  // The system's owner: AI accountability, security sign-off and instance administration through the Q-Kuber assistant.
  // "read" covers only the system book (inScope), never a business's books.
  system_owner: set(["self", "read", "copilot", "agent.system", "agent.turns.read", "policy.approve.security", "instance.manage", "code.manage"]),
  controller: set(ACTIONS.filter((a) => !EXTERNAL_ACTIONS.has(a) && !POLICY_ONLY.has(a) && !CONTROLLER_EXCLUDED.has(a))),
  // Cash and treasury: prepare and approve treasury plans prepared by others; verify bank changes out of band.
  treasurer: set(["self", "read", "capture", "plan.prepare", "plan.approve", "copilot", "party.bank.verify", "bank.manage",
    "subledger.manage", "collections.remind", "payments.export", "cash.manage", "spend.request", "fx.rates", "fx.approve", "loans.manage", "investments.manage", "valuation.read", "valuation.prepare", "valuation.run", "quantum.read", "quantum.run", "purchasing.manage", "sales.manage"]),
  staff: set(["self", "read", "capture", "plan.prepare", "party.manage", "copilot", "subledger.manage", "tax.prepare", "assets.manage",
    "budget.manage", "valuation.read", "valuation.prepare", "valuation.run", "quantum.read", "quantum.run", "spend.request", "stock.manage", "funds.manage", "fx.rates", "purchasing.manage", "sales.manage"]),
  auditor: set(["self", "read", "valuation.read", "quantum.read", "members.read", "agent.turns.read"]),
  agent: set(["capture", "plan.prepare"]),
  agent_checker: set(["policy.commit"]),
  customer: set(["self", "portal.customer.read", "portal.customer.query"]),
  supplier: set(["self", "portal.supplier.read", "portal.supplier.bank_request"]),
  investor: set(["self", "investor.read"]),
  guest: set(["self", "share.read"]),
};

/**
 * FIN-CLS-03/04: operations only a superuser (Checker, top authority) may approve or commit: the
 * certified close, its reopening and a restatement. A controller prepares them.
 */
export const SUPERUSER_OPS: ReadonlySet<string> = new Set(["certify_close", "reopen_period", "restate"]);

/** Operations a treasurer may prepare and approve (payments, reconciliation, rebalance, cash allocation). */
export const TREASURY_OPS: ReadonlySet<string> = new Set(["record", "post", "reconcile", "rebalance", "allocate",
  // FIN-CASH-03: a treasurer may certify a bank reconciliation someone else prepared.
  "bank_reconciliation", "certify_bank_reconciliation",
  // FIN-AP-04, FIN-REV-04: payment proposals and their release, receipt allocation (write-offs stay with a controller).
  "payment_proposal", "release_payments", "allocate_receipt",
  // FIN-AP-05: the payment's bank outcome: settlement from the statement, a rejection, a return.
  "settle_payments", "reject_payments", "record_payment_return", "apply_unapplied", "record_recovery", "open_items",
  // FIN-TAX-03: depositing TDS deducted is a statutory payment.
  "deposit_tds",
  // FIN-CASH-06: borrowings are treasury's: drawdowns, interest, repayments, fees, current maturities, covenant tests.
  "draw_loan", "accrue_loan_interest", "repay_loan", "pay_loan_fee", "reclassify_current_maturities", "test_covenants",
  // FIN-INS-01: treasury investments: purchases, sales, income and fair value.
  "buy_investment", "sell_investment", "record_investment_income", "revalue_investments"]);
/**
 * Operations a person other than their preparer always approves, whatever the amount (maker-checker): a payment batch
 * (FIN-AP-04) and writing off or waiving a receivable (FIN-REV-06). The reason is what the refusal says.
 */
export const MAKER_CHECKER_OPS: ReadonlyMap<string, string> = new Map([["payment_proposal", "a payment batch is approved by a maker-checker pair"],
  ["write_off_receivable", "a receivable write-off or waiver is approved by a maker-checker pair"],
  // FIN-FA-01/02: availability for use, impairment, changes in estimate and disposals are judgements a second person approves.
  ["capitalise_asset", "an asset's availability for use is approved by a maker-checker pair"], ["impair_asset", "an impairment is approved by a maker-checker pair"],
  ["change_asset_estimate", "a change in estimate is approved by a maker-checker pair"], ["dispose_asset", "a disposal is approved by a maker-checker pair"],
  // FIN-FA-03/04: tax blocks and their rates, the closed tax depreciation schedule and deferred tax are approved independently.
  ["define_tax_block", "a tax block and its rate are approved by a maker-checker pair"], ["close_tax_year", "a tax depreciation schedule is approved by a maker-checker pair"],
  ["provide_deferred_tax", "deferred tax is approved by a maker-checker pair"],
  // FIN-INV-03: count differences and write-downs to net realisable value are approved independently.
  ["post_count_variance", "a stock count difference is approved by a maker-checker pair"], ["write_down_stock", "a write-down to net realisable value is approved by a maker-checker pair"],
  ["record_production", "a production run into finished goods is approved by a maker-checker pair"],
  // FIN-FUND-02: moving money between funds and recognising grant income are approved independently.
  ["transfer_between_funds", "a transfer between funds is approved by a maker-checker pair"], ["recognise_grant", "grant income is recognised by a maker-checker pair"],
  // FIN-CASH-06: borrowings are recorded and tested independently of their preparer.
  ["draw_loan", "a loan drawdown is approved by a maker-checker pair"], ["repay_loan", "a loan repayment is approved by a maker-checker pair"],
  ["accrue_loan_interest", "an interest accrual is approved by a maker-checker pair"], ["pay_loan_fee", "a borrowing fee is approved by a maker-checker pair"],
  ["reclassify_current_maturities", "a reclassification of borrowings is approved by a maker-checker pair"], ["test_covenants", "covenant tests are approved by a maker-checker pair"],
  // FIN-INS-01: investment purchases, sales, income and fair value changes are approved independently.
  ["buy_investment", "an investment purchase is approved by a maker-checker pair"], ["sell_investment", "an investment sale is approved by a maker-checker pair"],
  ["record_investment_income", "investment income is approved by a maker-checker pair"], ["revalue_investments", "a revaluation of investments is approved by a maker-checker pair"],
  // FIN-PRC-02/04/05: receipts, invoice matches (and approvals outside tolerance), releases and returns are approved independently.
  ["receive_goods", "a goods receipt is approved by a maker-checker pair"], ["match_supplier_invoice", "a supplier invoice match is approved by a maker-checker pair"],
  ["release_held_invoice", "a held invoice is released by a maker-checker pair"], ["return_goods", "a purchase return is approved by a maker-checker pair"],
  // FIN-REV-03: sales invoices, credit notes and cancellations are approved independently.
  ["issue_sales_invoice", "a sales invoice is approved by a maker-checker pair"], ["issue_credit_note", "a credit note is approved by a maker-checker pair"],
  ["cancel_sales_invoice", "a cancelled sales invoice is approved by a maker-checker pair"]]);
/** Operations whose commit over HTTP is always a signed command (design 16.4), whatever the amount. */
export const ALWAYS_SIGNED_OPS: ReadonlyMap<string, string> = new Map([["certify_bank_reconciliation", "certifying a bank reconciliation"]]);

/** A role of the model (people and agents). */
export const isRole = (r: string): r is Role => (ROLES as readonly string[]).includes(r);
/** A role a person can be invited to or changed to. */
export const isPersonRole = (r: string): r is PersonRole => (PERSON_ROLES as readonly string[]).includes(r);
export const isLegacyAlias = (prefix: string) => Object.prototype.hasOwnProperty.call(LEGACY_ALIASES, prefix);
/** The role a role name or legacy alias stands for (`owner` → `superuser`); unknown names unchanged. */
export const canonicalRole = (r: string): string => (isLegacyAlias(r) ? LEGACY_ALIASES[r]! : r);
/** May `role` (or a legacy alias of it) perform `action`? Deny by default. */
export const can = (role: string, action: Action): boolean => { const r = canonicalRole(role); return isRole(r) && PERMISSIONS[r].has(action); };
/** The principal's prefix exactly as written (`owner` for `owner:laksh`). */
export const prefixOf = (principal: string) => principal.slice(0, Math.max(principal.indexOf(":"), 0));
/**
 * The role a principal stands for: its prefix, or the role a legacy prefix maps to. `agent:policy`
 * is the Agent (Checker); every other `agent:*` is an Agent (Maker).
 */
export const roleOf = (principal: string): string => {
  if (principal === POLICY_CHECKER) return "agent_checker";
  return canonicalRole(prefixOf(principal));
};
/** The invariant on memberships: the principal's prefix is the role or a legacy alias of it. */
export const prefixMatchesRole = (principal: string, role: string) => {
  const p = prefixOf(principal);
  return p === role || (isLegacyAlias(p) && LEGACY_ALIASES[p] === role);
};
/**
 * The denial message: "<prefix> may not <action>". A legacy prefix is named as written (a
 * preparer:* principal is Staff, and "preparer may not plan.approve" says which principal was refused).
 */
export const mayNot = (principal: string, role: string, _action: string) => `${prefixOf(principal) || role} may not ${_action}`;
/** The permission table, for display and table-driven tests. */
export const permissionTable = () => Object.fromEntries(ROLES.map((r) => [r, [...PERMISSIONS[r]]])) as Record<Role, Action[]>;
