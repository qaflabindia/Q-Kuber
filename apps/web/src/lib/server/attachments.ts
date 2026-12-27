/**
 * Files attached in the agent chat (agent design, slice E: "file/document attachments only through approved
 * parsers and evidence references"). A file is never handed to the model raw: a photo or PDF goes to the document
 * reader (the same path as /scan, which queues a draft for review), and a CSV goes to statement import (the same
 * path as /import). The chat shows what each parser did; nothing posts on its own.
 */
/** The two core calls a parser needs (from `api(session)`), passed in so this stays free of session plumbing. */
export interface ParserClient {
  statement(book: string, csv: string, instrument: string): Promise<{ accepted: number; skipped: number; duplicate: boolean }>;
  submitDocument(book: string, base64: string, contentType: string, filename?: string): Promise<{ docId: string; duplicate: boolean }>;
}

export const DOCUMENT_TYPES = new Set(["image/jpeg", "image/png", "image/webp", "application/pdf"]);
export const DOCUMENT_MAX_BYTES = 10 * 1024 * 1024;
export const STATEMENT_MAX_BYTES = 2 * 1024 * 1024;
export const INSTRUMENTS = new Set(["BANK", "CARD", "CASH"]);

export type AttachmentKind = "document" | "statement";

export class AttachmentError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

export function isStatement(file: { name: string; type: string }): boolean {
  return /\.csv$/i.test(file.name) || file.type === "text/csv";
}

/** Which parser takes this file, or why none does. Checked before any byte is read. */
export function classify(file: { name: string; type: string; size: number }): AttachmentKind {
  if (file.size === 0) throw new AttachmentError(400, "That file is empty.");
  if (isStatement(file)) {
    if (file.size > STATEMENT_MAX_BYTES) throw new AttachmentError(413, "That statement is larger than 2 MB. Split it by month and attach each part.");
    return "statement";
  }
  if (DOCUMENT_TYPES.has(file.type)) {
    if (file.size > DOCUMENT_MAX_BYTES) throw new AttachmentError(413, "That file is larger than 10 MB.");
    return "document";
  }
  throw new AttachmentError(415, "Q-Kuber reads bills and receipts as JPEG, PNG, WebP or PDF, and bank statements as CSV. HEIC photos: convert to JPEG first.");
}

export interface AttachmentResult {
  kind: AttachmentKind; name: string; duplicate: boolean;
  /** One sentence for the conversation, and for the model as context when the person also typed a message. */
  summary: string;
  link: { href: string; label: string };
  docId?: string; accepted?: number; skipped?: number;
}

export async function attach(client: ParserClient, book: string, file: File, instrument = "BANK"): Promise<AttachmentResult> {
  const kind = classify(file);
  const name = file.name.slice(0, 200) || (kind === "statement" ? "statement.csv" : "document");
  if (kind === "statement") {
    if (!INSTRUMENTS.has(instrument)) throw new AttachmentError(400, "Choose which account this statement is for.");
    const r = await client.statement(book, await file.text(), instrument);
    const where = instrument === "CARD" ? "card" : instrument === "CASH" ? "cash" : "bank";
    const summary = r.duplicate
      ? `${name} was already imported; nothing new was added.`
      : `Read ${name} as a ${where} statement: ${r.accepted} line${r.accepted === 1 ? "" : "s"}${r.skipped ? ` (${r.skipped} blank or unreadable rows skipped)` : ""}. Q-Kuber is classifying them now; anything it can't settle will wait for you in Review.`;
    return { kind, name, duplicate: r.duplicate, summary, link: { href: "/review", label: "Open Review" }, accepted: r.accepted, skipped: r.skipped };
  }
  const base64 = Buffer.from(await file.arrayBuffer()).toString("base64");
  const r = await client.submitDocument(book, base64, file.type, name);
  const summary = r.duplicate
    ? `${name} was already submitted; its draft is in Review.`
    : `Q-Kuber is reading ${name}. Its draft will wait in Review for you to check; nothing posts on its own.`;
  return { kind, name, duplicate: r.duplicate, summary, link: { href: "/review", label: "Open Review" }, docId: r.docId };
}
