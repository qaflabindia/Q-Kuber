import { json } from "@sveltejs/kit";
import { askStream, ApiError } from "$lib/server/api";
import type { RequestHandler } from "./$types";

/**
 * AGT-36: the chat turn, streamed. The browser posts the question as JSON and reads NDJSON back: a `route` line, the
 * agent's live `progress` lines (each step and tool call), then the `answer` (or an `error` line). The core decides
 * whether the turn is answered here or handed to the Orchestrator, and says why.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, PROJECT = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/;
type Turn = { role: "user" | "assistant"; text: string };
function parse(raw: unknown) {
  if (!raw || typeof raw !== "object") return null;
  const b = raw as Record<string, unknown>;
  const text = typeof b.text === "string" ? b.text.trim().slice(0, 2000) : "";
  const mode = b.mode ?? "auto";
  if (!text || (mode !== "auto" && mode !== "finance" && mode !== "administration")) return null;
  const id = (v: unknown, re: RegExp) => (typeof v === "string" && re.test(v) ? v : undefined);
  const history: Turn[] = Array.isArray(b.history) ? b.history.filter((h): h is Turn => !!h && (h.role === "user" || h.role === "assistant") && typeof h.text === "string")
    .slice(-8).map((h) => ({ role: h.role, text: h.text.slice(0, 4000) })) : [];
  return { text, mode, history, requestId: id(b.requestId, UUID), project: id(b.project, PROJECT), conversationId: id(b.conversationId, UUID) };
}

export const POST: RequestHandler = async ({ request, locals }) => {
  const s = locals.session!;
  const body = parse(await request.json().catch(() => null));
  if (!body) return json({ error: "invalid_request", message: "Tell Q-Kuber what to do." }, { status: 400 });
  const a = locals.accounting;
  try {
    const res = await askStream(s, s.book!, { ...body, ...(a ? { accounting: { from: a.from, to: a.to, postingDate: a.postingDate } } : {}) }, request.signal);
    return new Response(res.body, { headers: { "content-type": "application/x-ndjson; charset=utf-8", "cache-control": "no-store", "x-accel-buffering": "no" } });
  } catch (e) {
    return json({ error: e instanceof ApiError ? e.code : "error", message: e instanceof Error ? e.message : "Q-Kuber could not answer." }, { status: e instanceof ApiError ? e.status : 502 });
  }
};
