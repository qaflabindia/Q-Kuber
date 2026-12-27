import { premiumPage } from "@kuber/contracts/edition";
import { FINANCE_MODULES, moduleEnabled, statementTitles, type ModuleId, type OrgType, type OrganisationProfile } from "@kuber/contracts/organisation";

/**
 * The shell's state from the core's answers (plain TypeScript, no SvelteKit imports, so the root
 * test suite exercises it: tests/web-shell.test.ts). A call that failed arrives as null and stays
 * "unavailable": an unanswered control must never read as zero or as "nothing waiting" (F15).
 */
export interface Attention { drafts: number; awaitingApproval: number; ratifications: number; plans: number;
  /** FIN-CLS-01: open close checklist tasks past their deadline (absent from cores before the close module). */
  closeTasksOverdue?: number }

export interface ShellInputs {
  attention: Attention | null;
  /** The saved organisation profile (type and modules), null when none is saved or the call failed: then every built module stays on. */
  organisation?: Pick<OrganisationProfile, "modules"> & { identity: { orgType: OrgType } } | null;
  journals: unknown[] | null;
  verify: { intact: boolean } | null;
  me: { role: string; permissions: string[]; platformOperator?: boolean; languageAdmin?: boolean } | null;
  edition?: { edition: "community" | "premium"; enforced: boolean } | null;
  /** AGT-28: unread notifications for this person in this book; null when the call failed or the core predates them. */
  notifications?: { unread: number } | null;
}

export interface Shell {
  /** Community edition on a server that enforces it: Premium pages are marked in the menu. */
  locked?: boolean;
  /** False when the core did not answer: the rail shows "Counts unavailable", not an empty queue. */
  attentionAvailable: boolean;
  reviewCount: number | null;
  awaitingApproval: number | null;
  confirmCount: number | null;
  pendingPlans: number | null;
  closeOverdue: number | null;
  /** AGT-28: unread notifications; null when unavailable. */
  unreadNotifications?: number | null;
  hasJournals: boolean;
  /** true: chain verified; false: verification found a break; null: the check could not run. */
  intact: boolean | null;
  role: string;
  canSeeMembers: boolean;
  /** settings.manage: AI integrations and every paired device (admin role has it; controller does not). */
  canManageAdmin: boolean;
  /** FIN-MIG: the member may run legacy migrations (Controller, Superuser). */
  canMigrate: boolean;
  /** ORG-04: bound as a platform operator of this deployment (platform console). */
  platformOperator?: boolean;
  /** Runs the deployment: may seed the interface languages. */
  languageAdmin?: boolean;
  /** The member's permissions from the core, or null when the member call failed (navigation then falls back to reading). */
  permissions: string[] | null;
  /** Finance modules switched on in organisation settings; null when no profile is saved (every built module stays on). */
  modules?: ModuleId[] | null;
  orgType?: OrgType | null;
}

export function shellState(r: ShellInputs, sessionRole: string): Shell {
  const a = r.attention;
  return {
    attentionAvailable: a !== null,
    reviewCount: a?.drafts ?? null,
    awaitingApproval: a?.awaitingApproval ?? null,
    confirmCount: a?.ratifications ?? null,
    pendingPlans: a?.plans ?? null,
    closeOverdue: a?.closeTasksOverdue ?? null,
    unreadNotifications: r.notifications ? r.notifications.unread : null,
    hasJournals: (r.journals?.length ?? 0) > 0,
    intact: r.verify ? r.verify.intact : null,
    // From the core's answer for this member (role changes show at once), not the session.
    role: r.me?.role ?? sessionRole,
    canSeeMembers: !!r.me?.permissions.includes("members.read"),
    canManageAdmin: !!r.me?.permissions.includes("settings.manage"),
    canMigrate: !!r.me?.permissions.includes("migration.manage"),
    platformOperator: !!r.me?.platformOperator,
    languageAdmin: !!r.me?.languageAdmin,
    locked: !!r.edition?.enforced && r.edition.edition === "community",
    permissions: r.me ? [...r.me.permissions] : null,
    modules: r.organisation ? [...r.organisation.modules] : null,
    orgType: r.organisation?.identity.orgType ?? null,
  };
}

export interface WaitingItem { href: string; label: string; icon: string; count: number; tone: string }

/** The rail: what is waiting, or "unavailable" when the counts could not be loaded. */
export function waitingRail(sh: Shell): { state: "unavailable" } | { state: "items"; items: WaitingItem[] } {
  if (!sh.attentionAvailable) return { state: "unavailable" };
  const items: WaitingItem[] = [];
  if (sh.pendingPlans) items.push({ href: "/", label: sh.pendingPlans === 1 ? "Plan to approve" : "Plans to approve", icon: "confirm", count: sh.pendingPlans, tone: "brass" });
  if (sh.reviewCount) items.push({ href: "/review", label: "Entries to review", icon: "review", count: sh.reviewCount, tone: sh.awaitingApproval ? "clay" : "brass" });
  if (sh.closeOverdue) items.push({ href: "/close", label: sh.closeOverdue === 1 ? "Close task overdue" : "Close tasks overdue", icon: "alert", count: sh.closeOverdue, tone: "clay" });
  if (sh.confirmCount) items.push({ href: "/confirm", label: "Postings to confirm", icon: "confirm", count: sh.confirmCount, tone: "brass" });
  return { state: "items", items };
}

/** The integrity line at the foot of the rail. */
export const integrityLabel = (intact: boolean | null) =>
  intact === null ? "Ledger check unavailable" : intact ? "Ledger verified" : "Ledger check failed";

/* ---------------------------------------------------------------------------------------------
 * Navigation (role-aware). The menu is a convenience, not a control: the core refuses anything the
 * member may not do, whatever the web shows. It hides what the member cannot use, so a Treasurer is
 * not shown member management and a System owner is not shown the books. When the member call
 * failed, permissions are unknown: the menu offers the reading pages only (never administration),
 * and each page still asks the core.
 * ------------------------------------------------------------------------------------------- */
export interface NavBadge { count: number; tone: "brass" | "clay" }
export interface NavItem {
  href: string; label: string; icon: string;
  /** Path prefixes that make this item current (defaults to href). */
  match?: string[];
  /** Extra words for the command palette. */
  keywords?: string;
  badge?: NavBadge;
  /** Premium work this workspace has not subscribed to. */
  locked?: boolean;
  /** Current only on exactly this path (an overview whose children are menu items of their own). */
  exact?: boolean;
}
export interface NavSection {
  id: string; label: string; items: NavItem[];
  /** The group's own symbol: shown when the rail is collapsed to icons. */
  icon?: string;
  /** Always open and without a heading to fold (the few things used every day). */
  pinned?: boolean;
}

/** When the member's permissions are unknown, the menu assumes reading only. */
const FALLBACK = ["read"];

const badge = (n: number | null, tone: NavBadge["tone"]): NavBadge | undefined => (n ? { count: n, tone } : undefined);

/** Is a finance module on for this shell (organisation settings; no saved profile keeps every built module). */
export const shellModule = (sh: Pick<Shell, "modules">, id: ModuleId) => moduleEnabled(sh.modules ? { modules: sh.modules } : null, id);

/**
 * The menu in groups a person can scan: what they use every day stays open (Workspace, Account); everything
 * else is one folded heading each (Approvals, Transactions, Ledgers, Tax and close, Planning, Financial reports,
 * Modules, Users and access, Agent and automation, Admin settings). The same items as before, only grouped:
 * what a member may see still follows their permissions.
 */
export function navSections(sh: Shell): NavSection[] {
  const perms = new Set(sh.permissions ?? FALLBACK);
  const has = (p: string) => perms.has(p);
  const titles = statementTitles(sh.orgType ?? undefined);
  const centres = shellModule(sh, "cost_accounting") || shellModule(sh, "profitability");
  const reads = has("read");
  const sections: NavSection[] = [
    { id: "workspace", label: "Workspace", icon: "home", pinned: true, items: [
      { href: "/", label: "Canvas", icon: "home", match: [], keywords: "home ask kuber copilot plans approve",
        badge: badge(sh.pendingPlans, "brass") },
      ...(has("plan.prepare") ? [{ href: "/record", label: "Record", icon: "edit", keywords: "new transaction voucher payment receipt contra journal sales purchase invoice bill entry" }] : []),
      ...(reads ? [{ href: "/reports/writer", label: "Report writer", icon: "doc", keywords: "reporting publish register sales purchase subledger cashbook bank book general party ledger GST income tax EPFO ESI PDF Word Markdown HTML" }] : []),
      ...(has("quantum.read") ? [{ href: "/quantum", label: "Quantum · Premium", icon: "spark", keywords: "quantum payment run optimise optimize supplier bills cash msme annealing premium" }] : []),
      ...(has("read") ? [{ href: "/cfo", label: "CFO briefing", icon: "today", keywords: "focus cash exceptions scenarios board group consolidation" }] : []),
    ] },
  ];
  if (reads) {
    sections.push({ id: "approvals", label: "Approvals", icon: "confirm", items: [
      { href: "/inbox", label: "Inbox", icon: "spark", keywords: "approvals plans waiting hand-offs handoff role agent memory remember second person approve notifications alerts",
        badge: badge(sh.unreadNotifications ?? null, "brass") },
      { href: "/review", label: "Review", icon: "review", keywords: "drafts entries approve reject",
        badge: badge(sh.reviewCount, sh.awaitingApproval ? "clay" : "brass") },
      { href: "/confirm", label: "Confirm", icon: "confirm", keywords: "ratify automatic postings", badge: badge(sh.confirmCount, "brass") },
    ] });
    sections.push({ id: "transactions", label: "Transactions", icon: "list", items: [
      { href: "/journals", label: "Day book", icon: "list", keywords: "journals entries vouchers transactions history" },
      { href: "/sales", label: "Sales", icon: "reports", keywords: "sales invoice billing tax invoice gst cgst sgst igst place of supply hsn sac e-invoice irn credit note cancel finished goods stock sold customer gstr-1 b2b b2c export sez lut margin" },
      { href: "/purchasing", label: "Purchasing", icon: "doc", keywords: "purchase order po goods receipt grn grni three way match supplier invoice tolerance price variance held invoice release return debit note credit note over receipt cancel procurement" },
      { href: "/receivables", label: "Receivables", icon: "import", keywords: "customers invoices debtors ageing receipt collection reminder write off bad debt ecl allowance" },
      { href: "/payables", label: "Payables", icon: "send", keywords: "suppliers bills creditors ageing payment batch proposal msme dispute statement" },
      { href: "/bank", label: "Bank", icon: "bank", keywords: "reconciliation cash exceptions contra" },
      { href: "/schedules", label: "Recurring entries", icon: "calendar", keywords: "recurring journal schedule monthly rent retainer accrual prepaid insurance amortise amortize recognition auto reverse" },
      ...(has("capture") ? [{ href: "/import", label: "Import", icon: "paperclip", keywords: "statement upload csv bank file" },
        { href: "/scan", label: "Scan", icon: "upload", keywords: "document photo bill invoice gst scan camera pdf" }] : []),
    ] });
    sections.push({ id: "ledgers", label: "Ledgers", icon: "ledger", items: [
      { href: "/ledger", label: "Ledger", icon: "ledger", keywords: "accounts chart balances" },
      { href: "/accounts", label: "Chart of accounts", icon: "book", keywords: "account master create account group subgroup contra control receivable payable subledger reporting" },
      { href: "/parties", label: "Parties", icon: "members", keywords: "customer vendor supplier master party add register" },
      { href: "/assets", label: "Fixed assets", icon: "panel", keywords: "fixed asset register depreciation cwip capital work in progress capitalise impairment disposal sale ppe" },
      ...(shellModule(sh, "stock") ? [{ href: "/stock", label: "Stock", icon: "home", keywords: "stock inventory item warehouse location batch fifo weighted average count nrv write down grn issue transfer" }] : []),
      ...(shellModule(sh, "fund_accounting") ? [{ href: "/funds", label: "Funds", icon: "scale", keywords: "fund restricted unrestricted endowment corpus grant donor donation receipt 80g fcra designated transfer release ngo trust" }] : []),
      { href: "/loans", label: "Borrowings", icon: "key", keywords: "loan borrowing term loan working capital cash credit overdraft lender bank drawdown repayment emi interest accrual covenant dscr interest cover debt equity breach current maturities rate reset mclr security" },
      { href: "/investments", label: "Investments", icon: "today", keywords: "investment shares equity mutual fund units nav bond debenture fixed deposit isin demat custodian nsdl cdsl cams lot fifo sale gain dividend interest fair value fvtpl fvoci amortised cost price stale" },
      { href: "/fx-rates", label: "Exchange rates", icon: "alert", keywords: "fx foreign currency exchange rate table spot average closing ecb feed approve reporting currency functional usd eur gbp revaluation gaps" },
      ...(has("read") && centres ? [{ href: "/centres", label: "Cost & profit centres", icon: "compass", keywords: "cost centre profit center responsibility allocation" }] : []),
    ] });
    sections.push({ id: "close", label: "Tax & close", icon: "calendar", items: [
      { href: "/tax", label: "Tax", icon: "scale", keywords: "gst tds gstr-2b gstr-3b gstr-1 26q input credit itc challan return rule section 194" },
      { href: "/cash", label: "Cash & forecast", icon: "compass", keywords: "usable cash today forecast liquidity 13 week restricted facility shortfall minimum balance treasury" },
      { href: "/close", label: "Period close", icon: "calendar", keywords: "checklist month end certify lock",
        badge: badge(sh.closeOverdue, "clay") },
      { href: "/incidents", label: "Financial incidents", icon: "alert", keywords: "incident duplicate payment loss containment correction reconciliation register failure error" },
    ] });
    sections.push({ id: "planning", label: "Planning", icon: "compass", items: [
      ...(has("valuation.read") ? [{ href: "/valuations", label: "Valuation & Risk · Premium", icon: "scale", keywords: "premium valuation risk dcf comparables actuarial mandate evidence scenarios" }] : []),
      { href: "/budgets", label: "Budgets", icon: "calendar", keywords: "budget forecast scenario revision commitment purchase order spend request override ratify transfer available control fp&a" },
      { href: "/analysis", label: "Forecasts & variance", icon: "compass", keywords: "forecast driver run rate growth seasonal overlay snapshot rebuild accuracy error horizon mape bias variance bridge price volume mix rate efficiency budget actual explanation hypothesis" },
      { href: "/allocations", label: "Cost allocation", icon: "members", keywords: "allocation cost pool driver segment contribution fully allocated margin profitability overhead" },
    ] });
    sections.push({ id: "reports", label: "Financial reports", icon: "reports", items: [
      { href: "/statements", label: "Statements", icon: "book", keywords: "financial statements kpi metrics" },
      { href: "/reports/profit-and-loss", label: titles.profitAndLoss, icon: "reports", keywords: "profit loss p&l income" },
      { href: "/reports/balance-sheet", label: titles.balanceSheet, icon: "scale", keywords: "financial position assets liabilities equity own owe" },
      { href: "/reports/trial-balance", label: "Trial balance", icon: "list", keywords: "tb debits credits" },
      { href: "/reports/account-groups", label: "Account group report", icon: "ledger", keywords: "reporting subgroup account hierarchy nested groups rollup balance movement" },
      { href: "/reports/consolidation", label: "Combined reporting", icon: "panel", keywords: "group consolidation entity snapshots penultimate parent adjustments lineage reporting only" },
      { href: "/reports/cash-flow", label: "Cash flow", icon: "bank", keywords: "cash flow statement as 3 ind as 7 ias 7 asc 230 operating investing financing" },
      { href: "/reports/fund-flow", label: "Fund flow", icon: "compass", keywords: "fund flow sources applications working capital" },
      { href: "/reports/management-pack", label: "Management pack", icon: "review", keywords: "management pack mis monthly cfo board budget variance headroom covenant capex actions" },
      { href: "/reports/group", label: "Group consolidation", icon: "members", keywords: "group consolidation eliminations nci non-controlling interest intercompany matching dispute subsidiary ownership certified group close run" },
      { href: "/reports/runs", label: "Report runs", icon: "doc", keywords: "report run manifest freeze issue review reissue correction stale replay board pack lender audit statutory" },
    ] });
  }
  // Finance modules switched on that are still being built: one page each says what it will do and which requirement tracks it.
  const planned = FINANCE_MODULES.filter((m) => m.status === "planned" && shellModule(sh, m.id));
  if (reads && planned.length) sections.push({ id: "modules", label: "Modules", icon: "panel", items: planned.map((m) => ({ href: m.paths[0]!, label: m.label, icon: "compass", keywords: `${m.label} ${m.description}`.toLowerCase() })) });

  // Users and access: who may sign in and what they may approve.
  const access: NavItem[] = [];
  if (sh.canSeeMembers) access.push({ href: "/settings/members", label: "Members & access", icon: "members", match: ["/settings/members"], keywords: "users roles invite passkeys recovery devices pair reporting lines separation of duties second approver" });
  if (has("members.read") || has("plan.approve")) access.push({ href: "/settings/authority", label: "Approval limits", icon: "confirm", keywords: "approval authority limits amount bands delegation delegate leave conflicts related party separation of duties doa pol-002 who may approve" });
  if (has("members.read")) access.push({ href: "/settings/access-review", label: "Access review", icon: "review", keywords: "access review dormant removed role change recertification user access periodic sod revoke" });
  if (sh.canSeeMembers) access.push({ href: "/settings/licence", label: "Licence and seats", icon: "key", keywords: "licence license seats plan renewal key expiry subscription users" });
  if (access.length) sections.push({ id: "access", label: "Users & access", icon: "members", items: access });

  // Q-Kuber's own agent and automation controls.
  const agent: NavItem[] = [];
  if (sh.canManageAdmin) agent.push({ href: "/settings/skills", label: "Agent skills", icon: "spark", keywords: "skills approve deny auto agent capability" });
  if (has("agent.system")) agent.push({ href: "/settings/tools", label: "Agent tools", icon: "list", keywords: "tool register tools switch off disable agent governance system owner" });
  if (sh.canManageAdmin) agent.push({ href: "/settings/admin#agent", label: "Agent usage limits", icon: "today", keywords: "agent limits daily model token allowance budget tokens per day rounds without progress stall usage" });
  if (has("settings.manage")) agent.push({ href: "/settings/triggers", label: "Policy triggers", icon: "calendar", keywords: "triggers gst tds pf esi advance tax due date close bank statement reconciliation automatic agent work" });
  if (sh.canManageAdmin) agent.push({ href: "/orchestrator", label: "Orchestrator", icon: "send", keywords: "tasks queued work in progress backlog workers" });
  if (sh.canManageAdmin) agent.push({ href: "/settings/development", label: "Q-Kuber development", icon: "compass", keywords: "component cost centre profit centre development approval harness" });
  if (agent.length) sections.push({ id: "agent", label: "Agent & automation", icon: "spark", items: agent });

  // Admin settings: the workspace itself.
  const admin: NavItem[] = [];
  if (sh.canSeeMembers || sh.canManageAdmin || has("agent.system") || has("instance.manage") || sh.platformOperator)
    admin.push({ href: "/settings", label: "Administration overview", icon: "panel", exact: true, keywords: "admin administration overview hub master setup tenant admin" });
  if (has("settings.manage") || has("account.close")) admin.push({ href: "/settings/organisation", label: "Organisation settings", icon: "book", keywords: "organisation company profile type trading manufacturing service not for profit territory framework ind as ifrs gaap modules stock trade bill of materials cost centres gstin pan licence seats" });
  if (sh.canManageAdmin) admin.push({ href: "/settings/admin", label: "Admin settings", icon: "shield", keywords: "ai integrations anthropic api key ocr scan classify devices processing agent limits token allowance budget rounds without progress" });
  if (has("centre.manage") && centres) admin.push({ href: "/settings/centres", label: "Centre configuration", icon: "scale", keywords: "cost profit centre center master configuration" });
  if (has("instance.manage")) admin.push({ href: "/settings/instance", label: "Instance control", icon: "doc", keywords: "docker instance services dependencies root environment operations" });
  if (sh.platformOperator) admin.push({ href: "/settings/platform", label: "Platform console", icon: "key", keywords: "platform operator system admin workspaces tenants licences seats sovereign" });
  if (sh.languageAdmin) admin.push({ href: "/settings/languages", label: "Interface languages", icon: "book", keywords: "translation translate language seed tamil hindi telugu kannada malayalam marathi bengali gujarati wiki" });
  if (sh.canMigrate) admin.push({ href: "/migration", label: "Migration", icon: "upload", keywords: "tally zoho legacy load" });
  if (admin.length) sections.push({ id: "admin", label: "Admin settings", icon: "shield", items: admin });

  // ORG-07: every signed-in person keeps their own recovery email (reset by email from the sign-in page).
  sections.push({ id: "account", label: "Account", icon: "key", pinned: true, items: [{ href: "/blog", label: "Q-Kuber Blog", icon: "doc", keywords: "articles posts comment moderation authors" }, { href: "/settings/account", label: "Your account", icon: "key", keywords: "account profile recovery email reset passkey lost device forgot" }] });
  if (sh.locked) for (const section of sections) for (const item of section.items) if (premiumPage(item.href)) item.locked = true;
  return sections;
}

/**
 * The menu in the interface language (lib/i18n.ts). Names change, links and grouping do not. The English
 * names stay in the keywords, so the command palette finds a page by either name.
 */
export function localiseNav(sections: NavSection[], tx: (english: string) => string): NavSection[] {
  return sections.map((s) => ({ ...s, label: tx(s.label), items: s.items.map((i) => ({
    ...i, label: tx(i.label), keywords: `${i.label} ${s.label} ${i.keywords ?? ""}`.toLowerCase() })) }));
}

/** Is `item` the current page for `path`? The Canvas is current only at "/". */
export function isCurrent(item: NavItem, path: string): boolean {
  if (item.href === "/" || item.exact) return path === item.href;
  const prefixes = item.match && item.match.length ? item.match : [item.href];
  return prefixes.some((p) => path === p || path.startsWith(p + "/"));
}

/**
 * Command palette ranking: every query word must appear (as a prefix of a word, or a substring) in the
 * label, section or keywords; label matches rank first. Empty query: all items in menu order.
 */
export function searchNav(sections: NavSection[], query: string): (NavItem & { section: string })[] {
  const all = sections.flatMap((s) => s.items.map((i) => ({ ...i, section: s.label })));
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return all;
  const scored = all.map((i) => {
    const label = i.label.toLowerCase(), hay = `${label} ${i.section.toLowerCase()} ${i.keywords ?? ""}`;
    let score = 0;
    for (const w of words) {
      if (!hay.includes(w)) return null;
      score += label.startsWith(w) ? 4 : new RegExp(`(^|[^a-z])${w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`).test(label) ? 3 : label.includes(w) ? 2 : 1;
    }
    return { i, score };
  }).filter((x): x is { i: NavItem & { section: string }; score: number } => x !== null);
  return scored.sort((a, b) => b.score - a.score).map((x) => x.i);
}
