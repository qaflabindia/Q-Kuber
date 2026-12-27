import { json } from "@sveltejs/kit";
import { api, ApiError } from "$lib/server/api";
import type { RequestHandler } from "./$types";

export const POST: RequestHandler = async ({ request, url, locals, params, platform }) => {
  const headers = { "cache-control": "no-store" };
  if (request.headers.get("origin") !== url.origin) return json({ message: "Voice requests must come from this workspace." }, { status: 403, headers });
  const session = locals.session;
  if (!session?.book) return json({ message: "Choose a workspace first." }, { status: 403, headers });
  const body = await request.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) return json({ message: "Invalid voice request." }, { status: 400, headers });
  // adapter-node's Request signal covers an interrupted upload. The socket also covers a client
  // leaving after upload, while the core is waiting on the speech provider.
  const socket = platform?.req?.socket;
  const disconnected = new AbortController();
  const onClose = () => disconnected.abort();
  socket?.once("close", onClose);
  if (socket?.destroyed) onClose();
  const signal = AbortSignal.any([request.signal, disconnected.signal]);
  const client = api(session);
  try {
    if (params.stage === "transcribe") return json(await client.transcribeVoice(session.book, body, signal), { headers });
    if (params.stage === "submit") return json(await client.submitVoice(session.book, body, signal), { status: 202, headers });
    if (params.stage === "speech" && typeof body.taskId === "string") {
      return json(await client.speakVoiceTask(session.book, body.taskId, { language: body.language, consent: body.consent }, signal), { headers });
    }
    if (params.stage === "status" && typeof body.taskId === "string") return json(await client.getTask(session.book, body.taskId, signal), { headers });
    return json({ message: "Unknown voice request." }, { status: 404, headers });
  } catch (error) {
    return error instanceof ApiError
      ? json({ message: error.message }, { status: error.status, headers })
      : json({ message: "Q-Kuber could not complete the voice request." }, { status: 502, headers });
  } finally { socket?.off("close", onClose); }
};
