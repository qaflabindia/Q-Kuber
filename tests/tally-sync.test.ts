/**
 * Tally files that arrive again and again (FIN-MIG-01/02, design 16.7): a renamed ledger keeps its identity,
 * vouchers that must not post are left out and counted, and both spellings of Tally's entry lists are read.
 * Pure: parser and history matching only, no database.
 */
import { describe, expect, it } from "vitest";
import { excludedByReason, mergeExtracts, parseTally, reconcileTally, voucherTypeClass, type Extract } from "@kuber/migration";

const opts = (h: string) => ({ fileHash: h.padEnd(64, "0"), purpose: "source" as const, asOf: null });
const wrap = (body: string) => `<?xml version="1.0"?><ENVELOPE><HEADER><TALLYREQUEST>Import Data</TALLYREQUEST></HEADER><BODY><IMPORTDATA><REQUESTDATA>${body}</REQUESTDATA></IMPORTDATA></BODY></ENVELOPE>`;
const msg = (x: string) => `<TALLYMESSAGE xmlns:UDF="TallyUDF">${x}</TALLYMESSAGE>`;
const ledger = (name: string, guid: string | null, parent: string, ob = "") =>
  msg(`<LEDGER NAME="${name}">${guid ? `<GUID>${guid}</GUID>` : ""}<PARENT>${parent}</PARENT>${ob ? `<OPENINGBALANCE>${ob}</OPENINGBALANCE>` : ""}</LEDGER>`);
const entries = (tag: string, a: string, b: string, amt: string) =>
  `<${tag}><LEDGERNAME>${a}</LEDGERNAME><AMOUNT>-${amt}</AMOUNT></${tag}><${tag}><LEDGERNAME>${b}</LEDGERNAME><AMOUNT>${amt}</AMOUNT></${tag}>`;
const voucher = (guid: string, type: string, extra = "", tag = "ALLLEDGERENTRIES.LIST", a = "Sharma Traders", b = "Sales", amt = "1000.00") =>
  msg(`<VOUCHER VCHTYPE="${type}"><GUID>${guid}</GUID><DATE>20260405</DATE><VOUCHERTYPENAME>${type}</VOUCHERTYPENAME><VOUCHERNUMBER>${guid}</VOUCHERNUMBER>${extra}${entries(tag, a, b, amt)}</VOUCHER>`);
const file = (h: string, body: string) => parseTally(wrap(body), opts(h));
/** Import files in order the way the service does: settle each against what came before. */
const importAll = (...files: Extract[]) => {
  const done: Extract[] = [];
  for (const f of files) { reconcileTally(f, done.length ? mergeExtracts("tally", done) : null); done.push(f); }
  return { parts: done, merged: mergeExtracts("tally", done) };
};
const BASE = ledger("Sales", "g-sales", "Sales Accounts") + ledger("Bank", "g-bank", "Bank Accounts");

describe("FIN-MIG-01 a ledger renamed in Tally keeps its identity across imports", () => {
  it("same GUID under a new name: one account, the key and mapping unchanged, the rename reported", () => {
    const first = file("a", BASE + ledger("Sharma Traders", "g-sharma", "Sundry Debtors", "-5000.00") + voucher("v1", "Sales"));
    const second = file("b", BASE + ledger("Sharma and Sons", "g-sharma", "Sundry Debtors") + voucher("v2", "Sales", "", "ALLLEDGERENTRIES.LIST", "Sharma and Sons"));
    const { merged, parts } = importAll(first, second);
    const accs = merged.accounts.filter((a) => a.guid === "g-sharma");
    expect(accs).toHaveLength(1);
    expect(accs[0]).toMatchObject({ key: "Sharma Traders", name: "Sharma and Sons", aliases: ["Sharma Traders"] });
    expect(parts[1]!.renames).toEqual([{ key: "Sharma Traders", from: "Sharma Traders", to: "Sharma and Sons" }]);
    expect(merged.parties.filter((p) => p.name.startsWith("Sharma"))).toHaveLength(1);
    // Both vouchers post to the one key.
    expect(new Set(merged.vouchers.flatMap((v) => v.lines.map((l) => l.accountKey)).filter((k) => k.startsWith("Sharma")))).toEqual(new Set(["Sharma Traders"]));
    expect(merged.openingBalances.filter((b) => b.accountKey === "Sharma Traders")).toHaveLength(1);
  });

  it("a day book that still uses the old name resolves through the aliases, and open bills follow the party key", () => {
    const first = file("a", BASE + ledger("Sharma Traders", "g-sharma", "Sundry Debtors"));
    const second = file("b", ledger("Sharma and Sons", "g-sharma", "Sundry Debtors"));
    const oldName = file("c", voucher("v9", "Sales", "", "ALLLEDGERENTRIES.LIST", "Sharma Traders"));
    const { merged } = importAll(first, second, oldName);
    expect(merged.vouchers[0]!.lines.map((l) => l.accountKey)).toContain("Sharma Traders");
    expect(merged.problems.filter((p) => /no ledger master/.test(p))).toEqual([]);
  });

  it("a name reused by a different GUID is a new account, not the old one", () => {
    const first = file("a", ledger("Sharma Traders", "g-old", "Sundry Debtors"));
    const second = file("b", ledger("Sharma Traders", "g-new", "Sundry Debtors"));
    const { merged } = importAll(first, second);
    expect(merged.accounts.map((a) => a.key).sort()).toEqual(["Sharma Traders", "Sharma Traders#g-new"]);
  });

  it("a project imported before GUIDs were read keeps its keys: the same name matches and the GUID is attached", () => {
    const legacy = file("a", ledger("Sharma Traders", null, "Sundry Debtors"));
    const later = file("b", ledger("Sharma Traders", "g-sharma", "Sundry Debtors"));
    const { merged } = importAll(legacy, later);
    expect(merged.accounts).toHaveLength(1);
    expect(merged.accounts[0]).toMatchObject({ key: "Sharma Traders", guid: "g-sharma" });
  });

  it("a voucher naming a ledger no file defines is reported (the mapping gate then blocks the load)", () => {
    const { merged } = importAll(file("a", voucher("v1", "Sales", "", "ALLLEDGERENTRIES.LIST", "Nobody Ltd")));
    expect(merged.problems.some((p) => /"Nobody Ltd".*no ledger master/.test(p))).toBe(true);
  });
});

describe("FIN-MIG-01 vouchers that must not post are left out, with a reason, and the counts add up", () => {
  const types = msg(`<VOUCHERTYPE NAME="Sales-Export"><PARENT>Sales</PARENT></VOUCHERTYPE>`) + msg(`<VOUCHERTYPE NAME="Quote"><PARENT>Sales Order</PARENT></VOUCHERTYPE>`);
  const day = file("d", types + BASE +
    voucher("ok", "Sales") + voucher("canc", "Sales", "<ISCANCELLED>Yes</ISCANCELLED>") + voucher("del", "Sales", "<ISDELETED>Yes</ISDELETED>") +
    voucher("opt", "Journal", "<ISOPTIONAL>Yes</ISOPTIONAL>") + voucher("pd", "Receipt", "<ISPOSTDATED>Yes</ISPOSTDATED>") +
    voucher("memo", "Memorandum") + voucher("so", "Sales Order") + voucher("dn", "Delivery Note") + voucher("rev", "Reversing Journal") +
    voucher("exp", "Sales-Export") + voucher("quote", "Quote") + voucher("mystery", "Sales Special"));
  const byGuid = (x: Extract) => new Map(x.vouchers.map((v) => [v.key, v]));

  it("each reason is recorded and only a posting voucher posts", () => {
    const { merged } = importAll(day);
    const v = byGuid(merged);
    expect(v.get("ok")).toMatchObject({ cancelled: false });
    expect(v.get("ok")!.excluded).toBeUndefined();
    expect(["canc", "del", "opt", "pd", "memo", "so", "dn", "rev", "quote", "mystery"].map((k) => v.get(k)!.excluded)).toEqual(
      ["cancelled", "deleted", "optional", "postdated", "memorandum", "non_accounting", "non_accounting", "reversing", "non_accounting", "unknown_type"]);
    for (const k of ["canc", "del", "opt", "pd", "memo", "so", "dn", "rev", "quote", "mystery"]) expect(v.get(k)!.cancelled).toBe(true);
  });

  it("a user-defined type posts through its master's parent; an undefined type is not guessed and is reported", () => {
    const { merged } = importAll(day);
    expect(byGuid(merged).get("exp")).toMatchObject({ cancelled: false });
    expect(merged.problems.some((p) => /"Sales Special" is not defined by any file/.test(p))).toBe(true);
  });

  it("a type an earlier file defined settles a later day book that does not repeat the masters", () => {
    const masters = file("m", types + BASE);
    const later = file("n", voucher("late", "Sales-Export") + voucher("lateq", "Quote"));
    const { merged } = importAll(masters, later);
    const v = byGuid(merged);
    expect(v.get("late")).toMatchObject({ cancelled: false });
    expect(v.get("lateq")!.excluded).toBe("non_accounting");
    expect(merged.problems.filter((p) => /not defined by any file/.test(p))).toEqual([]);
  });

  it("posting plus excluded equals the vouchers read, by reason with the debit total", () => {
    const { merged } = importAll(day);
    const ex = excludedByReason(merged.vouchers);
    const excluded = Object.values(ex).reduce((n, e) => n + e.count, 0);
    expect(merged.vouchers.filter((v) => !v.cancelled).length + excluded).toBe(merged.vouchers.length);
    expect(ex.non_accounting).toEqual({ count: 3, amount: "300000" });
    expect(ex.optional).toEqual({ count: 1, amount: "100000" });
  });

  it("voucherTypeClass follows parents and survives a cycle", () => {
    expect(voucherTypeClass("A", [{ name: "A", parent: "B" }, { name: "B", parent: "Purchase" }])).toBe("post");
    expect(voucherTypeClass("A", [{ name: "A", parent: "B" }, { name: "B", parent: "A" }])).toBeNull();
    expect(voucherTypeClass("  delivery   NOTE ", [])).toBe("non_accounting");
  });
});

describe("FIN-MIG-01 both spellings of Tally's entry lists are read, and the edit counter is kept", () => {
  it("LEDGERENTRIES.LIST and ALLLEDGERENTRIES.LIST give the same lines", () => {
    const all = file("a", BASE + voucher("v", "Sales", "", "ALLLEDGERENTRIES.LIST"));
    const plain = file("b", BASE + voucher("v", "Sales", "", "LEDGERENTRIES.LIST"));
    expect(plain.vouchers[0]!.lines).toEqual(all.vouchers[0]!.lines);
    expect(plain.vouchers[0]!.lines).toHaveLength(2);
  });
  it("the accounting allocations of item lines are read under INVENTORYENTRIES.LIST as under ALLINVENTORYENTRIES.LIST", () => {
    const inv = (tag: string) => file("c", BASE + msg(`<VOUCHER VCHTYPE="Sales"><GUID>iv</GUID><DATE>20260405</DATE><VOUCHERTYPENAME>Sales</VOUCHERTYPENAME><VOUCHERNUMBER>1</VOUCHERNUMBER>` +
      `<ALLLEDGERENTRIES.LIST><LEDGERNAME>Bank</LEDGERNAME><AMOUNT>-118.00</AMOUNT></ALLLEDGERENTRIES.LIST>` +
      `<${tag}><STOCKITEMNAME>Valve</STOCKITEMNAME><ACCOUNTINGALLOCATIONS.LIST><LEDGERNAME>Sales</LEDGERNAME><AMOUNT>118.00</AMOUNT></ACCOUNTINGALLOCATIONS.LIST></${tag}></VOUCHER>`));
    expect(inv("INVENTORYENTRIES.LIST").vouchers[0]!.lines).toEqual(inv("ALLINVENTORYENTRIES.LIST").vouchers[0]!.lines);
    expect(inv("INVENTORYENTRIES.LIST").vouchers[0]!.lines).toHaveLength(2);
  });
  it("ALTERID is kept with the voucher", () => {
    const x = file("a", BASE + voucher("v", "Sales", "<ALTERID> 42 </ALTERID>"));
    expect(x.vouchers[0]!.alterId).toBe("42");
  });
});
