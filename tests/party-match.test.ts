/**
 * Classifying with the party master: a statement line that names a registered customer (money in) or vendor (money
 * out) is proposed to debtors or creditors carrying that party, and a counterparty's memory is not split by month names.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Cell } from "@kuber/core";
import { categoryAccount, matchMasterParty, narrationKey, type MasterParty } from "@kuber/agent";
import { enrol, startCell } from "./helpers.ts";

const P: MasterParty[] = [
  { partyId: "cust-orbit", kind: "customer", name: "Orbit Retail Pvt Ltd" },
  { partyId: "cust-lumen", kind: "customer", name: "Lumen Health LLP" },
  { partyId: "vend-prestige", kind: "vendor", name: "Prestige Workspaces LLP" },
  { partyId: "vend-ace", kind: "vendor", name: "Ace Ltd" },
  { partyId: "both-tide", kind: "both", name: "Tidewater Logistics Private Limited" },
  { partyId: "cust-orbit-retail-east", kind: "customer", name: "Orbit Retail East" },
];

describe("matching a narration to the party master", () => {
  it("finds a customer paying and a vendor being paid, ignoring legal suffixes, case and punctuation", () => {
    expect(matchMasterParty("NEFT CR-ORBIT RETAIL PVT LTD-SG/26-27/104", "in", P)?.partyId).toBe("cust-orbit");
    expect(matchMasterParty("NEFT DR-PRESTIGE WORKSPACES LLP-PW/7/26", "out", P)?.partyId).toBe("vend-prestige");
    expect(matchMasterParty("imps/cr/lumen health/inv 22", "in", P)?.partyId).toBe("cust-lumen");
  });
  it("respects direction: a customer is not matched on money out, a vendor not on money in; 'both' matches either", () => {
    expect(matchMasterParty("NEFT DR-ORBIT RETAIL PVT LTD REFUND", "out", P)).toBeNull();
    expect(matchMasterParty("NEFT CR-PRESTIGE WORKSPACES DEPOSIT BACK", "in", P)).toBeNull();
    expect(matchMasterParty("RTGS CR TIDEWATER LOGISTICS", "in", P)?.partyId).toBe("both-tide");
    expect(matchMasterParty("RTGS DR TIDEWATER LOGISTICS", "out", P)?.partyId).toBe("both-tide");
  });
  it("needs every significant word as a whole word, and a one-word name of five letters or more", () => {
    expect(matchMasterParty("NEFT CR-ORBIT SPACE TECH", "in", P)).toBeNull();                 // 'retail' missing
    expect(matchMasterParty("NEFT CR-ORBITRETAIL", "in", P)).toBeNull();                      // not whole words
    expect(matchMasterParty("POS ACE HARDWARE", "out", P)).toBeNull();                        // 'ace' is too short to name a party
  });
  it("prefers the longer name, and picks neither when two names of the same length both match", () => {
    expect(matchMasterParty("NEFT CR ORBIT RETAIL EAST", "in", P)?.partyId).toBe("cust-orbit-retail-east");
    const twins: MasterParty[] = [{ partyId: "a", kind: "customer", name: "Banyan Learning" }, { partyId: "b", kind: "customer", name: "Learning Banyan Pvt Ltd" }];
    expect(matchMasterParty("NEFT CR BANYAN LEARNING", "in", twins)).toBeNull();
  });
});

describe("a counterparty's memory is not split by month names", () => {
  it("drops month names, so the same payee keeps one key from month to month", () => {
    expect(narrationKey("SALARY TRANSFER JUL 2026 BULK UPLOAD")).toBe(narrationKey("SALARY TRANSFER AUG 2026 BULK UPLOAD"));
    expect(narrationKey("SALARY TRANSFER SEPTEMBER 2026")).toBe("salary");
    expect(narrationKey("NEFT DR-PRESTIGE WORKSPACES LLP")).toBe("prestige workspaces");
  });
});

describe("classification in a cell uses the party master", () => {
  const T = "pm", B = "main", OWNER = "owner:pm";
  let cell: Cell, stop: () => Promise<void>;
  beforeAll(async () => {
    ({ cell, stop } = await startCell({ value: "2026-07-31" }));
    await enrol(cell, T, [OWNER]);
    await cell.gl.openBook(T, B, T, "company", OWNER);
    await cell.parties.register(T, OWNER, { partyId: "cust-orbit", entityId: T, kind: "customer", name: "Orbit Retail Pvt Ltd" });
    await cell.parties.register(T, OWNER, { partyId: "vend-prestige", entityId: T, kind: "vendor", name: "Prestige Workspaces LLP" });
    await cell.channels.submitStatement(T, B, ["Date,Narration,Withdrawal Amt,Deposit Amt",
      "10/07/2026,NEFT CR-ORBIT RETAIL PVT LTD-SG/26-27/104,,118000.00",
      "11/07/2026,NEFT DR-PRESTIGE WORKSPACES LLP-PW/7/26,141600.00,",
      "12/07/2026,NEFT CR-SOMEONE NEW TRADERS-INV 9,,5000.00"].join("\n"), OWNER);
    await cell.settle();
  });
  afterAll(async () => { await stop(); });

  it("a receipt from a registered customer goes to debtors and a payment to a registered vendor to creditors, each carrying the master party", async () => {
    const q = (await cell.agent.queue(T)) as unknown as { proposal: { narration: string; accountId: string; lines: { accountId: string; partyId?: string }[] } }[];
    const by = (w: string) => q.find((d) => d.proposal.narration.includes(w))!.proposal;
    expect(by("ORBIT").accountId).toBe("DEBTORS");
    expect(by("ORBIT").lines.find((l) => l.accountId === "DEBTORS")!.partyId).toBe("cust-orbit");
    expect(by("PRESTIGE").accountId).toBe("CREDITORS");
    expect(by("PRESTIGE").lines.find((l) => l.accountId === "CREDITORS")!.partyId).toBe("vend-prestige");
    expect(by("SOMEONE NEW").accountId).not.toBe("DEBTORS");                 // not registered: no guess
  });

  it("a payee learned as a rule still carries the registered party, so a bank-detail hold on that vendor stops the payment", async () => {
    // An approval teaches a rule for the landlord; next month the rule, not the party master, picks the account.
    await cell.agent.addRule(T, "prestige workspaces", "CREDITORS", OWNER);
    await cell.parties.requestBankChange(T, OWNER, "vend-prestige", { bank: { accountNumber: "912020036615523", ifsc: "UTIB0000123", holderName: "Prestige Workspaces LLP" } });
    await cell.channels.submitStatement(T, B, ["Date,Narration,Withdrawal Amt,Deposit Amt", "05/08/2026,NEFT DR-PRESTIGE WORKSPACES LLP-PW/8/26,141600.00,"].join("\n"), OWNER);
    await cell.settle();
    const d = ((await cell.agent.queue(T)) as unknown as { draft_id: string; proposal: { narration: string; accountId: string; lines: { accountId: string; partyId?: string }[] } }[])
      .find((x) => x.proposal.narration.includes("PW/8/26"))!;
    expect(d.proposal.accountId).toBe("CREDITORS");
    expect(d.proposal.lines.find((l) => l.accountId === "CREDITORS")!.partyId).toBe("vend-prestige");
    await expect(cell.agent.approveDraft(T, d.draft_id, OWNER)).rejects.toThrow(/payments to vend-prestige are held/);
  });
});

describe("what the money was for, resolved to this book's own accounts", () => {
  const company = [
    { accountId: "SOFTWARE", name: "Software subscriptions", nature: "expense" }, { accountId: "SALARIES", name: "Salaries and wages", nature: "expense" },
    { accountId: "BANKCHG", name: "Bank charges", nature: "expense" }, { accountId: "TRAVEL", name: "Travel and conveyance", nature: "expense" },
    { accountId: "GSTOUT", name: "GST output", nature: "liability" }, { accountId: "GSTIN", name: "GST input credit", nature: "asset" },
    { accountId: "BIZEXP", name: "Business expenses", nature: "expense" },
  ];
  const freelancer = [{ accountId: "BIZEXP", name: "Business expenses", nature: "expense" }, { accountId: "LIVING", name: "Living expenses", nature: "expense" }];
  const acc = (n: string, chart = company) => categoryAccount(n, "out", chart)?.accountId ?? null;
  it("software, payroll, bank charges, travel and GST payments go to the account of that kind in this chart", () => {
    expect(acc("POS 4111XXXXXXXX7720 GITHUB INC")).toBe("SOFTWARE");
    expect(acc("POS 4111XXXXXXXX7720 FIGMA INC")).toBe("SOFTWARE");
    expect(acc("POS AMAZON WEB SERVICES EMEA")).toBe("SOFTWARE");
    expect(acc("SALARY TRANSFER JUL 2026 BULK UPLOAD 14 EMPLOYEES")).toBe("SALARIES");
    expect(acc("CHGS INCL GST FOR NEFT/RTGS")).toBe("BANKCHG");
    expect(acc("UPI/DR/1/UBER INDIA/uber@icici")).toBe("TRAVEL");
    expect(acc("GST PAYMENT CPIN 26268000097178")).toBe("GSTOUT");
    expect(acc("NEFT/DR/TDS PAYMENT CHALLAN 281 CPIN 26102100011")).toBeNull();     // a TDS challan is not a GST payment
    expect(acc("ADVANCE TAX CHALLAN 280 CPIN 1")).toBeNull();
  });
  it("a chart without an account of that kind falls through (the merchant list decides, as before)", () => {
    expect(acc("POS GITHUB INC", freelancer)).toBeNull();
    expect(acc("SALARY TRANSFER JUL", freelancer)).toBeNull();
  });
  it("keywords are whole words, money in is not categorised, and two accounts of the same kind pick neither", () => {
    expect(acc("UPI/DR/628811920451/RZP*CABZONE/razorpay@icici")).toBeNull();          // 'cab' inside a word
    expect(categoryAccount("NEFT CR SALARY REFUND", "in", company)).toBeNull();
    expect(acc("POS GITHUB INC", [...company, { accountId: "SAAS", name: "SaaS tools", nature: "expense" }])).toBeNull();
  });
});
