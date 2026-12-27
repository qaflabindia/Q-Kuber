/**
 * What a Community workspace may call. Deny by default: a route added later is Premium until it is
 * listed here. Only the server's own route templates are matched, never an edition or path the
 * client names.
 */
import { premiumActive, PAYWALL, SUBSCRIBE_PATH } from "@kuber/contracts";
export { premiumActive, PAYWALL };

/** A person's or a family's own books are free; the rest are business use. */
const PERSONAL = new Set(["individual", "household"]);
const reads = new Set([
  "/me", "/me/credentials", "/me/recovery-email", "/organisation", "/books", "/licence", "/licence/history",
  "/copilot", "/edition", "/subscription/status", "/devices", "/conversations/:id", "/parties", "/members", "/credentials",
  // The blog is open to anyone on the web, so signing in must not take it away.
  "/blog", "/blog/published", "/blog/published/:id/banner", "/blog/sitemap",
]);
const bookReads = new Set(["accounts", "accounts/:account/lines", "accounts/:account/period-balances",
  "journals", "journals/search", "journal-views", "attention", "verify", "accounting-context", "plans",
  "reports/trial-balance", "reports/profit-and-loss", "reports/balance-sheet",
  "statements", "statements/export", "statements/:kind",
  "notifications", "conversations", "loans", "loans/:loanId/schedule", "investments", "bank/accounts",
  "centres", "zte/access", "framework", "metrics", "inbox"]);
const writes = new Set(["/me/same-firm", "/subscription/create-order", "/subscription/verify-payment", "/subscription/enquiry",
  "/licence/key", "/licence/key/inspect", "/sessions/revoke", "/signing/options",
  "/identity/stepup/options", "/identity/stepup/verify", "/identity/passkeys/options", "/identity/passkeys/verify",
  "/identity/registration/options", "/identity/registration/verify", "/identity/authentication/options",
  "/identity/authentication/verify", "/identity/recovery/request", "/identity/recovery-email/confirm",
  "/credentials/:id/revoke", "/me/recovery-email/remove",
  // A person pairs and revokes their own devices.
  "/identity/devices/pairing-code", "/identity/devices/web-handoff", "/identity/devices/web-handoff/redeem", "/devices/:deviceId/revoke",
  "/identity/guest-signin", "/identity/demo-contact/mode", "/identity/demo-contact/code", "/identity/dev-signin"]);
const bookWrites = new Set(["opening-balances", "accounts", "framework", "fiscal-year", "bank/accounts",
  "loans", "loans/:loanId/rate", "loans/actions/:actionId", "investments", "investments/prices", "investments/reconcile",
  "journals/:id/edit", "journal-views", "notifications/read"]);
const bookDeletes = new Set(["journal-views/:view"]);
const operations = new Set(["record", "dashboard", "balance", "draw_loan", "repay_loan", "pay_loan_fee", "accrue_loan_interest",
  "buy_investment", "sell_investment", "record_investment_income"]);
export function personalOperation(op: string, input: unknown) {
  if (op !== "journal") return operations.has(op);
  const voucher = (input as {voucherType?:unknown} | null)?.voucherType;
  return typeof voucher === "string" && ["payment","receipt","contra","journal"].includes(voucher);
}

// Only canonical server route templates are accepted. No client-provided edition or path.
export function personalRoute(method: string, route: string, params: Record<string,string>, body: unknown) {
  if (!route.startsWith("/v1/tenants/:tenant/")) return false;
  const path = route.slice("/v1/tenants/:tenant".length);
  const book = path.startsWith("/books/:book/") ? path.slice("/books/:book/".length) : "";
  const data = (body ?? {}) as {entityType?: string; bookId?: string; profile?: {identity?: {orgType?: string}; modules?: unknown[]}};
  if (method === "GET" || method === "HEAD") return reads.has(path) || bookReads.has(book);
  if (method === "PUT" && path === "/me/recovery-email") return true;
  if (method === "PUT" && path === "/organisation")
    return PERSONAL.has(data.profile?.identity?.orgType ?? "") && Array.isArray(data.profile?.modules) && !data.profile!.modules!.length;
  if (method === "DELETE") return bookDeletes.has(book);
  if (method !== "POST") return false;
  // A comment names the article it answers; writing an article stays Premium.
  if (path === "/blog") return typeof (body as { parentId?: unknown } | null)?.parentId === "string";
  if (path === "/books") return data.bookId === "main" && PERSONAL.has(data.entityType ?? "");
  if (book === "entity-type") return PERSONAL.has(data.entityType ?? "");
  if (book === "ops/:op") return personalOperation(params.op ?? "", body);
  if (path === "/plans/:id/commit" || path === "/plans/:id/refresh" || path === "/plans/:id/discard") return true;
  // A person may ask the assistant anything about their own books (laksh, 16 Dec 2026). What it may DO is limited tool
  // by tool (personalTool below); development and instance work stay Premium.
  if (book === "copilot") return (body as { mode?: unknown } | null)?.mode !== "administration";
  return writes.has(path) || bookWrites.has(book);
}

/** The assistant's own notes and questions: they change nothing in any book. */
const assistantTools = new Set(["kuber_update_plan", "kuber_ask_user", "kuber_find_tools", "kuber_remember", "kuber_recall"]);

/**
 * The tools an assistant turn may run for a Community workspace: any read, and a change only when the same operation
 * is free on the person's own screens. Checked at the one place every tool call passes, so neither the model nor the
 * built-in rules can prepare a Premium plan.
 */
export function personalTool(name: string, args: unknown, readOnly: boolean) {
  return readOnly || assistantTools.has(name) || (name.startsWith("kuber_") && personalOperation(name.slice("kuber_".length), args));
}

/**
 * Premium work asked of the assistant in a free workspace. The first matching feature names the Subscribe page's enquiry;
 * null means the request is ordinary personal finance and the assistant may answer it.
 */
const PREMIUM_REQUESTS: readonly (readonly [RegExp, string])[] = [
  [/\b(quantum|qml|qubit)\b/i, "Quantum"],
  [/\b(valuation|dcf|business valuation)\b/i, "Valuation"],
  [/\b(payment run|vendor payment|pay (?:my )?suppliers?|creditors?|debtors?|receivables?|payables?)\b/i, "Payments and payables"],
  [/\b(bank reconcil\w*|reconcile (?:the )?bank|import (?:these |the |my )?(?:invoices?|bills?|statements?)|bulk import)\b/i, "Bank and imports"],
  [/\b(budgets?|cfo|board pack|management pack|report writer|write (?:a |the )?report|forecast model)\b/i, "CFO and reports"],
  [/\b(gst|tds|gstr|e-?invoice|e-?way|payroll|tally|audit(?:or)? sample|statutory)\b/i, "Tax, payroll and compliance"],
  [/\b(invite|add) (?:a |an |my |the |new )?(?:users?|members?|accountants?|team ?mates?|people)\b/i, "Adding people to a workspace"],
  [/\b(in the background|run (?:it )?as a task|schedule (?:a |the )?task|every (?:day|week|month))\b/i, "The whole Premium product"],
];
export function premiumRequest(text: string): string | null {
  for (const [re, feature] of PREMIUM_REQUESTS) if (re.test(text)) return feature;
  return null;
}
/** The assistant's reply, and where to send the person, when a free workspace asks for Premium work. */
export const upgradeReply = (feature: string) => ({
  reply: `${feature} is part of Q-Kuber Premium. I will take you to the subscription page. Until then I can help with your own books: balances, spending, income, cash and the ledger.`,
  upgrade: { feature, subscribe: `${SUBSCRIBE_PATH}?feature=${encodeURIComponent(feature)}` },
});

/** Every listed template, so a test can check each one is a real route (a typo would paywall a free page). */
export const PERSONAL_ROUTES = { reads: [...reads], bookReads: [...bookReads], writes: [...writes], bookWrites: [...bookWrites], bookDeletes: [...bookDeletes] };
