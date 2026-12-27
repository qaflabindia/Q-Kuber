/**
 * Document understanding end to end (design 13.10, this pass's scope: purchase bills): a scanned
 * document is extracted (a fake DocumentExtractor test double — no real model call), validated,
 * classified with the same classify() the bank pipeline uses, queued as an N-line draft, and posts
 * through the same PostingRequested path a manually typed voucher does once a person approves it
 * and assigns the vendor's party.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { buildServer, type Cell } from "@kuber/core";
import type { DocumentExtractor, DocumentDraftRow } from "@kuber/agent";
import type { ExtractedDocument } from "@kuber/contracts";
import { CORE_AUTH_SECRET, enrol, signedInject, startCell } from "./helpers.ts";

const T = "docs-co", B = "main", OWNER = "owner:laksh", ENTITY = "ent-a";
const clock = { value: "2026-10-25" };
let cell: Cell, stop: () => Promise<void>;

const goodBill: ExtractedDocument = {
  documentType: "purchase_bill", vendor: { name: "Beta Hosting Pvt Ltd", gstin: "29AAAPL1234C1ZK" },
  docNumber: "INV-77", docDate: "2026-10-20",
  lines: [{ description: "Web hosting services, October", amount: "1000000", taxRate: 18 }],
  taxableValue: "1000000", cgst: "90000", sgst: "90000", total: "1180000",
  fieldConfidence: { total: 0.95, vendor: 0.92, docDate: 0.9, vendorGstin: 0.9 },
};

/** A test double: returns whatever `next` holds, or null (as a real extractor does on an unreadable document). */
let next: { extraction: ExtractedDocument; modelVersion: string } | null = null;
const fakeExtractor: DocumentExtractor = { extract: async () => next };

beforeAll(async () => {
  ({ cell, stop } = await startCell(clock, { documentExtractor: fakeExtractor }));
  await enrol(cell, T, [OWNER]);
  await cell.identity.setSettings(T, OWNER, { soloOwner: true, sodLimitPaise: null });
  await cell.gl.openBook(T, B, ENTITY, "freelancer", OWNER);
  await cell.parties.register(T, OWNER, { partyId: "V-BETA", entityId: ENTITY, kind: "vendor", name: "Beta Hosting Pvt Ltd" });
  await cell.settle();
});
afterAll(async () => { await stop(); });

const submitAndSettle = async (filename: string) => {
  const r = await cell.channels.submitDocument(T, B, Buffer.from(`fake bytes for ${filename}`), "image/jpeg", OWNER, filename);
  await cell.settle();
  return r;
};
const queued = async (): Promise<DocumentDraftRow[]> => (await cell.agent.documentDrafts(T, B)).filter((d) => d.status === "queued");

describe("document understanding: a purchase bill, scanned to posted", () => {
  it("a clean bill is extracted, validated and queued as a 3-line draft, classified from the line-item text", async () => {
    next = { extraction: goodBill, modelVersion: "test/1" };
    await submitAndSettle("bill-1.jpg");
    const drafts = await queued();
    expect(drafts).toHaveLength(1);
    const d = drafts[0]!;
    expect(d.proposal.voucherType).toBe("purchase");
    expect(d.proposal.lines.map((l) => [l.accountId, l.amount])).toEqual([
      ["BIZEXP", "1000000"],   // classified from "hosting" in the line-item text (merchant keyword), same as a bank statement would be
      ["GSTIN", "180000"],     // cgst + sgst
      ["CREDITORS", "-1180000"],
    ]);
    expect(d.checks.every((c) => c.ok)).toBe(true);
    expect(d.overallConfidence).toBeGreaterThan(0.5);
  });

  it("resubmitting the identical bytes is a duplicate: nothing new is queued", async () => {
    const before = (await queued()).length;
    const r = await submitAndSettle("bill-1.jpg");
    expect(r.duplicate).toBe(true);
    expect((await queued()).length).toBe(before);
  });

  it("approving without a party on the Trade payables line is refused, the same rule a manual voucher follows", async () => {
    const d = (await queued())[0]!;
    await expect(cell.agent.approveDocumentDraft(T, d.draftId, OWNER, {})).rejects.toThrow(/needs a party/);
  });

  it("approving with the vendor's party posts exactly the draft's lines, and the draft is no longer queued", async () => {
    const d = (await queued())[0]!;
    const seq = (await cell.gl.state(T, B)).seq;
    const { journalId } = await cell.agent.approveDocumentDraft(T, d.draftId, OWNER, { 2: "V-BETA" });
    await cell.settle();
    expect((await queued())).toHaveLength(0);
    const state = await cell.gl.state(T, B);
    expect(state.seq).toBe(seq + 1);
    const j = state.journals.get(journalId)!;
    expect(j.lines.map((l) => [l.accountId, l.amount, l.partyId ?? null])).toEqual([
      ["BIZEXP", "1000000", null], ["GSTIN", "180000", null], ["CREDITORS", "-1180000", "V-BETA"],
    ]);
  });

  it("a bill that fails validation (lines do not add up) still queues, blocked, with the failure shown, not silently dropped", async () => {
    next = { extraction: { ...goodBill, docNumber: "INV-78", lines: [{ description: "Web hosting, wrong amount", amount: "1" }] }, modelVersion: "test/1" };
    await submitAndSettle("bill-2.jpg");
    const d = (await queued()).find((x) => x.extraction.docNumber === "INV-78")!;
    expect(d).toBeDefined();
    expect(d.checks.some((c) => !c.ok && c.blocking)).toBe(true);
    const seq = (await cell.gl.state(T, B)).seq;
    await expect(cell.agent.approveDocumentDraft(T, d.draftId, OWNER, { 2: "V-BETA" }))
      .rejects.toMatchObject({ code: "document_blocked" });
    await cell.settle();
    expect((await cell.gl.state(T, B)).seq).toBe(seq);
    expect((await queued()).some(row => row.draftId === d.draftId)).toBe(true);
  });

  it("a document type this build cannot post (a GRN) is still extracted and queued, flagged as not yet draftable, never guessing a posting", async () => {
    next = { extraction: { ...goodBill, documentType: "grn", docNumber: "GRN-1" }, modelVersion: "test/1" };
    await submitAndSettle("grn-1.jpg");
    const d = (await queued()).find((x) => x.extraction.docNumber === "GRN-1")!;
    expect(d).toBeDefined();
    expect(d.proposal.lines).toEqual([]);
    expect(d.checks.find((c) => c.label.includes("become a draft voucher"))).toMatchObject({ ok: false, blocking: true });
  });

  it.each(["tax_certificate", "other"] as const)("evidence-only document type %s is retained for review and never guessed into a posting", async (documentType) => {
    next = { extraction: { ...goodBill, documentType, docNumber: `${documentType}-1` }, modelVersion: "test/1" };
    await submitAndSettle(`${documentType}-1.jpg`);
    const d = (await queued()).find((x) => x.extraction.docNumber === `${documentType}-1`)!;
    expect(d).toBeDefined();
    expect(d.proposal.lines).toEqual([]);
    expect(d.checks.find((c) => c.label.includes("become a draft voucher"))).toMatchObject({ ok: false, blocking: true });
  });

  it("when the extractor returns nothing (an unreadable document), nothing is queued and nothing throws", async () => {
    const before = (await queued()).length;
    next = null;
    await submitAndSettle("unreadable.jpg");
    expect((await queued()).length).toBe(before);
  });

  it("rejecting a queued draft closes it without posting", async () => {
    next = { extraction: { ...goodBill, docNumber: "INV-99" }, modelVersion: "test/1" };
    await submitAndSettle("bill-3.jpg");
    const d = (await queued()).find((x) => x.extraction.docNumber === "INV-99")!;
    await cell.agent.rejectDocumentDraft(T, d.draftId, OWNER, "duplicate of a bill already entered by hand");
    expect((await queued()).find((x) => x.draftId === d.draftId)).toBeUndefined();
  });
});

it("stages the supplied reading of a bill image once and posts its verified amounts after approval", async () => {
  const app = buildServer(cell, { auth: { secret: CORE_AUTH_SECRET } });
  const request = signedInject(app);
  const bytes = readFileSync(new URL("./fixtures/documents/handwritten-style-bill.png", import.meta.url));
  const transcription = {
    documentType: "purchase_bill", vendorName: "Beta Hosting Pvt Ltd", vendorGstin: "", docNumber: "HB-27", docDate: "2026-10-20",
    direction: "", instrumentAccount: "", paymentMethod: "", reference: "", challanNumber: "", chequeNumber: "",
    lines: [{ description: "Web hosting, one month", quantity: "", rate: "", amount: "800.00", taxRate: "" }],
    taxableValue: "800.00", cgst: "72.00", sgst: "72.00", igst: "", total: "944.00",
    readingIssues: [], fieldConfidence: [{ field: "total", confidence: 1 }],
  };
  const post = (path: string, payload: unknown) => request({ tenant: T, principal: OWNER, method: "POST", url: "/v1/tenants/" + T + path, payload });
  const upload = () => post("/books/main/documents", { base64: bytes.toString("base64"), contentType: "image/png", filename: "HB-27.png", transcription });
  try {
    next = null;
    const seq = (await cell.gl.state(T, B)).seq;
    const responses = await Promise.all([upload(), upload()]);
    expect(responses.map(r => r.statusCode).sort()).toEqual([200, 202]);
    const { docId } = responses[0]!.json();
    expect(responses[1]!.json().docId).toBe(docId);
    await cell.settle();
    expect((await cell.channels.documentOriginal(T, docId))?.base64).toBe(bytes.toString("base64"));
    const staged = (await queued()).filter(row => row.docId === docId);
    expect(staged).toHaveLength(1);
    expect(staged[0]!.extraction).toMatchObject({ docNumber: "HB-27", total: "94400", cgst: "7200", sgst: "7200" });
    expect((await cell.gl.state(T, B)).seq).toBe(seq);
    const decision = await post("/document-drafts/" + staged[0]!.draftId + "/approve", { partyByLine: { 2: "V-BETA" } });
    expect(decision.statusCode).toBe(202);
    await cell.settle();
    const ledger = await cell.gl.state(T, B);
    expect(ledger.seq).toBe(seq + 1);
    expect(ledger.journals.get(decision.json().journalId)?.lines.map(l => [l.accountId, l.amount])).toEqual([
      ["BIZEXP", "80000"], ["GSTIN", "14400"], ["CREDITORS", "-94400"],
    ]);
  } finally { await app.close(); }
});
