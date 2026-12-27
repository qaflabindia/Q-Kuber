/**
 * GST and TDS setup from Tally (FIN-MIG-01, S8): duty heads, rates, party registration, and tax deducted in the income-tax
 * year per deductee are read; the plan says whether Kuber's tax reports will see the ledgers. Pure: parser and plan only.
 */
import { describe, expect, it } from "vitest";
import type { Account } from "@kuber/contracts";
import { buildPlan, parseTally, type MappingRow } from "@kuber/migration";

const opts = { fileHash: "t".repeat(64), purpose: "source" as const, asOf: null };
const wrap = (body: string) => `<?xml version="1.0"?><ENVELOPE><BODY><IMPORTDATA><REQUESTDATA>${body}</REQUESTDATA></IMPORTDATA></BODY></ENVELOPE>`;
const msg = (x: string) => `<TALLYMESSAGE>${x}</TALLYMESSAGE>`;
const ledger = (name: string, parent: string, extra = "") => msg(`<LEDGER NAME="${name}"><GUID>g-${name}</GUID><PARENT>${parent.replace("&", "&amp;")}</PARENT>${extra}</LEDGER>`);
const purchase = (n: string, date: string, party: string, net: string, tds: string) => msg(`<VOUCHER VCHTYPE="Journal"><GUID>v-${n}</GUID><DATE>${date}</DATE><VOUCHERTYPENAME>Journal</VOUCHERTYPENAME><VOUCHERNUMBER>${n}</VOUCHERNUMBER>` +
  `<ALLLEDGERENTRIES.LIST><LEDGERNAME>Professional Fees</LEDGERNAME><AMOUNT>-${(Number(net) + Number(tds)).toFixed(2)}</AMOUNT></ALLLEDGERENTRIES.LIST>` +
  `<ALLLEDGERENTRIES.LIST><LEDGERNAME>${party}</LEDGERNAME><AMOUNT>${net}</AMOUNT></ALLLEDGERENTRIES.LIST>` +
  `<ALLLEDGERENTRIES.LIST><LEDGERNAME>TDS Payable 194J</LEDGERNAME><AMOUNT>${tds}</AMOUNT></ALLLEDGERENTRIES.LIST></VOUCHER>`);
const BODY = ledger("Output CGST 9%", "Duties & Taxes", `<TAXTYPE>GST</TAXTYPE><GSTDUTYHEAD>Central Tax</GSTDUTYHEAD><RATEOFTAXCALCULATION>9</RATEOFTAXCALCULATION>`)
  + ledger("Output Tax Mystery", "Duties & Taxes", `<TAXTYPE>GST</TAXTYPE>`)
  + ledger("TDS Payable 194J", "Duties & Taxes", `<TAXTYPE>TDS</TAXTYPE><NATUREOFPAYMENT>Professional Fees</NATUREOFPAYMENT>`)
  + ledger("Professional Fees", "Indirect Expenses")
  + ledger("Rao Associates", "Sundry Creditors", `<PARTYGSTIN>33ABCDE1234F1Z5</PARTYGSTIN><INCOMETAXNUMBER>ABCDE1234F</INCOMETAXNUMBER><GSTREGISTRATIONTYPE>Regular</GSTREGISTRATIONTYPE><LEDSTATENAME>Tamil Nadu</LEDSTATENAME>`)
  + ledger("Kumar Consulting", "Sundry Creditors", `<GSTREGISTRATIONTYPE>Regular</GSTREGISTRATIONTYPE>`)
  + purchase("1", "20260110", "Rao Associates", "90000.00", "10000.00") + purchase("2", "20260220", "Rao Associates", "45000.00", "5000.00")
  + purchase("3", "20260301", "Kumar Consulting", "27000.00", "3000.00") + purchase("4", "20250215", "Rao Associates", "9000.00", "1000.00");   // last year: not counted
const acct = (accountId: string, name: string, taxonomyTag: string): Account => ({ accountId, name, nature: "liability", taxonomyTag, isGroupAccount: false, isContra: false, isControl: false, isCashLike: false, requiredDims: [] });
const row = (sourceKey: string, accountId: string): MappingRow => ({ sourceKey, accountId, partyId: null, newAccount: null, status: "approved" });
const plan = (mapping: MappingRow[] = [], accounts: Account[] = []) => {
  const x = parseTally(wrap(BODY), opts);
  return { x, plan: buildPlan(x, "2026-03-31", new Map(mapping.map((m) => [m.sourceKey, m])), new Map(accounts.map((a) => [a.accountId, a])), new Set(), ["masters", "opening_balances", "tax"]) };
};
const notes = (p: ReturnType<typeof plan>["plan"]) => p.problems.filter((q) => !q.blocking).map((q) => q.code);

describe("FIN-MIG-01 GST and TDS setup from Tally", () => {
  it("reads tax ledgers (type, duty head, rate, nature of payment) and party registration", () => {
    const { x } = plan();
    const by = Object.fromEntries(x.accounts.map((a) => [a.key, a.tax]));
    expect(by["Output CGST 9%"]).toEqual({ type: "gst", head: "cgst", ratePct: "9", nature: null });
    expect(by["TDS Payable 194J"]).toMatchObject({ type: "tds", nature: "Professional Fees" });
    expect(by["Professional Fees"]).toBeUndefined();
    expect(x.parties.find((q) => q.key === "Rao Associates")).toMatchObject({ gstType: "regular", state: "Tamil Nadu" });
  });

  it("adds up tax deducted in the income-tax year to the cut-off per deductee, leaving last year out", () => {
    const t = plan().plan.tax!;
    expect(t.tds.since).toBe("2025-04-01");
    expect(t.tds.deductees).toEqual([
      { partyKey: "Kumar Consulting", tds: 300000n, base: 3000000n, vouchers: 1, hasPan: false },
      { partyKey: "Rao Associates", tds: 1500000n, base: 15000000n, vouchers: 2, hasPan: true }]);
    expect(t.tds.ledgers).toEqual([{ key: "TDS Payable 194J", nature: "Professional Fees", target: null }]);
    expect(t.parties).toMatchObject({ total: 2, withGstin: 1, regular: 2 });
  });

  it("says what a person must fix: missing duty head, missing GSTIN or PAN, a GST account Kuber's returns would not read", () => {
    const n = notes(plan().plan);
    expect(n).toEqual(expect.arrayContaining(["gst_head_unknown", "party_gstin_missing", "tds_no_pan"]));
    expect(n).not.toContain("tax_account_not_recognised");               // nothing mapped yet
    const wrong = plan([row("Output CGST 9%", "OTHERLIAB")], [acct("OTHERLIAB", "Other liabilities", "BS.other_current_liabilities")]);
    expect(notes(wrong.plan)).toContain("tax_account_not_recognised");
    expect(wrong.plan.tax!.gstLedgers.find((g) => g.key === "Output CGST 9%")).toMatchObject({ target: "OTHERLIAB", recognised: false });
    const right = plan([row("Output CGST 9%", "GSTOUT")], [acct("GSTOUT", "Output GST", "BS.statutory_dues")]);
    expect(right.plan.tax!.gstLedgers.find((g) => g.key === "Output CGST 9%")).toMatchObject({ recognised: true });
    expect(notes(right.plan).filter((c) => c === "tax_account_not_recognised")).toEqual([]);
  });

  it("none of this blocks a load: tax setup is reported, never posted", () => {
    expect(plan().plan.problems.filter((q) => q.blocking && /tax|gst|tds/i.test(q.code))).toEqual([]);
  });
});
