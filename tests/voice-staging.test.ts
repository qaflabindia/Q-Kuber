import { randomUUID } from "node:crypto";
import { request } from "node:http";
import type { AddressInfo } from "node:net";
import { PassThrough } from "node:stream";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import type { FastifyInstance } from "fastify";
import { VoiceProviderError, type VoiceService } from "@kuber/agent";
import { buildServer, Copilot, type CopilotReply } from "@kuber/core";
import { Orchestrator, type ClaimedTask } from "../apps/core/src/orchestrator/index.ts";
import { spokenReply } from "../apps/core/src/voice-routes.ts";
import { CORE_AUTH_SECRET, DeviceKey, enrol, signed, signedDeviceInject, signedInject, startCell } from "./helpers.ts";

const tenant = "voice-approved", other = "voice-unapproved", book = "main";
const owner = "superuser:voice", peer = "staff:peer", auditor = "auditor:voice";
const bookPath = (workspace = tenant, selectedBook = book) => `/v1/tenants/${workspace}/books/${selectedBook}`;
const voicePath = (path: string) => `${bookPath()}/voice/${path}`;
const consent = { granted: true, retention: "none" };
const audio = Buffer.from("synthetic audio bytes");
const clip = { audioBase64: audio.toString("base64"), filename: "clip.m4a", contentType: "audio/mp4", language: "en-US", consent };
const rawTranscript = "Show balances for March";
const answer: CopilotReply = {
  reply: "Here are the requested balances.", cards: [], trace: [], engine: "fixture", answeredFrom: [],
  outcome: "answered", turnId: randomUUID(),
};
const transcribe = vi.fn<VoiceService["transcribe"]>();
const synthesize = vi.fn<VoiceService["synthesize"]>();
const runTask = vi.fn(async (_task: ClaimedTask) => answer);
const voice: VoiceService = { transcribe, synthesize };

describe("signed staged voice routes", () => {
  let app: FastifyInstance, stop: () => Promise<void>, worker: Orchestrator;
  let send: ReturnType<typeof signedInject>, deviceSend: ReturnType<typeof signedDeviceInject>;
  let devicePrincipal: string;
  let ask: MockInstance<Copilot["ask"]>;

  beforeAll(async () => {
    vi.stubEnv("KUBER_VOICE_OPENAI_DATA_LOCATION", "us");
    vi.stubEnv("KUBER_VOICE_SARVAM_DATA_LOCATION", "in");
    const started = await startCell({ value: "2026-11-07" });
    const { cell } = started;
    stop = started.stop;
    await enrol(cell, tenant, [owner, peer, auditor]);
    await enrol(cell, other, [owner]);
    await cell.gl.openBook(tenant, book, tenant, "freelancer", owner);
    await cell.gl.openBook(tenant, "secondary", tenant, "freelancer", owner);
    await cell.gl.openBook(other, book, other, "freelancer", owner);
    await cell.identity.updateAdminSettings(tenant, owner, { approveProcessing: { location: "us" } });
    const copilot = new Copilot(cell, null, null, () => "2026-11-07");
    ask = vi.spyOn(copilot, "ask").mockResolvedValue(answer);
    worker = new Orchestrator(cell, runTask);
    app = buildServer(cell, { auth: { secret: CORE_AUTH_SECRET }, copilot, voice, orchestrator: worker });
    send = signedInject(app);

    const key = new DeviceKey();
    const invite = await cell.identity.invite(tenant, owner, { role: "staff", displayName: "Voice fixture" });
    const pair = await app.inject({ method: "POST", url: "/device/pair", payload: {
      tenantId: tenant, code: invite.token, publicKey: key.publicKeyRaw.toString("base64"), deviceName: "Fixture iPhone",
    } });
    expect(pair.statusCode).toBe(200);
    devicePrincipal = invite.principal;
    deviceSend = signedDeviceInject(app, pair.json().deviceId, key, tenant, devicePrincipal);
    await enrol(cell, other, [devicePrincipal]);
  });

  beforeEach(() => {
    ask.mockClear();
    runTask.mockClear();
    transcribe.mockReset().mockResolvedValue({ text: rawTranscript, language: "en-US", provider: "openai-whisper" });
    synthesize.mockReset().mockResolvedValue({ audio: Buffer.from("fixture speech"), contentType: "audio/wav", provider: "openai-whisper", language: "en-US" });
  });

  afterAll(async () => {
    worker?.stop();
    await app?.close();
    await stop?.();
    vi.unstubAllEnvs();
  });

  it("refuses unsigned, unauthorized, unapproved, and unconsented requests before transcription", async () => {
    const url = voicePath("transcribe");
    const post = (payload: unknown, principal = owner) => send({ method: "POST", url, tenant, principal, payload });
    expect((await app.inject({ method: "POST", url, payload: clip })).statusCode).toBe(401);
    expect((await post(clip, auditor)).statusCode).toBe(403);
    expect((await post({ ...clip, language: "hi-IN" })).json()).toMatchObject({ error: "voice_processing_not_approved" });
    const unapproved = await send({ method: "POST", url: `${bookPath(other)}/voice/transcribe`, tenant: other, principal: owner, payload: clip });
    expect(unapproved.statusCode).toBe(403);
    expect(unapproved.json()).toMatchObject({ error: "voice_processing_not_approved" });
    const refused = await post({ ...clip, consent: { ...consent, granted: false } });
    expect(refused.statusCode).toBe(403);
    expect(refused.json()).toMatchObject({ error: "voice_consent_required" });
    expect((await post({ ...clip, consent: { ...consent, retention: "transcript" } })).statusCode).toBe(400);
    expect(transcribe).not.toHaveBeenCalled();
    expect(ask).not.toHaveBeenCalled();
    expect(runTask).not.toHaveBeenCalled();
    expect(synthesize).not.toHaveBeenCalled();
  });

  it("returns a reviewable transcript to the paired device without a finance task", async () => {
    const queue = () => deviceSend({ method: "GET", url: `${bookPath()}/orchestrator` });
    const before = await queue();
    expect(before.statusCode).toBe(200);
    const response = await deviceSend({ method: "POST", url: voicePath("transcribe"), payload: clip });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      transcript: rawTranscript, language: "en-US", inputProvider: "openai-whisper", retention: "none",
    });
    expect(transcribe).toHaveBeenCalledOnce();
    expect(transcribe).toHaveBeenCalledWith({
      audio, filename: "clip.m4a", contentType: "audio/mp4", language: "en-US",
    }, expect.any(AbortSignal), { openai: null, sarvam: null });
    const after = await queue();
    expect(after.statusCode).toBe(200);
    expect(after.json().tasks).toEqual(before.json().tasks);
    expect(ask).not.toHaveBeenCalled();
    expect(runTask).not.toHaveBeenCalled();
    expect(synthesize).not.toHaveBeenCalled();
  });

  it("rejects an oversized chunked upload before the client finishes writing", async () => {
    const payload = new PassThrough();
    payload.write(Buffer.alloc(4 * 1024 * 1024));
    payload.write(Buffer.alloc(4 * 1024 * 1024 + 1));
    // End the fixture stream even when a regression waits for EOF.
    const end = setTimeout(() => payload.end(), 2_000);
    try {
      const response = await app.inject({
        method: "POST", url: voicePath("transcribe"), payload,
        headers: { "content-type": "application/json", "transfer-encoding": "chunked" },
      });
      expect(response.statusCode).toBe(413);
      expect(response.json()).toMatchObject({ error: "payload_too_large" });
      expect(payload.writableEnded).toBe(false);
      expect(transcribe).not.toHaveBeenCalled();
    } finally {
      clearTimeout(end);
      payload.destroy();
    }
  });

  it("queues only the reviewed text once and keeps the result available through a speech outage", async () => {
    const text = "Show balances for May";
    const requestId = randomUUID();
    const history = [{ role: "user", text: "Open my balance report." }];
    const payload = { requestId, text, history };
    const submit = (body = payload) => deviceSend({ method: "POST", url: voicePath("submit"), payload: body });
    const unexpectedAudio = await deviceSend({ method: "POST", url: voicePath("submit"), payload: { ...payload, ...clip, mode: "administration" } });
    expect(unexpectedAudio.statusCode).toBe(400);
    const [first, repeated] = await Promise.all([submit(), submit()]);
    expect(first.statusCode).toBe(202);
    expect(repeated.statusCode).toBe(202);
    const { id } = first.json();
    expect(repeated.json()).toMatchObject({ id, goal: text, mode: "finance", status: "queued", result: null });
    expect((await submit({ ...payload, text: "Replace the submitted request" })).statusCode).toBe(409);
    const queue = await deviceSend({ method: "GET", url: `${bookPath()}/orchestrator` });
    expect(queue.json().tasks.map((task: { id: string }) => task.id)).toEqual([id]);
    expect(transcribe).not.toHaveBeenCalled();
    expect(synthesize).not.toHaveBeenCalled();

    const taskPath = `${bookPath()}/orchestrator/${id}`;
    const speechPath = voicePath(`tasks/${id}/speech`);
    const get = () => deviceSend({ method: "GET", url: taskPath });
    const play = (payload: unknown = { language: "en-US", consent }) => deviceSend({ method: "POST", url: speechPath, payload });
    expect((await play()).statusCode).toBe(409);
    expect(synthesize).not.toHaveBeenCalled();

    await worker.start();
    try {
      await vi.waitFor(async () => expect((await get()).json()).toMatchObject({ status: "completed", result: answer }), { timeout: 4_000 });
      expect(runTask).toHaveBeenCalledOnce();
      const [claimed] = runTask.mock.calls[0]!;
      expect(claimed.input).toEqual({ requestId, goal: text, mode: "finance", source: "voice", history, start: true, resources: [], project: expect.any(String) });

      for (const scope of [
        { tenant, principal: peer, path: bookPath() },
        { tenant, principal: devicePrincipal, path: bookPath(tenant, "secondary") },
        { tenant: other, principal: devicePrincipal, path: bookPath(other) },
      ]) {
        const actor = { tenant: scope.tenant, principal: scope.principal };
        expect((await send({ ...actor, method: "GET", url: `${scope.path}/orchestrator/${id}` })).statusCode).toBe(404);
        expect((await send({ ...actor, method: "POST", url: `${scope.path}/voice/tasks/${id}/speech`, payload: { language: "en-US", consent } })).statusCode).toBe(404);
      }
      expect((await play({ language: "hi-IN", consent })).statusCode).toBe(403);
      expect((await play({ language: "en-US", consent: { ...consent, granted: false } })).statusCode).toBe(403);
      expect(synthesize).not.toHaveBeenCalled();

      synthesize.mockRejectedValueOnce(new VoiceProviderError("openai-whisper", "synthetic outage", 503));
      expect((await play()).statusCode).toBe(502);
      expect((await get()).json()).toMatchObject({ id, status: "completed", result: answer });
      const speech = await play();
      expect(speech.statusCode).toBe(200);
      expect(speech.json()).toMatchObject({
        outputProvider: "openai-whisper", audioContentType: "audio/wav", audioBase64: Buffer.from("fixture speech").toString("base64"),
      });
      // The fifth argument is the provider the device asked for; none here, so the workspace's default.
      expect(synthesize).toHaveBeenCalledWith(spokenReply(answer.reply), "en-US", expect.any(AbortSignal), { openai: null, sarvam: null }, undefined);
      expect(runTask).toHaveBeenCalledOnce();
    } finally {
      worker.stop();
    }
  });

  it("keeps legacy transcription while requiring explicit reviewed submission", async () => {
    const response = await send({ method: "POST", url: voicePath("turn"), tenant, principal: owner, payload: clip });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      transcript: rawTranscript, inputProvider: "openai-whisper", reviewRequired: true,
      outputProvider: "none", audioBase64: "",
      answer: { cards: [] },
    });
    expect(ask).not.toHaveBeenCalled();
    expect(transcribe).toHaveBeenCalledOnce();
    expect(synthesize).not.toHaveBeenCalled();
  });

  it("admits one speech call per person and aborts it on a post-upload disconnect", async () => {
    await app.listen({ host: "127.0.0.1", port: 0 });
    let active: AbortSignal | undefined;
    transcribe.mockImplementationOnce((_input, signal) => new Promise((_, reject) => {
      active = signal;
      signal!.addEventListener("abort", () => reject(signal!.reason), { once: true });
    }));
    const url = voicePath("transcribe");
    const raw = JSON.stringify(clip);
    const options = signed({ method: "POST", url, headers: { "x-kuber-tenant": tenant, "x-kuber-principal": owner }, payload: raw });
    const connection = request({ method: "POST", hostname: "127.0.0.1", port: (app.server.address() as AddressInfo).port,
      path: url, headers: { ...options.headers, "content-length": Buffer.byteLength(raw) } });
    connection.on("error", () => {});
    connection.end(raw);
    try {
      await vi.waitFor(() => expect(active).toBeDefined());
      expect((await send({ method: "POST", url, tenant, principal: owner, payload: clip })).statusCode).toBe(429);
      expect(transcribe).toHaveBeenCalledOnce();
      connection.destroy();
      await vi.waitFor(() => expect(active!.aborted).toBe(true));
      await vi.waitFor(async () => expect((await send({ method: "POST", url, tenant, principal: owner, payload: clip })).statusCode).toBe(200));
    } finally { connection.destroy(); }
  });
});
