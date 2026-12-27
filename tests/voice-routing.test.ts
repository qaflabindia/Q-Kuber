import { afterEach, describe, expect, it, vi } from "vitest";
import {
  assertVoiceConsent, normalizeVoiceLanguage, sarvamVoiceModel, voiceProviderFor, voiceServiceFromEnv, WHISPER_LANGUAGES,
  VoiceConsentError, VoiceInterruptionError,
} from "@kuber/agent";

describe("governed voice provider routing", () => {
  it.each(["hi-IN", "ta-IN", "te-IN", "mr-IN", "en-IN", "bn_in"]) ("routes Indic locale %s to Sarvam", (language) => {
    expect(voiceProviderFor(language)).toBe("sarvam-saaras");
  });

  it.each(["en-US", "en-GB", "fr-FR", "de-DE", "unknown", "auto"]) ("routes non-Indic locale %s to OpenAI Whisper", (language) => {
    expect(voiceProviderFor(language)).toBe("openai-whisper");
  });

  it("normalizes BCP-47 hints without changing the routing contract", () => {
    expect(normalizeVoiceLanguage(" hi_in ")).toBe("hi-IN");
    expect(normalizeVoiceLanguage("auto")).toBe("unknown");
  });

  it("requires explicit consent and supports transcript-only retention", () => {
    expect(() => assertVoiceConsent({ granted: false, retention: "none" })).toThrow(VoiceConsentError);
    expect(assertVoiceConsent({ granted: true, retention: "transcript" })).toEqual({ granted: true, retention: "transcript" });
  });

  it("exercises mocked OpenAI and Sarvam STT/TTS payloads without network access", async () => {
    const calls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.signal?.aborted) throw new DOMException("aborted", "AbortError");
      calls.push(url);
      if (url.includes("openai.com/v1/audio/transcriptions")) return new Response(JSON.stringify({ text: "hello Q-Kuber" }), { status: 200 });
      if (url.includes("openai.com/v1/audio/speech")) return new Response(Uint8Array.from([1, 2, 3]), { status: 200 });
      if (url.includes("sarvam.ai/speech-to-text")) {
        const form = init?.body as FormData;
        expect(form.get("model")).toBe("saaras:v4");
        expect(form.get("language_code")).toBe("ta-IN");
        expect(form.has("mode")).toBe(false);
        return new Response(JSON.stringify({ transcript: "வணக்கம் குபேர்", language_code: "ta-IN" }), { status: 200 });
      }
      const payload = JSON.parse(String(init?.body));
      expect(payload).toMatchObject({ model: "bulbul:v4-flash", language_code: "ta-IN" });
      expect(payload).not.toHaveProperty("speaker");
      expect(payload).not.toHaveProperty("target_language_code");
      return new Response(JSON.stringify({ audios: [Buffer.from([4, 5, 6]).toString("base64")] }), { status: 200 });
    }));
    const service = voiceServiceFromEnv({ OPENAI_API_KEY: "openai-test", SARVAM_API_KEY: "sarvam-test" });
    await expect(service.transcribe({ audio: Buffer.from("x"), contentType: "audio/wav", filename: "x.wav", language: "en-US" })).resolves.toMatchObject({ text: "hello Q-Kuber", provider: "openai-whisper" });
    await expect(service.synthesize("hello", "en-US")).resolves.toMatchObject({ provider: "openai-whisper", audio: Buffer.from([1, 2, 3]) });
    await expect(service.transcribe({ audio: Buffer.from("x"), contentType: "audio/wav", filename: "x.wav", language: "ta-IN" })).resolves.toMatchObject({ language: "ta-IN", provider: "sarvam-saaras" });
    await expect(service.synthesize("வணக்கம்", "ta-IN")).resolves.toMatchObject({ provider: "sarvam-saaras", audio: Buffer.from([4, 5, 6]) });
    expect(calls).toEqual([
      "https://api.openai.com/v1/audio/transcriptions", "https://api.openai.com/v1/audio/speech",
      "https://api.sarvam.ai/speech-to-text", "https://api.sarvam.ai/text-to-speech",
    ]);
  });

  it.each([
    ["bulbul:v4-flash", "shubh_hi_devotional"],
    ["bulbul:v3", "ritu"],
  ])("sends the configured Sarvam %s speaker", async (model, speaker) => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify({
      audios: [Buffer.from([1]).toString("base64")],
    })));
    vi.stubGlobal("fetch", fetchMock);
    const service = voiceServiceFromEnv({
      SARVAM_API_KEY: "sarvam-test",
      KUBER_VOICE_SARVAM_TTS_MODEL: model,
      KUBER_VOICE_SARVAM_TTS_SPEAKER: speaker,
    });

    await service.synthesize("नमस्ते", "hi-IN");

    expect(fetchMock).toHaveBeenCalledOnce();
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toMatchObject({
      model, speaker, language_code: "hi-IN",
    });
  });

  it("turns an aborted provider request into a governed interruption", async () => {
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.signal?.aborted) throw new DOMException("aborted", "AbortError");
      return new Response(JSON.stringify({ text: "unexpected" }), { status: 200 });
    }));
    const service = voiceServiceFromEnv({ OPENAI_API_KEY: "openai-test" });
    const controller = new AbortController(); controller.abort();
    await expect(service.transcribe({ audio: Buffer.from("x"), contentType: "audio/wav", filename: "x.wav", language: "en-US" }, controller.signal))
      .rejects.toBeInstanceOf(VoiceInterruptionError);
  });
});

describe("which provider can speak and hear which language", () => {
  it("uses Sarvam's flash voice where it speaks, bulbul:v3 for Malayalam and Odia, and none for the rest", () => {
    for (const l of ["hi-IN", "en-IN", "ta-IN", "te-IN", "kn-IN", "mr-IN", "bn-IN", "gu-IN", "pa-IN"]) expect(sarvamVoiceModel(l)).toBe("bulbul:v4-flash");
    expect(sarvamVoiceModel("ml-IN")).toBe("bulbul:v3");
    expect(sarvamVoiceModel("od-IN")).toBe("bulbul:v3");
    for (const l of ["as-IN", "ur-IN", "sa-IN", "doi-IN"]) expect(sarvamVoiceModel(l)).toBeNull();
    expect(sarvamVoiceModel("ml-IN", "bulbul:v3")).toBe("bulbul:v3");
  });

  it("knows Whisper's 100 languages", () => {
    expect(WHISPER_LANGUAGES.size).toBe(100);
    for (const l of ["en", "es", "fr", "de", "ar", "zh", "ja", "yue"]) expect(WHISPER_LANGUAGES.has(l)).toBe(true);
  });

  it("refuses an unsupported language before calling a provider", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const service = voiceServiceFromEnv({ OPENAI_API_KEY: "openai-test", SARVAM_API_KEY: "sarvam-test" });
    await expect(service.transcribe({ audio: Buffer.from("x"), contentType: "audio/mp4", filename: "x.m4a", language: "xx-XX" })).rejects.toThrow(/does not support/);
    await expect(service.synthesize("नमस्ते", "as-IN")).rejects.toThrow(/no voice for as-IN/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("sends Malayalam replies to bulbul:v3 without the flash speaker", async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify({ audios: [Buffer.from([1]).toString("base64")] })));
    vi.stubGlobal("fetch", fetchMock);
    await voiceServiceFromEnv({ SARVAM_API_KEY: "sarvam-test", KUBER_VOICE_SARVAM_TTS_SPEAKER: "shubh" }).synthesize("നമസ്കാരം", "ml-IN");
    const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
    expect(body).toMatchObject({ model: "bulbul:v3", language_code: "ml-IN" });
    expect(body).not.toHaveProperty("speaker");
  });
});

afterEach(() => vi.unstubAllGlobals());

import { voiceProvidersFor, voiceProviderFor as chooseProvider } from "@kuber/agent";
describe("language first, then a provider that supports it", () => {
  it("offers every provider that supports the language and honours the person's choice", () => {
    expect(voiceProvidersFor("en-IN")).toEqual(["sarvam-saaras", "openai-whisper"]);
    expect(voiceProvidersFor("en-US")).toEqual(["openai-whisper"]);
    expect(voiceProvidersFor("ta-IN")).toEqual(["sarvam-saaras", "openai-whisper"]);
    expect(voiceProvidersFor("od-IN")).toEqual(["sarvam-saaras"]);
    expect(chooseProvider("en-IN", "openai-whisper")).toBe("openai-whisper");
    expect(chooseProvider("en-IN")).toBe("sarvam-saaras");
    expect(() => chooseProvider("en-US", "sarvam-saaras")).toThrow(/does not support/);
  });
});
