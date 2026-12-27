/**
 * Client side of agent-chat attachments. The file goes to /ask/attach, which hands it to an approved parser (document
 * reader or statement import); the model never receives the raw file. Limits mirror $lib/server/attachments.
 */
export const ATTACH_ACCEPT = ".csv,text/csv,image/jpeg,image/png,image/webp,application/pdf";
const DOCUMENT_TYPES = new Set(["image/jpeg", "image/png", "image/webp", "application/pdf"]);

export interface AttachmentResult {
  kind: "document" | "statement"; name: string; duplicate: boolean; summary: string;
  link: { href: string; label: string }; docId?: string; accepted?: number; skipped?: number;
}

export const isStatementFile = (f: { name: string; type: string }) => /\.csv$/i.test(f.name) || f.type === "text/csv";

/** Why this file can't be attached, before it is uploaded; null when it can. */
export function attachProblem(f: File): string | null {
  if (f.size === 0) return "That file is empty.";
  if (isStatementFile(f)) return f.size > 2 * 1024 * 1024 ? "That statement is larger than 2 MB. Split it by month and attach each part." : null;
  if (!DOCUMENT_TYPES.has(f.type)) return "Q-Kuber reads bills and receipts as JPEG, PNG, WebP or PDF, and bank statements as CSV. HEIC photos: convert to JPEG first.";
  // The web server accepts request bodies up to 8 MB (BODY_SIZE_LIMIT).
  return f.size > 8 * 1024 * 1024 ? "That file is larger than 8 MB." : null;
}

export async function uploadAttachment(file: File, instrument: string): Promise<AttachmentResult> {
  const body = new FormData();
  body.set("file", file);
  body.set("instrument", instrument);
  const res = await fetch("/ask/attach", { method: "POST", body });
  const j = (await res.json().catch(() => null)) as { message?: string } | null;
  if (!res.ok || !j) throw new Error(j?.message ?? "Q-Kuber could not read that file.");
  return j as AttachmentResult;
}

/** The message sent to the agent when the person typed something with the file: it knows what was attached. */
export function withAttachmentContext(text: string, r: AttachmentResult): string {
  const note = `\n\n[Attached: ${r.name}. ${r.summary}]`.slice(0, 600);
  return text.slice(0, 2000 - note.length) + note;
}
