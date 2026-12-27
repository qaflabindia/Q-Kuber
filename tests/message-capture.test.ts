import { describe, expect, it } from "vitest";
import { parseChat } from "@kuber/channels";

describe("provisional payment-message capture", () => {
  it.each([
    ["PhonePe", "Paid ₹450 to plumber via PhonePe", "BANK"],
    ["Google Pay", "Paid 1,200 to groceries via GPay", "BANK"],
    ["Paytm", "Received 2,500 from Acme via Paytm", "BANK"],
  ])("recognises %s confirmations as a bank-linked transaction", (_name, text, instrument) => {
    expect(parseChat(text, "2026-10-29")).toMatchObject({ txnDate: "2026-10-29", instrument, direction: text.startsWith("Received") ? "in" : "out" });
  });

  it("does not create a payment when a message has no unambiguous amount and direction", () => {
    expect(parseChat("Payment successful", "2026-10-29")).toBeNull();
  });
});
