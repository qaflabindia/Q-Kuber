/**
 * Governed voice provider boundary.
 *
 * The agent module owns provider selection and transport; the core only composes
 * the HTTP route and the copilot. Indic locales use Sarvam Saaras/Bulbul and
 * all other locales use OpenAI Whisper/TTS. Audio is never retained by this
 * adapter; retention is an explicit per-turn policy for the caller's audit/UI.
 */

export type VoiceProvider = "openai-whisper" | "sarvam-saaras";
export type VoiceRetention = "none" | "transcript";

export interface VoiceConsent { granted: boolean; retention: VoiceRetention; }
export interface VoiceAudio { audio: Buffer; contentType: string; filename: string; language?: string;
  /** The provider the person chose for this language; must support it. */
  provider?: VoiceProvider; }
export interface VoiceTranscript { text: string; language: string; provider: VoiceProvider; }
export interface VoiceSpeech { audio: Buffer; contentType: string; provider: VoiceProvider; language: string; }
/** A workspace's own provider keys (from its key store); each one left out uses the deployment's. */
export interface VoiceKeys { openai?: string | null; sarvam?: string | null }
export interface VoiceService {
  transcribe(input: VoiceAudio, signal?: AbortSignal, keys?: VoiceKeys): Promise<VoiceTranscript>;
  synthesize(text: string, language: string, signal?: AbortSignal, keys?: VoiceKeys, provider?: VoiceProvider): Promise<VoiceSpeech>;
}

export class VoiceProviderError extends Error {
  constructor(readonly provider: VoiceProvider, message: string, readonly status?: number) { super(message); this.name = "VoiceProviderError"; }
}
export class VoiceInterruptionError extends Error {
  constructor(message = "voice turn interrupted") { super(message); this.name = "VoiceInterruptionError"; }
}
export class VoiceConsentError extends Error {
  readonly status = 403;
  constructor(message = "voice processing consent is required") { super(message); this.name = "VoiceConsentError"; }
}

export function assertVoiceConsent(consent: VoiceConsent): VoiceConsent {
  if (!consent.granted) throw new VoiceConsentError();
  if (!(consent.retention === "none" || consent.retention === "transcript")) throw new VoiceConsentError("unsupported voice retention policy");
  return consent;
}

const INDIC = new Set([
  "as-in", "bn-in", "brx-in", "doi-in", "gu-in", "hi-in", "kn-in", "kok-in", "ks-in", "mai-in",
  "ml-in", "mni-in", "mr-in", "ne-in", "od-in", "pa-in", "sa-in", "sat-in", "sd-in", "ta-in",
  "te-in", "ur-in", "en-in",
]);
export function normalizeVoiceLanguage(language?: string): string {
  const value = (language ?? "").trim().toLowerCase().replace("_", "-");
  if (!value || value === "auto" || value === "unknown") return "unknown";
  const [base, region] = value.split("-");
  return region ? `${base ?? "unknown"}-${region.toUpperCase()}` : (base ?? "unknown");
}
/**
 * Language support, from the providers' own lists (checked 18 Nov 2026):
 *  - Sarvam Saaras v4 (speech to text): the 23 Indic locales above.
 *  - Sarvam Bulbul (text to speech): bulbul:v4-flash speaks hi, en, bn, gu, kn, mr, pa, ta, te (-IN);
 *    bulbul:v3 also speaks ml-IN and od-IN. Other Indic locales get a text reply only.
 *  - OpenAI Whisper (speech to text) and its TTS: the 100 languages in openai/whisper tokenizer.py.
 * The iPhone app falls back to Apple's on-device speech only for non-Indic languages.
 */
export const SARVAM_TTS_V4_FLASH = new Set(["hi-in", "en-in", "bn-in", "gu-in", "kn-in", "mr-in", "pa-in", "ta-in", "te-in"]);
export const SARVAM_TTS_V3 = new Set([...SARVAM_TTS_V4_FLASH, "ml-in", "od-in"]);
export const WHISPER_LANGUAGES = new Set(("en zh de es ru ko fr ja pt tr pl ca nl ar sv it id hi fi vi he uk el ms cs ro da hu ta no th ur hr bg lt la mi ml cy sk te fa lv bn sr az sl kn et mk br eu is hy ne mn bs kk sq sw gl mr pa si km sn yo so af oc ka be tg sd gu am yi lo uz fo ht ps tk nn mt sa lb my bo tl mg as tt haw ln ha ba jw su yue").split(" "));

/** The Sarvam voice model for a locale: the configured one when it speaks it, else bulbul:v3 when that does, else none. */
export function sarvamVoiceModel(language: string, configured = "bulbul:v4-flash"): string | null {
  const code = normalizeVoiceLanguage(language).toLowerCase();
  const speaks = configured.startsWith("bulbul:v4") ? SARVAM_TTS_V4_FLASH : SARVAM_TTS_V3;
  if (speaks.has(code)) return configured;
  return SARVAM_TTS_V3.has(code) ? "bulbul:v3" : null;
}

/** Display names of the speech providers. */
export const VOICE_PROVIDER_NAMES: Record<VoiceProvider, string> = { "sarvam-saaras": "Sarvam", "openai-whisper": "OpenAI" };
/** Every provider that supports `language`, in the order offered: the person picks the language first, then one of these. */
export function voiceProvidersFor(language?: string): VoiceProvider[] {
  const code = normalizeVoiceLanguage(language).toLowerCase();
  const out: VoiceProvider[] = [];
  if (INDIC.has(code)) out.push("sarvam-saaras");
  const base = code === "unknown" ? undefined : code.split("-")[0];
  if (!base || WHISPER_LANGUAGES.has(base)) out.push("openai-whisper");
  return out;
}
/** The provider used for `language`: the person's choice when it supports the language, else the first that does. */
export function voiceProviderFor(language?: string, chosen?: VoiceProvider | null): VoiceProvider {
  const all = voiceProvidersFor(language);
  if (chosen) {
    if (!all.includes(chosen)) throw new VoiceProviderError(chosen, `${VOICE_PROVIDER_NAMES[chosen]} does not support ${normalizeVoiceLanguage(language)}`, 422);
    return chosen;
  }
  return all[0] ?? "openai-whisper";
}
const openAiLanguage = (language: string) => {
  const base = normalizeVoiceLanguage(language).split("-")[0] ?? "unknown";
  return base === "unknown" ? undefined : base;
};
const asJson = async (res: Response, provider: VoiceProvider): Promise<Record<string, unknown>> => {
  const text = await res.text(); let body: Record<string, unknown> = {};
  try { body = JSON.parse(text) as Record<string, unknown>; } catch { /* provider sent non-JSON */ }
  if (!res.ok) {
    const message = typeof body.error === "object" && body.error && "message" in body.error ? String((body.error as { message?: unknown }).message)
      : typeof body.message === "string" ? body.message : `provider returned HTTP ${res.status}`;
    throw new VoiceProviderError(provider, message, res.status);
  }
  return body;
};
async function providerFetch(provider: VoiceProvider, input: string | URL, init: RequestInit): Promise<Response> {
  try { return await fetch(input, init); }
  catch (error) {
    if (init.signal?.aborted || (error instanceof DOMException && error.name === "AbortError")) throw new VoiceInterruptionError();
    throw new VoiceProviderError(provider, error instanceof Error ? error.message : "voice provider request failed");
  }
}

export interface VoiceEnv {
  OPENAI_API_KEY?: string; SARVAM_API_KEY?: string;
  KUBER_VOICE_OPENAI_STT_MODEL?: string; KUBER_VOICE_OPENAI_TTS_MODEL?: string; KUBER_VOICE_OPENAI_TTS_VOICE?: string;
  KUBER_VOICE_SARVAM_STT_MODEL?: string; KUBER_VOICE_SARVAM_TTS_MODEL?: string; KUBER_VOICE_SARVAM_TTS_SPEAKER?: string;
}
export function voiceServiceFromEnv(env: VoiceEnv = process.env): VoiceService {
  const envOpenAi = env.OPENAI_API_KEY, envSarvam = env.SARVAM_API_KEY;
  const openAiStt = env.KUBER_VOICE_OPENAI_STT_MODEL ?? "whisper-1", openAiTts = env.KUBER_VOICE_OPENAI_TTS_MODEL ?? "gpt-4o-mini-tts", openAiVoice = env.KUBER_VOICE_OPENAI_TTS_VOICE ?? "alloy";
  const sarvamStt = env.KUBER_VOICE_SARVAM_STT_MODEL ?? "saaras:v4", sarvamTts = env.KUBER_VOICE_SARVAM_TTS_MODEL ?? "bulbul:v4-flash";
  // Sarvam selects a model-specific default when speaker is omitted.
  const sarvamSpeaker = env.KUBER_VOICE_SARVAM_TTS_SPEAKER?.trim() || undefined;
  return {
    async transcribe(input, signal, keys) {
      const openAiKey = keys?.openai || envOpenAi, sarvamKey = keys?.sarvam || envSarvam;
      const provider = voiceProviderFor(input.language, input.provider);
      if (provider === "openai-whisper") {
        if (!openAiKey) throw new VoiceProviderError(provider, "OPENAI_API_KEY is not configured");
        const form = new FormData(); form.append("file", new Blob([input.audio], { type: input.contentType }), input.filename); form.append("model", openAiStt); form.append("response_format", "json");
        const hint = openAiLanguage(input.language ?? "unknown");
        if (hint && !WHISPER_LANGUAGES.has(hint)) throw new VoiceProviderError(provider, `OpenAI speech does not support ${normalizeVoiceLanguage(input.language)}`, 422);
        if (hint) form.append("language", hint);
        const body = await asJson(await providerFetch(provider, "https://api.openai.com/v1/audio/transcriptions", { method: "POST", headers: { Authorization: `Bearer ${openAiKey}` }, body: form, signal }), provider);
        const text = typeof body.text === "string" ? body.text.trim() : ""; if (!text) throw new VoiceProviderError(provider, "provider returned an empty transcript");
        return { text, language: normalizeVoiceLanguage(input.language), provider };
      }
      if (!sarvamKey) throw new VoiceProviderError(provider, "SARVAM_API_KEY is not configured");
      const form = new FormData(); form.append("file", new Blob([input.audio], { type: input.contentType }), input.filename); form.append("model", sarvamStt);
      form.append("language_code", normalizeVoiceLanguage(input.language));
      const body = await asJson(await providerFetch(provider, "https://api.sarvam.ai/speech-to-text", { method: "POST", headers: { "api-subscription-key": sarvamKey }, body: form, signal }), provider);
      const text = typeof body.transcript === "string" ? body.transcript.trim() : ""; if (!text) throw new VoiceProviderError(provider, "provider returned an empty transcript");
      const detected = typeof body.language_code === "string" ? body.language_code : normalizeVoiceLanguage(input.language);
      return { text, language: normalizeVoiceLanguage(detected), provider };
    },
    async synthesize(text, language, signal, keys, chosen) {
      const openAiKey = keys?.openai || envOpenAi, sarvamKey = keys?.sarvam || envSarvam;
      const provider = voiceProviderFor(language, chosen), normalized = normalizeVoiceLanguage(language);
      if (provider === "openai-whisper") {
        if (!openAiKey) throw new VoiceProviderError(provider, "OPENAI_API_KEY is not configured");
        const res = await providerFetch(provider, "https://api.openai.com/v1/audio/speech", { method: "POST", headers: { Authorization: `Bearer ${openAiKey}`, "content-type": "application/json" }, body: JSON.stringify({ model: openAiTts, voice: openAiVoice, input: text, response_format: "wav" }), signal });
        if (!res.ok) await asJson(res, provider); return { audio: Buffer.from(await res.arrayBuffer()), contentType: "audio/wav", provider, language: normalized };
      }
      if (!sarvamKey) throw new VoiceProviderError(provider, "SARVAM_API_KEY is not configured");
      const model = sarvamVoiceModel(normalized, sarvamTts);
      if (!model) throw new VoiceProviderError(provider, `Sarvam has no voice for ${normalized}; read the reply instead`, 422);
      // A configured speaker belongs to the configured model; another model picks its own default.
      const speaker = model === sarvamTts ? sarvamSpeaker : undefined;
      const body = await asJson(await providerFetch(provider, "https://api.sarvam.ai/text-to-speech", { method: "POST", headers: { "api-subscription-key": sarvamKey, "content-type": "application/json" }, body: JSON.stringify({ text: text.slice(0, 2500), language_code: normalized, model, speaker, output_audio_codec: "wav" }), signal }), provider);
      const encoded = Array.isArray(body.audios) && typeof body.audios[0] === "string" ? body.audios[0] : null; if (!encoded) throw new VoiceProviderError(provider, "provider returned no audio");
      return { audio: Buffer.from(encoded, "base64"), contentType: "audio/wav", provider, language: normalized };
    },
  };
}
