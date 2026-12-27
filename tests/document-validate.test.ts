/**
 * Document understanding, "Validate" step (design 13.10): deterministic checks on an extraction,
 * with no database and no model — @kuber/channels/document-validate.ts in isolation.
 */
import { describe, expect, it } from "vitest";
import type { ExtractedDocument } from "@kuber/contracts";
import { documentChecks, duplicateDocumentCheck, gstinCheckDigitValid, overallConfidence, validateExtraction } from "@kuber/channels";

const VALID_GSTIN = "29AAAPL1234C1ZK";

const base: ExtractedDocument = {
  documentType: "purchase_bill", vendor: { name: "Acme Traders", gstin: VALID_GSTIN },
  docNumber: "INV-100", docDate: "2026-09-15",
  lines: [{ description: "Office chairs", amount: "1000000" }],
  taxableValue: "1000000", cgst: "90000", sgst: "90000", total: "1180000",
  fieldConfidence: { total: 0.95, vendor: 0.9, docDate: 0.9 },
};

describe("GSTIN check digit", () => {
  it("accepts a well-formed GSTIN with a correct check digit", () => expect(gstinCheckDigitValid(VALID_GSTIN)).toBe(true));
  it("rejects a wrong check digit", () => expect(gstinCheckDigitValid(VALID_GSTIN.slice(0, 14) + "A")).toBe(false));
  it("rejects the wrong shape", () => { expect(gstinCheckDigitValid("not-a-gstin")).toBe(false); expect(gstinCheckDigitValid("29AAAPL1234C1Z")).toBe(false); });
});

describe("validateExtraction", () => {
  it("a correct bill passes every check", () => {
    const checks = validateExtraction(base, null);
    expect(checks.every((c) => c.ok)).toBe(true);
  });
  it("blocks when line amounts do not add up to the taxable value", () => {
    const bad: ExtractedDocument = { ...base, lines: [{ description: "Office chairs", amount: "500000" }] };
    const checks = validateExtraction(bad, null);
    const c = checks.find((x) => x.label.includes("add up"));
    expect(c).toMatchObject({ ok: false, blocking: true });
  });
  it("blocks when taxable value plus tax does not equal the total", () => {
    const bad: ExtractedDocument = { ...base, total: "5000000" };
    const checks = validateExtraction(bad, null);
    const c = checks.find((x) => x.label.includes("equals the document total"));
    expect(c).toMatchObject({ ok: false, blocking: true });
  });
  it("blocks when the document date is outside the open period", () => {
    const checks = validateExtraction(base, { from: "2026-10-01", to: "2026-10-31" });
    const c = checks.find((x) => x.label.includes("open period"));
    expect(c).toMatchObject({ ok: false, blocking: true });
  });
  it("blocks when no date was extracted at all", () => {
    const bad: ExtractedDocument = { ...base, docDate: undefined };
    const checks = validateExtraction(bad, null);
    expect(checks.find((x) => x.label.includes("date could be read"))).toMatchObject({ ok: false, blocking: true });
  });
  it("blocks an empty line list", () => {
    const bad: ExtractedDocument = { ...base, lines: [] };
    expect(validateExtraction(bad, null).find((x) => x.label.includes("At least one line"))).toMatchObject({ ok: false, blocking: true });
  });
  it("flags a malformed vendor GSTIN as non-blocking (a person can still fix the party manually)", () => {
    const bad: ExtractedDocument = { ...base, vendor: { name: "Acme Traders", gstin: "not-a-gstin" } };
    const c = validateExtraction(bad, null).find((x) => x.label.includes("GSTIN"));
    expect(c).toMatchObject({ ok: false, blocking: false });
  });
  it("tolerates ±1 paisa rounding on line totals", () => {
    const rounded: ExtractedDocument = { ...base, taxableValue: "1000001" };
    expect(validateExtraction(rounded, null).find((x) => x.label.includes("add up"))).toMatchObject({ ok: true });
  });
});

describe("duplicateDocumentCheck", () => {
  it("blocks when a matching document already posted this year", () => expect(duplicateDocumentCheck(true)).toMatchObject({ ok: false, blocking: true }));
  it("passes when nothing matches", () => expect(duplicateDocumentCheck(false)).toMatchObject({ ok: true }));
});

describe("overallConfidence", () => {
  it("is the mean of the field confidences when the vendor was read", () => expect(overallConfidence(base)).toBeCloseTo((0.95 + 0.9 + 0.9) / 3, 5));
  it("is penalised when no vendor was read at all", () => {
    const noVendor: ExtractedDocument = { ...base, vendor: undefined };
    expect(overallConfidence(noVendor)).toBeLessThan(overallConfidence(base));
  });
});

describe("documentChecks", () => {
  it("flags a non-draftable document type as blocking, even when the extraction itself is clean", () => {
    const grn: ExtractedDocument = { ...base, documentType: "grn" };
    const checks = documentChecks(grn, false, false, null);
    expect(checks.find((c) => c.label.includes("become a draft"))).toMatchObject({ ok: false, blocking: true });
  });
  it("flags a missing chart-of-accounts requirement when the type is draftable but lines could not be built", () => {
    const checks = documentChecks(base, true, false, null);
    expect(checks.find((c) => c.label.includes("accounts this bill needs"))).toMatchObject({ ok: false, blocking: true });
  });
  it("adds no extra check when the document was actually built into a draft", () => {
    const checks = documentChecks(base, true, true, null);
    expect(checks.every((c) => c.ok)).toBe(true);
  });
});
