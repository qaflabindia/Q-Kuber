/** The Bank screen builds a bank account id from the bank's name and the last four digits; the core accepts only letters, digits and _.:@+- up to 64. */
import { describe, expect, it } from "vitest";
import { bankAccountIdFor } from "../apps/web/src/lib/bank-id.ts";

const CORE_RULE = /^[A-Za-z0-9_.:@+-]{1,64}$/;

describe("bank account id for the registration form", () => {
  it("is the bank's name in lower case with dashes, then the last four digits", () => {
    expect(bankAccountIdFor("HDFC Bank", "50100012345678")).toBe("hdfc-bank-5678");
    expect(bankAccountIdFor("State Bank of India (Main)", "000123456789")).toBe("state-bank-of-india-main-6789");
  });
  it("falls back to 'bank' when the name has no letters or digits, and trims stray dashes", () => {
    expect(bankAccountIdFor("---", "123456")).toBe("bank-3456");
    expect(bankAccountIdFor("  &Co.  ", "123456")).toBe("co-3456");
  });
  it("two accounts at one bank get different ids, and a long name is cut so the id stays valid", () => {
    expect(bankAccountIdFor("ICICI", "111122223333")).not.toBe(bankAccountIdFor("ICICI", "111122224444"));
    const long = bankAccountIdFor("The Extraordinarily Long Cooperative Bank of the Western Region Limited", "123456789012");
    expect(long.length).toBeLessThanOrEqual(64);
    for (const id of [long, bankAccountIdFor("HDFC Bank", "123456"), bankAccountIdFor("", "123456")]) expect(id).toMatch(CORE_RULE);
  });
});
