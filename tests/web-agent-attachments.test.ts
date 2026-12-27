import { describe, it, expect, beforeEach } from "vitest";

// Agent-chat attachments: a file reaches the agent only through an approved parser (document reader or statement
// import), never as raw bytes, and the agent is told what that parser did.
const calls: { op: string; args: unknown[] }[] = [];
const client = {
  statement: async (...args: unknown[]) => { calls.push({ op: "statement", args }); return { accepted: 12, skipped: 1, duplicate: false }; },
  submitDocument: async (...args: unknown[]) => { calls.push({ op: "submitDocument", args }); return { docId: "doc-1", duplicate: false }; },
};

const { attach, classify, AttachmentError } = await import("../apps/web/src/lib/server/attachments.ts");
const { attachProblem, withAttachmentContext } = await import("../apps/web/src/lib/attach.ts");

const mb = (n: number) => n * 1024 * 1024;

describe("agent chat attachments", () => {
  beforeEach(() => { calls.length = 0; });

  it("routes CSV statements to statement import and photos/PDFs to the document reader", () => {
    expect(classify({ name: "hdfc-oct.csv", type: "", size: 100 })).toBe("statement");
    expect(classify({ name: "export", type: "text/csv", size: 100 })).toBe("statement");
    expect(classify({ name: "bill.pdf", type: "application/pdf", size: 100 })).toBe("document");
    expect(classify({ name: "receipt.jpg", type: "image/jpeg", size: 100 })).toBe("document");
  });

  it("refuses empty, oversized and unreadable files before reading them", () => {
    const refused = (f: { name: string; type: string; size: number }) => { try { classify(f); return 0; } catch (e) { expect(e).toBeInstanceOf(AttachmentError); return (e as InstanceType<typeof AttachmentError>).status; } };
    expect(refused({ name: "a.csv", type: "text/csv", size: 0 })).toBe(400);
    expect(refused({ name: "a.csv", type: "text/csv", size: mb(3) })).toBe(413);
    expect(refused({ name: "a.pdf", type: "application/pdf", size: mb(11) })).toBe(413);
    expect(refused({ name: "a.heic", type: "image/heic", size: 100 })).toBe(415);
    expect(refused({ name: "a.xlsx", type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", size: 100 })).toBe(415);
  });

  it("imports a statement for the chosen account and says what happened", async () => {
    const file = new File(["date,amount\n2026-10-01,100\n"], "hdfc.csv", { type: "text/csv" });
    const r = await attach(client, "main", file, "CARD");
    expect(calls).toEqual([{ op: "statement", args: ["main", "date,amount\n2026-10-01,100\n", "CARD"] }]);
    expect(r).toMatchObject({ kind: "statement", accepted: 12, skipped: 1, link: { href: "/review" } });
    expect(r.summary).toMatch(/card statement: 12 lines/);
    await expect(attach(client, "main", file, "LOAN")).rejects.toThrow(/which account/);
  });

  it("sends a document to the reader as base64 and points to Review", async () => {
    const file = new File([new Uint8Array([37, 80, 68, 70])], "invoice.pdf", { type: "application/pdf" });
    const r = await attach(client, "main", file);
    expect(calls).toEqual([{ op: "submitDocument", args: ["main", "JVBERg==", "application/pdf", "invoice.pdf"] }]);
    expect(r).toMatchObject({ kind: "document", docId: "doc-1", link: { href: "/review" } });
    expect(r.summary).toMatch(/nothing posts on its own/);
  });

  it("checks files in the browser against the web server's body limit", () => {
    expect(attachProblem(new File([new Uint8Array(mb(9))], "big.pdf", { type: "application/pdf" }))).toMatch(/8 MB/);
    expect(attachProblem(new File(["x"], "ok.png", { type: "image/png" }))).toBeNull();
    expect(attachProblem(new File(["x"], "a.heic", { type: "image/heic" }))).toMatch(/JPEG/);
  });

  it("tells the agent what was attached without letting the note crowd out the question", () => {
    const r = { kind: "document" as const, name: "bill.pdf", duplicate: false, summary: "Q-Kuber is reading bill.pdf.", link: { href: "/review", label: "Open Review" } };
    expect(withAttachmentContext("Is this GST right?", r)).toBe("Is this GST right?\n\n[Attached: bill.pdf. Q-Kuber is reading bill.pdf.]");
    const long = withAttachmentContext("x".repeat(2500), r);
    expect(long.length).toBeLessThanOrEqual(2000);
    expect(long.endsWith("Q-Kuber is reading bill.pdf.]")).toBe(true);
  });
});
