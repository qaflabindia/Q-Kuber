/**
 * Branch coverage for the deterministic rules engine that the 90% gate hides inside its aggregate (QA-COV-01):
 * the classifier's confidence tiers and its guarded model step, and the copilot router's period phrases and
 * what-if clarifications. No database: the classifier runs against a stub of the SQL tag.
 */
import { describe, expect, it, vi } from "vitest";
import type { TransactionSql } from "postgres";
import type { TenantKeys } from "@kuber/crypto";
import { classify, LLM_MAX_CONFIDENCE, SUSPENSE, type ClassifierAccount, type LlmClassifier, type LlmSuggestion } from "../modules/agent/src/classify.ts";
import { route } from "../apps/core/src/copilot/router.ts";

type Stored = { pattern: string; pattern_idx: string | null; account_id: string };
type Hist = { account_id: string; n: number };
type Acct = { account_id: string; nature: string; name: string; is_group_account: boolean };
/** The SQL tag, answering by which table the statement reads. */
const sql = (d: { rules?: Stored[]; hist?: Hist[]; accounts?: Acct[] }) => ((s: TemplateStringsArray) => {
  const q = s.join("?");
  if (q.includes("agent.rules")) return Promise.resolve(d.rules ?? []);
  if (q.includes("agent.party_accounts")) return Promise.resolve(d.hist ?? []);
  if (q.includes("agent.accounts")) return Promise.resolve(d.accounts ?? [...BOOK, "LOANS", "OTHINC"].map(id => acct(id, INCOME.has(id) ? "income" : "expense")));
  throw new Error(`unexpected statement: ${q}`);
}) as unknown as TransactionSql;
const BOOK = new Set(["LIVING", "SALARY", "BIZEXP", "FEES"]);
/** The default chart: SALARY and OTHINC are income accounts, the rest expense. */
const INCOME = new Set(["SALARY", "OTHINC"]);
const input = (narration: string, extra: Partial<{ direction: "in" | "out"; partyId: string | null }> = {}) =>
  ({ direction: "out" as const, narration, partyId: null, partyName: null, ...extra });
const acct = (account_id: string, nature = "expense", name = account_id): Acct => ({ account_id, nature, name, is_group_account: false });
const llm = (suggest: LlmClassifier["suggest"]): LlmClassifier => ({ name: "test-llm@v1", suggest });

describe("rules engine branches: classifier order", () => {
  it("a stored rule matches by substring, a plain pattern is read as is even when keys are present, and a rule for an account outside the book is skipped", async () => {
    const keys = { openText: () => { throw new Error("a plain pattern must not be opened"); } } as unknown as TenantKeys;
    const rules: Stored[] = [{ pattern: "acme", pattern_idx: null, account_id: "NOT-IN-BOOK" }, { pattern: "acme", pattern_idx: null, account_id: "BIZEXP" }];
    expect(await classify(sql({ rules }), "t", "b", BOOK, input("Payment to ACME Corp"), keys))
      .toEqual({ accountId: "BIZEXP", confidence: 0.99, source: "rule 'acme'" });
    expect(await classify(sql({ rules }), "t", "b", BOOK, input("Payment to ACME Corp")))
      .toMatchObject({ accountId: "BIZEXP" });
  });

  it("history gives 0.98 with at least three entries and 80% share, 0.9 with a clear share but fewer entries, and 0.7 otherwise", async () => {
    const via = async (hist: Hist[]) => { const c = await classify(sql({ hist }), "t", "b", BOOK, input("misc", { partyId: "p1" })); return [c.accountId, c.confidence, c.source] as const; };
    expect(await via([{ account_id: "BIZEXP", n: 4 }, { account_id: "LIVING", n: 1 }])).toEqual(["BIZEXP", 0.98, "history (4 of 5 entries)"]);
    expect(await via([{ account_id: "BIZEXP", n: 2 }])).toEqual(["BIZEXP", 0.9, "history (2 of 2 entries)"]);          // share 100%, but only two entries
    expect(await via([{ account_id: "BIZEXP", n: 3 }, { account_id: "LIVING", n: 3 }])).toEqual(["BIZEXP", 0.7, "history (3 of 6 entries)"]); // enough entries, no clear share
    expect(await via([{ account_id: "BIZEXP", n: 1 }, { account_id: "LIVING", n: 1 }])).toEqual(["BIZEXP", 0.7, "history (1 of 2 entries)"]);
    // No history for the party falls through to the merchant list.
    expect(await classify(sql({ hist: [] }), "t", "b", BOOK, input("swiggy order", { partyId: "p1" }))).toMatchObject({ accountId: "LIVING", confidence: 0.85 });
  });

  it("a merchant keyword counts only for the right direction and only when its account is in the book", async () => {
    // "salary" is income only: going out it does not match; coming in it does.
    expect((await classify(sql({}), "t", "b", BOOK, input("salary advance", { direction: "out" }))).accountId).toBe(SUSPENSE);
    expect(await classify(sql({}), "t", "b", BOOK, input("salary credit", { direction: "in" }))).toMatchObject({ accountId: "SALARY", source: "merchant keyword 'salary'" });
    // The keyword names an account this book does not have: unmatched, not a guess.
    expect((await classify(sql({}), "t", "b", new Set(["BIZEXP"]), input("swiggy order"))).accountId).toBe(SUSPENSE);
    // The longest keyword wins: "home loan emi" over "loan emi".
    expect((await classify(sql({}), "t", "b", new Set(["LOANS"]), input("HOME LOAN EMI 4/12"))).source).toBe("merchant keyword 'home loan emi'");
  });
});

describe("rules engine branches: merchant keywords match whole words", () => {
  const via = async (narration: string, direction: "in" | "out" = "out") => (await classify(sql({}), "t", "b", BOOK, input(narration, { direction }))).accountId;
  const WITH_RENT = new Set([...BOOK, "OTHINC"]);
  it("a keyword inside a longer word is not a match: current account, Roland, parental, Rentokil, interesting", async () => {
    expect(await via("CHARGES FOR CURRENT ACCOUNT MAINTENANCE Q2")).toBe(SUSPENSE);   // "rent" inside "current"
    expect(await via("UPI/DR/534431475629/ROLAND ASSOCIATES/roland@okhdfc")).toBe(SUSPENSE);   // "ola" inside "roland"
    expect(await via("NEFT/DR/PARENTAL LEAVE POLICY PREMIUM")).toBe(SUSPENSE);
    expect(await via("UPI/DR/502196081703/RENTOKIL PEST CONTROL/rentokil@ybl")).toBe(SUSPENSE);
    expect((await classify(sql({}), "t", "b", WITH_RENT, input("INTERESTING TIMES MARKETING", { direction: "in" }))).accountId).toBe(SUSPENSE);
  });

  it("a keyword still matches next to digits, punctuation and handles, in any case", async () => {
    expect(await via("HOUSE RENT SEP")).toBe("LIVING");
    expect(await via("UPI/DR/511112345601/SWIGGY/swiggy@icici")).toBe("LIVING");
    expect(await via("SWIGGY12345")).toBe("LIVING");                         // digits are not letters
    expect(await via("pos-uber-india-4412")).toBe("LIVING");
    expect(await via("NEFT CR-SALARY SEP 2026 ACME", "in")).toBe("SALARY");
    expect(await via("ACH CR SAL CR TCS LIMITED", "in")).toBe("SALARY");   // a keyword with a space
  });

  it("punctuation in a keyword is literal, not a pattern: 'int.pd' is not 'intxpd'", async () => {
    expect((await classify(sql({}), "t", "b", WITH_RENT, input("INT.PD:SB A/C 01-07-2026 TO 30-09-2026", { direction: "in" }))).accountId).toBe("OTHINC");
    expect((await classify(sql({}), "t", "b", WITH_RENT, input("INTXPD SOMETHING ELSE", { direction: "in" }))).accountId).toBe(SUSPENSE);
  });
});

describe("rules engine branches: the guarded model step", () => {
  const accounts = [acct("BIZEXP"), acct("LIVING"), acct("SUSPENSE", "asset")];
  const ask = (m: LlmClassifier, rows: Acct[] = accounts) => classify(sql({ accounts: rows }), "t", "b", BOOK, input("unknown vendor 77"), undefined, m);
  const answer = (s: LlmSuggestion | null) => llm(async () => s);

  it("an answer inside the book is capped below every auto-posting threshold, floored at zero, and its reason is one tidy line", async () => {
    const high = await ask(answer({ accountId: "BIZEXP", confidence: 0.999, reason: "looks  like\nhosting" }));
    expect(high).toEqual({ accountId: "BIZEXP", confidence: LLM_MAX_CONFIDENCE, source: "llm test-llm@v1: looks like hosting" });
    expect(LLM_MAX_CONFIDENCE).toBeLessThan(0.97);
    expect((await ask(answer({ accountId: "BIZEXP", confidence: -3, reason: "x" }))).confidence).toBe(0);
    expect((await ask(answer({ accountId: "BIZEXP", confidence: 0.6, reason: "y".repeat(500) }))).source).toBe(`llm test-llm@v1: ${"y".repeat(160)}`);
  });

  it("no usable answer leaves the item in suspense for a person: no model accounts, no answer, an account outside the book, or a model outage", async () => {
    const calls = vi.fn(async () => null);
    expect((await ask(llm(calls), [])).accountId).toBe(SUSPENSE);   // the query (which leaves out cash-like accounts and suspense) returns nothing: the model is not even asked
    expect(calls).not.toHaveBeenCalled();
    expect((await ask(answer(null))).accountId).toBe(SUSPENSE);
    expect((await ask(answer({ accountId: "MADE-UP", confidence: 0.9, reason: "z" }))).accountId).toBe(SUSPENSE);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const out = await ask(llm(async () => { throw new Error("503 overloaded"); }));
      expect(out).toEqual({ accountId: SUSPENSE, confidence: 0.3, source: "no rule, history or keyword matched" });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("llm classifier test-llm@v1 failed: 503 overloaded"));
      await ask(llm(async () => { throw "plain string"; }));
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("plain string"));
    } finally { warn.mockRestore(); }
  });

  it("the model sees only the book's other-side accounts, with sealed names opened, and a deterministic match never reaches it", async () => {
    const seen: ClassifierAccount[][] = [];
    const keys = { openText: (t: string) => t.replace(/^tok:/, "") } as unknown as TenantKeys;
    // isToken is the crypto package's own test; a plain name is used as is, and an empty name falls back to the id.
    await classify(sql({ accounts: [acct("BIZEXP", "expense", ""), acct("LIVING", "expense", "Living")] }), "t", "b", BOOK, input("unknown 9"), keys, llm(async (_i, a) => { seen.push(a); return null; }));
    expect(seen[0]).toEqual([{ accountId: "BIZEXP", nature: "expense", name: "BIZEXP" }, { accountId: "LIVING", nature: "expense", name: "Living" }]);
    const never = vi.fn(async () => null);
    await classify(sql({}), "t", "b", BOOK, input("swiggy"), undefined, llm(never));
    expect(never).not.toHaveBeenCalled();
  });
});

describe("rules engine branches: router periods and what-if", () => {
  const ACCOUNTS = [{ id: "BANK", name: "Bank account", nature: "asset" }, { id: "BIZEXP", name: "Business expenses", nature: "expense" }];
  const spend = (text: string, today: string) => {
    const r = route(text, today, ACCOUNTS);
    if (r.kind !== "read") throw new Error(`expected a read, got ${r.kind}`);
    const a = r.calls[0]!.args as { from: string; to: string };
    return [a.from, a.to];
  };

  it("relative periods resolve against the date, including the year boundary and the fiscal year", () => {
    expect(spend("what did I spend last month", "2027-01-15")).toEqual(["2026-12-01", "2026-12-31"]);   // January looks back into December
    expect(spend("what did I spend last month", "2027-03-15")).toEqual(["2027-02-01", "2027-02-28"]);
    expect(spend("what did I spend this quarter", "2026-11-05")).toEqual(["2026-10-01", "2026-12-31"]);
    expect(spend("what did I spend last quarter", "2026-11-05")).toEqual(["2026-07-01", "2026-09-30"]);
    expect(spend("what did I spend last quarter", "2027-02-05")).toEqual(["2026-10-01", "2026-12-31"]);  // across the year end
    expect(spend("what did I spend last financial year", "2026-11-05")).toEqual(["2025-04-01", "2026-03-31"]);
    expect(spend("what did I spend this year", "2026-11-05")).toEqual(["2026-04-01", "2027-03-31"]);
    expect(spend("what did I spend today", "2026-11-05")).toEqual(["2026-11-05", "2026-11-05"]);
    expect(spend("what did I spend in Q2", "2026-11-05")).toEqual(["2026-07-01", "2026-09-30"]);         // fiscal Q2 of an April year
  });

  it("a what-if asks for what it lacks, and reads income from expense", () => {
    const kind = (t: string) => route(t, "2026-11-05", ACCOUNTS);
    expect(kind("what if")).toMatchObject({ kind: "clarify", text: expect.stringMatching(/amount to try/) });
    expect(kind("what if I spend 90000")).toMatchObject({ kind: "clarify", text: expect.stringMatching(/Which account/) });
    const intent = (t: string) => { const r = kind(t); if (r.kind !== "op") throw new Error(r.kind); return r.intents[0]; };
    expect(intent("what if my salary goes up 5000 a month")).toMatchObject({ op: "simulate", input: { monthlyChange: { income: "5000" } } });
    expect(intent("what if rent goes up 15000 a month")).toMatchObject({ op: "simulate", input: { monthlyChange: { expenses: "15000" } } });
    expect(intent("what if I spend 90000 on BIZEXP")).toMatchObject({ op: "simulate", input: { entries: [{ account: "BIZEXP", direction: "out", amount: "90000" }] } });
  });
});
