/**
 * Classification order (design section 4.2): the entity's explicit rules, then its own history
 * with the counterparty, then shared merchant knowledge, then the LLM, then suspense.
 *
 * The LLM step is optional and only runs when nothing deterministic matched. Its answer must be one
 * of the book's own accounts and its confidence is capped below every auto-posting threshold, so an
 * LLM classification always lands in the review queue as a draft; the person's approval then
 * becomes a rule and the LLM is not asked about that counterparty again.
 */
import type { TransactionSql } from "postgres";
import categoryRules from "./classification-categories.json" with { type: "json" };
import { isToken, type TenantKeys } from "@kuber/crypto";

export const SUSPENSE = "SUSPENSE";

/** keyword -> [account when money goes out, account when money comes in] */
export const MERCHANTS: Record<string, [string | null, string | null]> = {
  swiggy: ["LIVING", null], zomato: ["LIVING", null], bigbasket: ["LIVING", null], blinkit: ["LIVING", null],
  zepto: ["LIVING", null], grocer: ["LIVING", null], grocery: ["LIVING", null], groceries: ["LIVING", null],
  uber: ["LIVING", null], ola: ["LIVING", null], rent: ["LIVING", null], electricity: ["LIVING", null],
  plumber: ["LIVING", null], netflix: ["LIVING", null], petrol: ["LIVING", null],
  salary: [null, "SALARY"], "sal cr": [null, "SALARY"], interest: [null, "OTHINC"], "int.pd": [null, "OTHINC"],
  dividend: [null, "OTHINC"], refund: [null, "OTHINC"],
  invoice: [null, "FEES"], fees: [null, "FEES"], consulting: [null, "FEES"],
  aws: ["BIZEXP", null], github: ["BIZEXP", null], adobe: ["BIZEXP", null], "google workspace": ["BIZEXP", null],
  hosting: ["BIZEXP", null], domain: ["BIZEXP", null], coworking: ["BIZEXP", null],
  "home loan emi": ["LOANS", null], "loan emi": ["LOANS", null],
};

/**
 * A merchant keyword counts only as a whole word: "rent" is not in "current account", "ola" is not in
 * "Roland", "interest" is not in "interesting". Letters either side break the match; digits, punctuation
 * and handles (swiggy@icici, SWIGGY12345) do not.
 */
const MERCHANT_PATTERNS = Object.entries(MERCHANTS).sort((a, b) => b[0].length - a[0].length)
  .map(([kw, accounts]) => [kw, accounts, new RegExp(`(?<![a-z])${kw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![a-z])`)] as const);

/**
 * Kinds of spending a narration names, resolved to the book's own chart by account name. A keyword says what the
 * money was for; which account that is depends on the chart ("Software subscriptions" in one book, nothing more
 * specific than business expenses in another). When the chart has no account of that kind, the merchant list below
 * decides as before. Money out only.
 */
/** Versioned data extracted by the local harness; selection and posting controls remain code. */
export const CATEGORIES = categoryRules.map((category) => ({
  ...category,
  nature: category.nature as "expense" | "liability",
  account: new RegExp(category.account.source, category.account.flags),
}));
const kwPattern = (kw: string) => new RegExp(`(?<![a-z])${kw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/ /g, "[^a-z]+")}(?![a-z])`);
const CATEGORY_PATTERNS = CATEGORIES.map((c) => ({ ...c, patterns: c.keywords.map((k) => [k, kwPattern(k)] as const), exclude: (c.unless ?? []).map(kwPattern) }));

/** The kind of spending a narration names and the book account of that kind, or null (no kind named, or none in the chart). */
export function categoryAccount(narration: string, direction: "in" | "out", chart: readonly { accountId: string; name: string; nature: string; isGroupAccount?: boolean }[]):
  { accountId: string; keyword: string; kind: string } | null {
  if (direction !== "out") return null;
  const text = narration.toLowerCase();
  for (const c of CATEGORY_PATTERNS) {
    const hit = c.patterns.find(([, re]) => re.test(text));
    if (!hit || c.exclude.some((re) => re.test(text))) continue;
    const accounts = chart.filter((a) => !a.isGroupAccount && a.nature === c.nature && c.account.test(a.name));
    if (accounts.length === 1) return { accountId: accounts[0]!.accountId, keyword: hit[0], kind: c.kind };
  }
  return null;
}

export interface Classification { accountId: string; confidence: number; source: string; /** The party master party the line names (control accounts carry it). */ partyId?: string }

/** A party of the party master, as the classifier sees it. */
export interface MasterParty { partyId: string; kind: "vendor" | "customer" | "both"; name: string }
/** Debtors for money in from a customer, creditors for money out to a vendor (the seed charts' control accounts). */
export const RECEIVABLES = "DEBTORS", PAYABLES = "CREDITORS";
/** Words that say what kind of company a party is, not which one. */
const LEGAL = new Set(["pvt", "private", "ltd", "limited", "llp", "inc", "co", "company", "corp", "corporation", "the", "and", "of", "india", "llc", "plc"]);
const words = (s: string) => s.toLowerCase().replace(/&/g, " and ").split(/[^a-z0-9]+/).filter(Boolean);

/**
 * The registered party a narration names, or null. Every significant word of the party's name must appear in the
 * narration as a whole word; a one-word name must be at least five letters (so "Lumen" can match, "Ace" cannot).
 * Money in matches customers, money out vendors ("both" matches either). When two parties match with names of the
 * same length, neither is chosen: a person decides.
 */
export function matchMasterParty(narration: string, direction: "in" | "out", parties: readonly MasterParty[]): MasterParty | null {
  const said = new Set(words(narration));
  let best: { p: MasterParty; n: number } | null = null, tie = false;
  for (const p of parties) {
    if (direction === "in" ? p.kind === "vendor" : p.kind === "customer") continue;
    const sig = words(p.name).filter((w) => !LEGAL.has(w));
    if (!sig.length || (sig.length === 1 && sig[0]!.length < 5)) continue;
    if (!sig.every((w) => said.has(w))) continue;
    if (!best || sig.length > best.n) { best = { p, n: sig.length }; tie = false; }
    else if (sig.length === best.n) tie = true;
  }
  return best && !tie ? best.p : null;
}

/** Highest confidence an LLM suggestion can carry: below POL-502's 0.97, so it never auto-posts. */
export const LLM_MAX_CONFIDENCE = 0.9;

export interface ClassifierAccount { accountId: string; name: string; nature: string }
export interface ClassifierInput { tenantId: string; direction: "in" | "out"; narration: string; partyName: string | null; purpose?: string | undefined }
export interface LlmSuggestion { accountId: string; confidence: number; reason: string }

/** A language-model classifier. `name` identifies model and prompt version for the evidence trail (POL-502). */
export interface LlmClassifier {
  readonly name: string;
  /** Return null when unsure or unavailable; never throw for an expected failure. */
  suggest(input: ClassifierInput, accounts: ClassifierAccount[]): Promise<LlmSuggestion | null>;
}

export const accountNameCtx = (bookId: string, accountId: string) => `agent.accounts.name|${bookId}|${accountId}`;

export async function classify(tx: TransactionSql, tenantId: string, bookId: string, accounts: Set<string>, input: {
  direction: "in" | "out"; narration: string; partyId: string | null; partyName: string | null; purpose?: string | undefined;
}, keys?: TenantKeys, llm?: LlmClassifier, master: readonly MasterParty[] = []): Promise<Classification> {
  const chart = await chartOf(tx, tenantId, bookId, keys);
  const posting = new Set(chart.filter(a => !a.isGroupAccount && accounts.has(a.accountId)).map(a => a.accountId));
  const c = await classifyAccount(tx, tenantId, bookId, posting, input, keys, llm, master);
  // Whichever step chose a control account (a learned rule, history, the party master), its line names the registered
  // party: payment holds on a changed bank account and the debtor and creditor subledgers are kept by that party.
  if (!c.partyId && (c.accountId === RECEIVABLES || c.accountId === PAYABLES)) {
    const named = matchMasterParty(input.narration, input.direction, master);
    if (named) return { ...c, partyId: named.partyId };
  }
  return c;
}

async function classifyAccount(tx: TransactionSql, tenantId: string, bookId: string, accounts: Set<string>, input: {
  direction: "in" | "out"; narration: string; partyId: string | null; partyName: string | null; purpose?: string | undefined;
}, keys?: TenantKeys, llm?: LlmClassifier, master: readonly MasterParty[] = []): Promise<Classification> {
  const text = [input.narration, input.partyName ?? "", input.purpose ?? ""].join(" ").toLowerCase();

  const stored = await tx<{ pattern: string; pattern_idx: string | null; account_id: string }[]>`
    SELECT pattern, pattern_idx, account_id FROM agent.rules WHERE tenant_id = ${tenantId} ORDER BY rule_id DESC`;
  // Patterns are sealed; substring matching happens here, after decryption, never in SQL.
  const rules = stored.map((r) => ({ ...r, pattern: keys && isToken(r.pattern) ? keys.openText(r.pattern, `agent.rules.pattern|${r.pattern_idx}`) : r.pattern }));
  for (const r of rules) {
    if (text.includes(r.pattern) && accounts.has(r.account_id)) return { accountId: r.account_id, confidence: 0.99, source: `rule '${r.pattern}'` };
  }

  // A registered customer paying, or a registered vendor being paid: the control account, with the master party.
  // Below the auto-posting threshold, so a person still sees it unless policy allows otherwise.
  const named = matchMasterParty(input.narration, input.direction, master);
  const control = input.direction === "in" ? RECEIVABLES : PAYABLES;
  if (named && accounts.has(control)) return { accountId: control, confidence: 0.95, source: `party master '${named.name}'`, partyId: named.partyId };

  if (input.partyId) {
    const history = await tx<{ account_id: string; n: number }[]>`
      SELECT account_id, n FROM agent.party_accounts
      WHERE tenant_id = ${tenantId} AND book_id = ${bookId} AND party_id = ${input.partyId} AND n > 0 ORDER BY n DESC`;
    const hist = history.filter(h => accounts.has(h.account_id));
    if (hist.length) {
      const total = hist.reduce((s, h) => s + h.n, 0);
      const top = hist[0]!;
      const share = top.n / total;
      const confidence = top.n >= 3 && share >= 0.8 ? 0.98 : share >= 0.8 ? 0.9 : 0.7;
      return { accountId: top.account_id, confidence, source: `history (${top.n} of ${total} entries)` };
    }
  }

  // What the money was for, resolved to this book's own account of that kind (by its name).
  if (input.direction === "out") {
    const chart = await chartOf(tx, tenantId, bookId, keys);
    const cat = categoryAccount(input.narration, input.direction, chart.filter((a) => accounts.has(a.accountId)));
    if (cat) return { accountId: cat.accountId, confidence: 0.85, source: `keyword '${cat.keyword}' (${cat.kind}) → ${chart.find((a) => a.accountId === cat.accountId)!.name}` };
  }

  for (const [kw, [outAcc, inAcc], pattern] of MERCHANT_PATTERNS) {
    if (!pattern.test(text)) continue;
    const acc = input.direction === "out" ? outAcc : inAcc;
    if (acc && accounts.has(acc)) return { accountId: acc, confidence: 0.85, source: `merchant keyword '${kw}'` };
  }

  if (llm) {
    const s = await suggestSafely(llm, tx, tenantId, bookId, input, keys);
    if (s) return s;
  }
  return { accountId: SUSPENSE, confidence: 0.3, source: "no rule, history or keyword matched" };
}

/** The book's accounts with their names (sealed at rest) and natures. */
async function chartOf(tx: TransactionSql, tenantId: string, bookId: string, keys?: TenantKeys) {
  const rows = await tx<{ account_id: string; nature: string; name: string; is_group_account: boolean | null }[]>`
    SELECT account_id, nature, name, is_group_account FROM agent.accounts WHERE tenant_id = ${tenantId} AND book_id = ${bookId} ORDER BY account_id`;
  return rows.map((r) => ({ accountId: r.account_id, nature: r.nature, isGroupAccount: r.is_group_account !== false, name: (keys && isToken(r.name) ? keys.openText(r.name, accountNameCtx(bookId, r.account_id)) : r.name) || r.account_id }));
}

async function suggestSafely(llm: LlmClassifier, tx: TransactionSql, tenantId: string, bookId: string, input: {
  direction: "in" | "out"; narration: string; partyName: string | null; purpose?: string | undefined;
}, keys?: TenantKeys): Promise<Classification | null> {
  // Only accounts a transaction's other side can sensibly go to: not bank or cash, not suspense.
  const rows = await tx<{ account_id: string; nature: string; name: string; is_group_account: boolean | null }[]>`
    SELECT account_id, nature, name, is_group_account FROM agent.accounts
    WHERE tenant_id = ${tenantId} AND book_id = ${bookId} AND NOT is_cash_like AND account_id <> ${SUSPENSE} ORDER BY account_id`;
  const accounts = rows.filter(r => r.is_group_account === false).map((r): ClassifierAccount => ({
    accountId: r.account_id, nature: r.nature,
    name: (keys && isToken(r.name) ? keys.openText(r.name, accountNameCtx(bookId, r.account_id)) : r.name) || r.account_id,
  }));
  if (!accounts.length) return null;
  let s: LlmSuggestion | null;
  try {
    s = await llm.suggest({ tenantId, direction: input.direction, narration: input.narration, partyName: input.partyName, purpose: input.purpose }, accounts);
  } catch (e) {
    // The pipeline must not stall on a model outage: fall through to suspense and let a person decide.
    console.warn(`llm classifier ${llm.name} failed: ${e instanceof Error ? e.message : String(e)}`);
    return null;
  }
  if (!s || !accounts.some((a) => a.accountId === s.accountId)) return null;
  const confidence = Math.min(Math.max(s.confidence, 0), LLM_MAX_CONFIDENCE);
  return { accountId: s.accountId, confidence, source: `llm ${llm.name}: ${s.reason.replace(/\s+/g, " ").slice(0, 160)}` };
}
