import { describe, expect, it } from "vitest";
import type { ExtractedDocument } from "@kuber/contracts";
import { documentVoucherLines } from "@kuber/agent";

const accounts = new Set(["BIZEXP", "SALES", "FEES", "CREDITORS", "DEBTORS", "BANK", "CASH", "GSTIN", "GSTOUT", "TDS"]);
const base: ExtractedDocument = {
  documentType: "purchase_bill",
  vendor: { name: "Acme Traders" },
  docNumber: "DOC-1",
  docDate: "2026-10-20",
  lines: [{ description: "Office supplies", amount: "1000000" }],
  taxableValue: "1000000",
  total: "1180000",
  cgst: "90000",
  sgst: "90000",
  fieldConfidence: { total: 0.95 },
};

const ids = (x: ExtractedDocument, classified = "BIZEXP") => documentVoucherLines(x, classified, accounts)?.lines.map((l) => [l.accountId, l.amount]);

describe("raw document voucher staging", () => {
  it("builds a purchase bill with input tax and payables", () => {
    expect(ids(base)).toEqual([["BIZEXP", "1000000"], ["GSTIN", "180000"], ["CREDITORS", "-1180000"]]);
  });

  it("builds an expense bill with the expense voucher channel", () => {
    expect(ids({ ...base, documentType: "expense_bill" })).toEqual([["BIZEXP", "1000000"], ["GSTIN", "180000"], ["CREDITORS", "-1180000"]]);
  });

  it("builds a sales invoice with receivables, revenue and output tax", () => {
    expect(ids({ ...base, documentType: "sales_invoice" }, "SALES")).toEqual([["DEBTORS", "1180000"], ["SALES", "-1000000"], ["GSTOUT", "-180000"]]);
  });

  it("builds income, receipt and payment documents with deterministic bank signs", () => {
    expect(ids({ ...base, documentType: "income_receipt", taxableValue: undefined, cgst: undefined, sgst: undefined, total: "500000" }, "FEES"))
      .toEqual([["BANK", "500000"], ["FEES", "-500000"]]);
    expect(ids({ ...base, documentType: "receipt", direction: "in", total: "500000", taxableValue: undefined, cgst: undefined, sgst: undefined }))
      .toEqual([["BANK", "500000"], ["DEBTORS", "-500000"]]);
    expect(ids({ ...base, documentType: "payment", direction: "out", total: "500000", taxableValue: undefined, cgst: undefined, sgst: undefined }))
      .toEqual([["CREDITORS", "500000"], ["BANK", "-500000"]]);
  });

  it("routes challans through known statutory liability accounts", () => {
    expect(ids({ ...base, documentType: "bank_challan", direction: "out", total: "250000", taxableValue: undefined, cgst: undefined, sgst: undefined }))
      .toEqual([["GSTOUT", "250000"], ["BANK", "-250000"]]);
    expect(ids({ ...base, documentType: "remittance_challan", direction: "out", total: "100000", taxableValue: undefined, cgst: undefined, sgst: undefined }))
      .toEqual([["TDS", "100000"], ["BANK", "-100000"]]);
  });

  it("handles cheques and returns, while refusing an ambiguous cheque", () => {
    expect(ids({ ...base, documentType: "cheque", direction: "in", total: "500000", taxableValue: undefined, cgst: undefined, sgst: undefined }))
      .toEqual([["BANK", "500000"], ["DEBTORS", "-500000"]]);
    expect(ids({ ...base, documentType: "purchase_return" })).toEqual([["CREDITORS", "1180000"], ["BIZEXP", "-1000000"], ["GSTIN", "-180000"]]);
    expect(ids({ ...base, documentType: "sales_return" }, "SALES")).toEqual([["SALES", "1000000"], ["GSTOUT", "180000"], ["DEBTORS", "-1180000"]]);
    expect(ids({ ...base, documentType: "cheque", total: "500000", taxableValue: undefined, cgst: undefined, sgst: undefined })).toBeUndefined();
  });
});
