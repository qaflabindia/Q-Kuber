import { describe, expect, it } from "vitest";
import { MORE_ON_SCREEN, spokenReply } from "../apps/core/src/voice-routes.ts";

describe("spokenReply: what Q-Kuber says aloud for a written answer", () => {
  it("keeps a short answer whole", () => {
    expect(spokenReply("Your cash balance is ₹4,20,000 across two accounts.")).toBe("Your cash balance is ₹4,20,000 across two accounts.");
  });

  it("speaks the opening sentences of a long answer and points to the screen", () => {
    const reply = "Your cash balance is ₹4,20,000 across two accounts. HDFC holds ₹3,10,000 and ICICI holds ₹1,10,000. "
      + "Three bills fall due this week, totalling ₹86,500. The largest is Sharma Traders at ₹52,000, due Friday. "
      + "Receivables over 60 days stand at ₹1,95,000, mostly from two customers.";
    const said = spokenReply(reply);
    expect(said.startsWith("Your cash balance is ₹4,20,000 across two accounts.")).toBe(true);
    expect(said.endsWith(MORE_ON_SCREEN)).toBe(true);
    expect(said.length).toBeLessThan(320);
    expect(said).not.toContain("Receivables");
  });

  it("never reads out tables, code, headings or markdown marks", () => {
    const reply = "## Cash position\n**Cash is ₹4,20,000** in total.\n\n| Bank | Balance |\n|---|---|\n| HDFC | ₹3,10,000 |\n\n```\nraw\n```\n- See [the ledger](https://x/y) for entries.";
    const said = spokenReply(reply);
    expect(said).not.toMatch(/[|#*`]|https?:|raw/);
    expect(said.startsWith("Cash position Cash is ₹4,20,000 in total.")).toBe(true);
  });

  it("doesn't split a sentence at abbreviations or decimals", () => {
    expect(spokenReply("Sales were Rs. 4.5 lakh this month, up 12.5% on last month.")).toBe("Sales were Rs. 4.5 lakh this month, up 12.5% on last month.");
  });

  it("cuts one very long sentence at a word, not mid-word", () => {
    const said = spokenReply(`The receivables include ${Array.from({ length: 60 }, (_, i) => `customer${i} owing ₹${i}000`).join(", ")}.`);
    expect(said.endsWith(`… ${MORE_ON_SCREEN}`)).toBe(true);
    expect(said.length).toBeLessThan(360);
  });
});
