import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { assertVoiceConsent, VoiceInterruptionError, VOICE_PROVIDER_NAMES, voiceProviderFor, voiceProvidersFor, type VoiceKeys, type VoiceProvider, type VoiceService } from "@kuber/agent";
import { IdentityError } from "@kuber/identity";
import type { Cell } from "./cell.ts";
import { TaskInput, type Orchestrator } from "./orchestrator/index.ts";

type Book = { Params: { tenant: string; book: string } };
type Task = { Params: Book["Params"] & { task: string } };
type Authorize = (req: FastifyRequest, action: "copilot") => Promise<{ tenant: string; principal: string }>;

const MaxAudioBytes = 5 * 1024 * 1024;
const Language = z.string().max(16).default("unknown");
const Consent = z.object({ granted: z.boolean(), retention: z.enum(["none", "transcript"]) });
const Audio = z.object({
  audioBase64: z.string().min(1).max(7_000_000)
    .regex(/^[A-Za-z0-9+/]*={0,2}$/, "audioBase64 must be standard base64")
    .refine(value => value.length % 4 === 0, "audioBase64 has invalid padding"),
  contentType: z.string().min(1).max(100).default("audio/mp4"),
  filename: z.string().min(1).max(200).default("voice.m4a"),
  language: Language,
  /** The provider the person chose for the language (Settings in the voice screen); absent: the first that supports it. */
  provider: z.enum(["openai-whisper", "sarvam-saaras"]).optional(),
  consent: Consent,
});
const History = TaskInput.shape.history.unwrap().max(20).default([]);
const Transcription = Audio.extend({ consent: Consent.extend({ retention: z.literal("none") }) });
const Playback = z.strictObject({ language: Language, provider: z.enum(["openai-whisper", "sarvam-saaras"]).optional(), consent: Consent });
const ReviewedText = z.strictObject({
  requestId: TaskInput.shape.requestId,
  text: TaskInput.shape.goal,
  history: History,
  accounting: TaskInput.shape.accounting,
});

/** Follow the response socket. The request upload has already ended when a voice handler starts. */
async function untilDisconnect<T>(reply: FastifyReply, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const stop = () => controller.abort();
  reply.raw.once("close", stop);
  if (reply.raw.destroyed) stop();
  try {
    if (controller.signal.aborted) throw new VoiceInterruptionError();
    return await run(controller.signal);
  } finally {
    reply.raw.off("close", stop);
  }
}

async function withSpeechDeadline<T>(disconnect: AbortSignal, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const deadline = AbortSignal.timeout(30_000);
  try {
    if (disconnect.aborted) throw new VoiceInterruptionError();
    return await run(AbortSignal.any([disconnect, deadline]));
  } catch (error) {
    if (disconnect.aborted) throw new VoiceInterruptionError();
    if (deadline.aborted) throw new IdentityError("voice_timeout", "The speech provider did not respond in time", 504);
    throw error;
  }
}

/** Said after a shortened reply, so the person knows there is more on screen. */
export const MORE_ON_SCREEN = "The full details are on your screen.";

/**
 * What Q-Kuber says aloud for a written reply. Reading a whole answer (tables, lists, every figure)
 * takes 15 seconds or more and loses the listener; a conversation answers in a sentence or two and
 * leaves the rest on screen. Formatting is removed (it would be read out), only the opening
 * sentences are kept, within about `limit` characters, and a pointer to the screen is added when
 * anything was left out. Deterministic: no model is involved, so nothing new is said that the
 * written answer doesn't already say.
 */
export function spokenReply(reply: string, limit = 240): string {
  const prose: string[] = [];
  let fenced = false;
  for (const raw of reply.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith("```")) { fenced = !fenced; continue; }
    if (fenced || !line || /^\|/.test(line) || /^[-=*_]{3,}$/.test(line)) continue;
    prose.push(line.replace(/^#{1,6}\s+/, "").replace(/^([-*+]|\d+[.)])\s+/, ""));
  }
  const text = prose.join(" ")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")          // links: keep the words
    .replace(/(\*\*|__|`)/g, "").replace(/(^|\s)[*_](\S[^*_]*\S|\S)[*_](?=\s|[.,;:!?]|$)/g, "$1$2")
    .replace(/\s+/g, " ").trim();
  if (!text) return reply.trim().slice(0, limit);
  const sentences = sentencesOf(text);
  let said = "";
  for (const sentence of sentences) {
    if (said && (said.length + 1 + sentence.length > limit)) break;
    said = said ? `${said} ${sentence}` : sentence;
    if (said.length >= limit * 0.6) break;
  }
  if (said.length > limit + 60) {
    const cut = said.slice(0, limit), space = cut.lastIndexOf(" ");
    said = `${(space > limit / 2 ? cut.slice(0, space) : cut).replace(/[,;:\s]+$/, "")}…`;
  }
  return said.length < text.length - 1 ? `${said} ${MORE_ON_SCREEN}` : said;
}

/** Common abbreviations that end in a full stop without ending the sentence. */
const ABBREVIATIONS = new Set(["rs", "mr", "mrs", "ms", "dr", "no", "nos", "vs", "etc", "ltd", "pvt", "inc", "co", "approx", "e.g", "i.e", "fy", "a/c", "st"]);

/** Sentences end at . ! ? before a space and a capital letter or quote, or at the end; never after an abbreviation. */
function sentencesOf(text: string): string[] {
  const out: string[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    if (!".!?".includes(text[i]!)) continue;
    let j = i; while (j + 1 < text.length && ".!?".includes(text[j + 1]!)) j++;
    const atEnd = j + 1 >= text.length;
    const nextStarts = /^\s+["'(\p{Lu}]/u.test(text.slice(j + 1, j + 3));
    const word = text.slice(start, i + 1).split(/\s+/).pop()!.replace(/\.$/, "").toLowerCase();
    if ((atEnd || nextStarts) && !(text[i] === "." && ABBREVIATIONS.has(word))) {
      out.push(text.slice(start, j + 1).trim()); start = j + 1;
    }
    i = j;
  }
  if (start < text.length && text.slice(start).trim()) out.push(text.slice(start).trim());
  return out.length ? out : [text];
}

export function registerVoiceRoutes(app: FastifyInstance, cell: Cell, who: Authorize, voice: VoiceService, tasks: Orchestrator) {
  const base = "/v1/tenants/:tenant/books/:book/voice";
  const providerLocations = {
    // Where each provider processes speech: OpenAI in the US, Sarvam in India, unless the deployment says otherwise.
    "openai-whisper": process.env.KUBER_VOICE_OPENAI_DATA_LOCATION?.trim().toLowerCase() || "us",
    "sarvam-saaras": process.env.KUBER_VOICE_SARVAM_DATA_LOCATION?.trim().toLowerCase() || "in",
  };
  /** The workspace's own provider keys (Settings → Admin → Keys); the deployment's are used for any it lacks. */
  async function voiceKeys(tenant: string): Promise<VoiceKeys> {
    const [openai, sarvam] = await Promise.all([cell.identity.keyStore.resolve(tenant, "OPENAI_API_KEY"), cell.identity.keyStore.resolve(tenant, "SARVAM_API_KEY")]);
    return { openai, sarvam };
  }
  async function authorizeSpeech(tenant: string, language: string, chosen?: VoiceProvider) {
    let provider: VoiceProvider;
    try { provider = voiceProviderFor(language, chosen); }
    catch (e) { throw new IdentityError("voice_provider_unsupported", (e as Error).message, 422); }
    const location = providerLocations[provider];
    const { processingApproval } = await cell.identity.adminSettings(tenant);
    const approved = (processingApproval?.location ?? "").split(",").map((x) => x.trim());
    if (!location || !approved.includes(location)) {
      throw new IdentityError("voice_processing_not_approved", "This workspace has no matching processing approval for the selected speech provider", 403);
    }
  }

  async function transcribe(tenant: string, principal: string, input: z.infer<typeof Audio>, signal: AbortSignal) {
    const consent = assertVoiceConsent(input.consent);
    const audio = Buffer.from(input.audioBase64, "base64");
    if (audio.length === 0 || audio.length > MaxAudioBytes) {
      throw new IdentityError("payload_too_large", "Voice clips must be between 1 byte and 5 MB", 413);
    }
    await authorizeSpeech(tenant, input.language, input.provider);
    const keys = await voiceKeys(tenant);
    const result = await tasks.withSpeechSlot(tenant, principal, signal, () => withSpeechDeadline(signal, speechSignal =>
      voice.transcribe({ audio, contentType: input.contentType, filename: input.filename, language: input.language, ...(input.provider ? { provider: input.provider } : {}) }, speechSignal, keys)));
    return { transcript: result.text, language: result.language, inputProvider: result.provider, retention: consent.retention };
  }

  async function speak(tenant: string, principal: string, text: string, language: string, signal: AbortSignal, provider?: VoiceProvider) {
    await authorizeSpeech(tenant, language, provider);
    const keys = await voiceKeys(tenant);
    const speech = await tasks.withSpeechSlot(tenant, principal, signal, () => withSpeechDeadline(signal, speechSignal => voice.synthesize(text, language, speechSignal, keys, provider)));
    return { audioBase64: speech.audio.toString("base64"), audioContentType: speech.contentType, outputProvider: speech.provider };
  }

  // The person picks a language first, then one of the providers that support it. Each says where it
  // processes speech, whether this workspace's approval covers that place, and whether a key is set.
  app.get<Book & { Querystring: { language?: string } }>(`${base}/providers`, async (req) => {
    const { tenant } = await who(req, "copilot");
    const language = Language.parse(req.query.language);
    const [{ processingApproval }, keys] = await Promise.all([cell.identity.adminSettings(tenant), voiceKeys(tenant)]);
    const approved = (processingApproval?.location ?? "").split(",").map((x) => x.trim());
    return { language, providers: voiceProvidersFor(language).map((id) => ({ id, name: VOICE_PROVIDER_NAMES[id], location: providerLocations[id],
      approved: approved.includes(providerLocations[id]), configured: !!(id === "sarvam-saaras" ? keys.sarvam || process.env.SARVAM_API_KEY : keys.openai || process.env.OPENAI_API_KEY) })) };
  });

  app.post<Book>(`${base}/transcribe`, async (req, reply) => {
    const { tenant, principal } = await who(req, "copilot");
    const input = Transcription.parse(req.body);
    return untilDisconnect(reply, signal => transcribe(tenant, principal, input, signal));
  });

  // Only reviewed text enters the same durable queue as other agent requests. Audio and provider
  // metadata stay outside the queue. The server fixes finance mode and retains the normal plan gates.
  app.post<Book>(`${base}/submit`, async (req, reply) => {
    const { tenant, principal } = await who(req, "copilot");
    const input = ReviewedText.parse(req.body);
    const task = await tasks.create(tenant, principal, req.params.book, {
      requestId: input.requestId, goal: input.text, history: input.history.slice(-8), accounting: input.accounting, mode: "finance", source: "voice", start: true,
    });
    return reply.code(202).send(task);
  });

  app.post<Task>(`${base}/tasks/:task/speech`, async (req, reply) => {
    const { tenant, principal } = await who(req, "copilot");
    const input = Playback.parse(req.body);
    assertVoiceConsent(input.consent);
    const task = await tasks.get(tenant, principal, req.params.book, z.string().uuid().parse(req.params.task));
    if (task.source !== "voice" || !task.result?.reply) throw new IdentityError("voice_reply_unavailable", "This task has no voice reply to play", 409);
    // The full answer is on screen; aloud, a conversational short version of it.
    const text = spokenReply(task.result.reply);
    return untilDisconnect(reply, signal => speak(tenant, principal, text, input.language, signal, input.provider));
  });

  // Older clients can still recover a transcript. Finance submission always needs a separate request.
  app.post<Book>(`${base}/turn`, async (req, reply) => {
    const { tenant, principal } = await who(req, "copilot");
    const input = Transcription.parse(req.body);
    return untilDisconnect(reply, async signal => {
      const result = await transcribe(tenant, principal, input, signal);
      return { ...result, reviewRequired: true, outputProvider: "none", audioBase64: "", audioContentType: "", answer: {
        reply: "Review the transcript and submit it as a new request to continue.", cards: [], engine: "rules", trace: [], answeredFrom: [],
      } };
    });
  });
}
