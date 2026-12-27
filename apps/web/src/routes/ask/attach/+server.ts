import { json } from "@sveltejs/kit";
import { api, ApiError } from "$lib/server/api";
import { attach, AttachmentError } from "$lib/server/attachments";
import type { RequestHandler } from "./$types";

/**
 * A file attached in the agent chat. It goes to an approved parser (document reader or statement import), never to the
 * model as raw bytes; the answer is what that parser did, for the conversation to show.
 */
export const POST: RequestHandler = async ({ request, locals }) => {
  const s = locals.session!;
  if (!s.book) return json({ error: "no_book", message: "Choose a book first." }, { status: 400 });
  const f = await request.formData().catch(() => null);
  const file = f?.get("file");
  if (!(file instanceof File)) return json({ error: "invalid_request", message: "Choose a file to attach." }, { status: 400 });
  try {
    return json(await attach(api(s), s.book, file, String(f?.get("instrument") ?? "BANK")));
  } catch (e) {
    if (e instanceof AttachmentError) return json({ error: "attachment_rejected", message: e.message }, { status: e.status });
    if (e instanceof ApiError) return json({ error: e.code, message: e.message }, { status: e.status >= 500 ? 502 : e.status });
    return json({ error: "error", message: "Q-Kuber's ledger service isn't reachable." }, { status: 502 });
  }
};
