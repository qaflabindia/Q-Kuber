/**
 * The document reader's answer format (apps/core/src/document-extractor.ts). On 22 Nov 2026 Anthropic
 * rejected the old format with "Schema is too complex" (many optional fields and an open confidence map),
 * so no scanned document could be read. These checks keep the format inside what structured outputs
 * accept, and keep the mapping back to the unchanged ExtractedDocument contract. No model call is made.
 */
import { describe, expect, it } from "vitest";
import { ExtractedDocument } from "@kuber/contracts";
import { DOCUMENT_TIMEOUT_MS, modelOutputFormat, toExtractedDocument } from "../apps/core/src/document-extractor.ts";

type JsonSchema = { type?: string; properties?: Record<string, JsonSchema>; required?: string[]; items?: JsonSchema;
  additionalProperties?: unknown; anyOf?: JsonSchema[]; $defs?: Record<string, JsonSchema> };

/** Every object schema in the tree, with its path. */
function objects(s: JsonSchema, path = "$"): [string, JsonSchema][] {
  const out: [string, JsonSchema][] = s.type === "object" ? [[path, s]] : [];
  for (const [k, v] of Object.entries(s.properties ?? {})) out.push(...objects(v, `${path}.${k}`));
  if (s.items) out.push(...objects(s.items, `${path}[]`));
  for (const [i, v] of (s.anyOf ?? []).entries()) out.push(...objects(v, `${path}|${i}`));
  for (const [k, v] of Object.entries(s.$defs ?? {})) out.push(...objects(v, `$defs.${k}`));
  return out;
}

const blank = { readingIssues: [], vendorName: "", vendorGstin: "", docNumber: "", docDate: "", direction: "" as const, instrumentAccount: "",
  paymentMethod: "", reference: "", challanNumber: "", chequeNumber: "", taxableValue: "", cgst: "", sgst: "", igst: "" };

describe("document reader answer format", () => {
  const schema = modelOutputFormat().schema as JsonSchema;

  it("has no optional fields, no unions and no open maps", () => {
    const found = objects(schema);
    expect(found.length).toBeGreaterThanOrEqual(3);                       // the answer, a line, a confidence pair
    for (const [path, o] of found) {
      expect(o.additionalProperties, path).toBe(false);
      expect([...(o.required ?? [])].sort(), path).toEqual(Object.keys(o.properties ?? {}).sort());
      for (const [k, v] of Object.entries(o.properties ?? {})) expect(v.anyOf, `${path}.${k}`).toBeUndefined();
    }
  });

  it("maps a full answer to the same ExtractedDocument as before", () => {
    const doc = toExtractedDocument({ ...blank, documentType: "purchase_bill", vendorName: " Acme Travels ", vendorGstin: "29ABCDE1234F1Z5",
      docNumber: "INV-7", docDate: "2026-11-03", direction: "out", taxableValue: "1,000.00", igst: "180", total: "1,180.00",
      lines: [{ description: "Flight", quantity: "1", rate: "1000", amount: "1,000.00", taxRate: "18%" }],
      fieldConfidence: [{ field: "total", confidence: 0.98 }, { field: "vendorName", confidence: 1.4 }, { field: " ", confidence: 0.5 }] });
    expect(ExtractedDocument.safeParse(doc).success).toBe(true);
    expect(doc.vendor).toEqual({ name: "Acme Travels", gstin: "29ABCDE1234F1Z5" });
    expect(doc.docDate).toBe("2026-11-03");
    expect(doc.direction).toBe("out");
    expect(doc.total).toBe("118000");
    expect(doc.igst).toBe("18000");
    expect(doc.lines).toEqual([{ description: "Flight", quantity: "1", rate: "100000", amount: "100000", taxRate: 18 }]);
    expect(doc.fieldConfidence).toEqual({ total: 0.98, vendorName: 1 });
  });

  it("treats empty strings as not printed, never as values", () => {
    const doc = toExtractedDocument({ ...blank, documentType: "receipt", total: "250", docDate: "03/11/2026",
      lines: [{ description: "Cash", quantity: "", rate: "", amount: "250", taxRate: "" }], fieldConfidence: [] });
    expect(ExtractedDocument.safeParse(doc).success).toBe(true);
    expect(doc.vendor).toBeUndefined();
    expect(doc.direction).toBeUndefined();
    expect(doc.docDate).toBeUndefined();                                   // not ISO: left for a person, never guessed
    expect(doc.docNumber).toBeUndefined();
    expect(doc.igst).toBeUndefined();
    expect(doc.lines[0]).toEqual({ description: "Cash", quantity: undefined, rate: undefined, amount: "25000", taxRate: undefined });
  });

  it("gives a PDF read more than the old 30 seconds", () => {
    expect(DOCUMENT_TIMEOUT_MS).toBeGreaterThanOrEqual(120_000);
  });
});

describe("handwritten bill readings", () => {
  const bill = { ...blank, docDate: "2026-10-20", documentType: "purchase_bill" as const,
    total: "1,25,000", lines: [{ description: "Goods", quantity: "", rate: "", amount: "125,000", taxRate: "" }], fieldConfidence: [] };

  it("accepts Indian and Western digit grouping", () => {
    const x = toExtractedDocument(bill);
    expect(x.total).toBe("12500000");
    expect(x.lines[0]?.amount).toBe(x.total);
    expect(x.readingIssues).toBeUndefined();
  });

  it("flags ambiguous decimal separators, illegible rates and missing line amounts", () => {
    for (const [amount, taxRate] of [["12,50", ""], ["10", "1?"], ["", "9"]]) {
      const x = toExtractedDocument({ ...bill, lines: [{ ...bill.lines[0]!, amount: amount!, taxRate: taxRate! }] });
      expect(x.readingIssues).toContain("unclear_entry");
    }
  });
});
