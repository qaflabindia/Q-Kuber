/**
 * Document understanding (design 13.10): scan or upload a bill, invoice, credit/debit note or tax
 * document. Q-Kuber reads it and queues a draft at /review — nothing posts on its own (this pass).
 *
 * Payment messages (parity plan, payment-message rule): a PhonePe, Google Pay, Paytm, bank SMS or
 * email confirmation pasted here becomes a provisional entry that the bank statement later confirms
 * or sends to review. The same core route the iOS Capture tab and the Share Sheet use.
 */
import { createHash } from "node:crypto";
import { fail } from "@sveltejs/kit";
import { api, ApiError } from "$lib/server/api";
import { DOCUMENT_TYPES as CONTENT_TYPES, DOCUMENT_MAX_BYTES as MAX_BYTES } from "$lib/server/attachments";
import type { Actions } from "./$types";

const CHANNELS = ["sms", "email", "notification"] as const;
const iso = (v: string) => /^\d{4}-\d{2}-\d{2}$/.test(v);

export const actions: Actions = {
  document: async ({ request, locals }) => {
    const s = locals.session!;
    const f = await request.formData();
    const file = f.get("file");
    if (!(file instanceof File) || file.size === 0) return fail(400, { kind: "document", message: "Choose a photo or PDF of the document." });
    if (file.size > MAX_BYTES) return fail(413, { kind: "document", message: "That file is larger than 10 MB." });
    if (!CONTENT_TYPES.has(file.type)) return fail(415, { kind: "document", message: "Q-Kuber reads JPEG, PNG, WebP photos and PDFs. HEIC photos: convert to JPEG first (most phones can do this on share)." });
    try {
      const bytes = Buffer.from(await file.arrayBuffer());
      let transcription: unknown;
      const notes = f.get("notes");
      if (notes instanceof File && notes.name) {
        let packet;
        try { packet = JSON.parse(await notes.text()); }
        catch { return fail(400, { kind: "document", message: "The bill reading must be a JSON file." }); }
        if (!packet?.transcription || packet.sourceSha256 !== createHash("sha256").update(bytes).digest("hex")) {
          return fail(400, { kind: "document", message: "Choose the reading generated for this exact bill file." });
        }
        transcription = packet.transcription;
      }
      const r = await api(s).submitDocument(s.book!, bytes.toString("base64"), file.type, file.name, transcription);
      return { kind: "document", ok: true, name: file.name, ...r };
    } catch (e) {
      return fail(e instanceof ApiError ? (e.status >= 500 ? 502 : e.status) : 502, { kind: "document", message: e instanceof ApiError ? e.message : "Q-Kuber's ledger service isn't reachable." });
    }
  },
  message: async ({ request, locals }) => {
    const s = locals.session!;
    const f = await request.formData();
    const text = String(f.get("text") ?? "").trim();
    const channel = String(f.get("channel") ?? "sms") as (typeof CHANNELS)[number];
    const on = String(f.get("on") ?? "").trim();
    if (!(CHANNELS as readonly string[]).includes(channel)) return fail(400, { kind: "message", message: "Choose where the message came from.", text });
    if (text.length < 10) return fail(400, { kind: "message", message: "Paste the whole message, including the amount.", text });
    if (text.length > 10_000) return fail(413, { kind: "message", message: "That message is too long. Paste one message at a time.", text });
    if (on && !iso(on)) return fail(400, { kind: "message", message: "Give the date as shown on the message.", text });
    try {
      const r = await api(s).captureMessage(s.book!, channel, text, on || undefined);
      return { kind: "message", ok: true, ...r };
    } catch (e) {
      const message = e instanceof ApiError && e.code === "not_understood"
        ? "Q-Kuber could not read a confirmed amount and whether money came in or went out. Check it is a payment confirmation, not a request or an OTP."
        : e instanceof ApiError ? e.message : "Q-Kuber's ledger service isn't reachable.";
      return fail(e instanceof ApiError ? (e.status >= 500 ? 502 : e.status) : 502, { kind: "message", message, text });
    }
  },
};
