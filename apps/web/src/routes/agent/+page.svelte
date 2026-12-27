<script lang="ts">
  import { useT } from "$lib/i18n";
  const tx = useT();
  import BrandImg from "$lib/components/BrandImg.svelte";
  import { enhance } from "$app/forms";
  import { page } from "$app/state";
  import { onMount, tick, untrack } from "svelte";
  import Icon from "$lib/components/Icon.svelte";
  import PlanCard from "$lib/components/PlanCard.svelte";
  import Answer from "$lib/components/Answer.svelte";
  import ZteApproval from "$lib/components/ZteApproval.svelte";
  import AgentPlanView from "$lib/components/AgentPlanView.svelte";
  import AgentQuestionForm from "$lib/components/AgentQuestionForm.svelte";
  import AttachControl from "$lib/components/AttachControl.svelte";
  import { uploadAttachment, withAttachmentContext, type AttachmentResult } from "$lib/attach";
  import type { AgentPlan, AgentQuestion, ContextManifest, OrchestratorTask, Plan, VoiceSpeech, VoiceTranscript } from "$lib/server/api";
  import { goto } from "$app/navigation";
  import { chatScope, readSession, writeSession, readThread, threadId } from "$lib/chat-resume";
  import { takeHandoff } from "$lib/ask.svelte";
  import { engineLabel } from "$lib/format";

  let { data } = $props();
  type Turn = { turnId?:string;rated?:'up'|'down';rateNote?:string;manifest?:ContextManifest;taskId?:string;taskStatus?:string;taskActivity?:string;taskQuestion?:AgentQuestion|null;taskPlan?:AgentPlan|null;voiceLocale?:string;voiceReply?:boolean;id: number; question: string; reply: string; cards: Plan[]; zteApprovals?: { flagOnly?: boolean; requestId: string; turnId: string; tool: string; risk: string; detail: string }[]; suggestions?: string[]; engine?: string; source?: string[]; period?: { from: string; to: string; postingDate: string }; error?: boolean; file?: string; attachment?: AttachmentResult };
  let turns = $state<Turn[]>([]);
  /** AGT-32: record a rating on the turn without reloading the conversation. */
  const rateWith = (turn: Turn) => () => async ({ result }: { result: { type: string; data?: Record<string, unknown> } }) => {
    const d = (result.data ?? {}) as { rating?: 'up' | 'down'; examples?: number; message?: string };
    turns = turns.map((t) => t.id !== turn.id ? t : result.type === "success"
      ? { ...t, rated: d.rating, rateNote: d.examples ? "Thanks. Kept for review so the agent can learn from it." : "Thanks, noted." }
      : { ...t, rated: undefined, rateNote: d.message ?? "Q-Kuber could not record the rating." });
  };
  let message = $state("");
  let file = $state<File | null>(null), instrument = $state("BANK"), attachProblem = $state("");
  // Attaching uses the capture permission (as /scan and /import do); unknown permissions leave it to the core to refuse.
  const canAttach = $derived(!data.shell?.permissions || data.shell.permissions.includes("capture"));
  let project=$state("");
  let requestId=$state("");
  let conversationId=$state("");
  let restoring = $state(false), resumeError = $state("");
  let resumeRequest: AbortController | undefined;
  let scope = "";
  const conversationKey = () => "kuber-conversation:" + scope;
  const projectKey = () => "kuber-project:" + scope;
  const scrollKey = () => "kuber-agent-scroll:" + scope + ":" + conversationId;
  function savePosition() {
    if (messageList && !restoring && !resumeError && conversationId && turns.length) {
      const { scrollTop, scrollHeight, clientHeight } = messageList;
      writeSession(scrollKey(), scrollHeight - clientHeight - scrollTop < 3 ? "end" : String(scrollTop));
    }
  }
  const lastManifest=$derived(turns.findLast(t=>t.manifest)?.manifest);
  /** AGT-25: start a fresh saved conversation (the old one stays in the list). */
  async function newConversation() {
    savePosition();
    resumeRequest?.abort();
    restoring = false; resumeError = "";
    conversationId = crypto.randomUUID(); requestId = crypto.randomUUID();
    project = "chat-" + crypto.randomUUID();
    writeSession(conversationKey(), conversationId); writeSession(projectKey(), project);
    turns = []; historyQuery = ""; message = ""; file = null;
    if (page.url.searchParams.has("c")) {
      const url = new URL(page.url); url.searchParams.delete("c");
      await goto(url, { replaceState: true, noScroll: true });
    }
    composer?.focus({preventScroll: true});
  }
  const blockedTasks=$derived(turns.filter(turn=>turn.taskId&&["blocked","failed"].includes(turn.taskStatus??"")));
  const activeTasks=$derived(turns.filter(turn=>turn.taskId&&["queued","running"].includes(turn.taskStatus??"")));
  let mode = $state("auto");
  let busy = $state(false);
  let phase = $state("");
  let historyQuery = $state("");
  let commandOpen = $state(false);
  let toolsOpen = $state(false);
  let contextOpen = $state(false);
  let voiceNotice = $state("");
  let voiceRecording = $state(false);
  let voiceBusy = $state(false);
  let voiceConsent = $state(false);
  let voiceLanguage = $state("en-US");
  let voiceDraft = $state<{ transcript: VoiceTranscript; locale: string; text: string } | null>(null);
  let voicePlayback = $state<{ turn: number; url: string } | null>(null);
  let pendingVoice = $state<{ requestId: string; text: string; history: unknown; locale: string; accounting?: { from: string; to: string; postingDate: string } } | null>(null);
  let voiceOperation: AbortController | null = null;
  let voiceTimer: ReturnType<typeof setTimeout> | undefined;
  let voiceRecorder: MediaRecorder | null = null;
  let voiceStream: MediaStream | null = null;
  let composer: HTMLTextAreaElement;
  let messageList: HTMLDivElement;
  let form: HTMLFormElement;
  let seq = 0;
  const history = $derived(JSON.stringify(turns.slice(-8).flatMap((t) => [{ role: "user", text: t.question }, { role: "assistant", text: t.reply }])));
  const toolLabel = (name: string) => name.replace(/^kuber_/, "").replace(/^ext_/, "external ").replace(/_/g, " ");
  const promptIdeas = ["What needs my attention today?", "Show cash and runway", "Review this month’s expenses"];
  const slashCommands = [
    { command: "/help", title: "Show what Q-Kuber can do", prompt: "Help me understand the finance tasks Q-Kuber can do in this workspace." },
    { command: "/cash", title: "Review cash and runway", prompt: "Review current cash position and runway, with source period and key assumptions." },
    { command: "/close", title: "Check month-end close", prompt: "Show month-end close readiness, open items, owners and next actions." },
    { command: "/reports", title: "Explore financial reports", prompt: "Show the available financial reports and their current reporting periods." },
    { command: "/tasks", title: "Review work needing attention", prompt: "What finance work and approvals need attention today?" },
  ];
  const visibleTurns = $derived(turns.filter((turn) => !historyQuery || turn.question.toLowerCase().includes(historyQuery.toLowerCase())));
  const matchingCommands = $derived(slashCommands.filter((item) => item.command.startsWith(message.trim().split(/\s/)[0] ?? "/")));

  // Messages live on the server. Store only the active IDs and scroll position in this tab.
  async function resumeChat(nextScope: string, requested: string | null) {
    savePosition();
    resumeRequest?.abort();
    resumeRequest = new AbortController();
    const { signal } = resumeRequest;
    scope = nextScope;
    const opened = requested ? data.opened : null;
    const transfer = takeHandoff();
    const handed = !requested && transfer?.scope === scope ? transfer : null;
    const prior = readSession(conversationKey());
    const saved = threadId(prior) ? prior : null;
    project = handed?.project ?? readSession(projectKey()) ?? "chat-" + crypto.randomUUID();
    writeSession(projectKey(), project);
    requestId = crypto.randomUUID();
    conversationId = opened?.id ?? handed?.conversationId ?? saved ?? crypto.randomUUID();
    historyQuery = ""; turns = []; message = ""; file = null;
    restoring = true; resumeError = "";
    try {
      if (requested && (!opened || opened.id !== requested)) {
        resumeError = "This conversation is unavailable in the selected book.";
        return;
      }
      writeSession(conversationKey(), conversationId);
      if (handed) {
        turns = handed.turns.map(t => ({ ...t, id: ++seq, cards: t.cards ?? [] }));
        message = handed.draft;
        if (["auto","finance","administration"].includes(handed.mode)) mode = handed.mode;
      } else {
        const items = opened?.items ?? (saved ? await readThread(saved, page.data.session!.book!, signal) : []);
        if (signal.aborted) return;
        if (items === null) {
          // A deleted thread must not be re-created under its old identifier.
          conversationId = crypto.randomUUID();
          writeSession(conversationKey(), conversationId);
        }
        turns = (items ?? []).map(item => ({ id: ++seq, question: item.question, reply: item.reply,
          cards: [], taskId: item.refs.task, taskStatus: item.refs.task ? "queued" : undefined, error: item.refs.outcome === "error" }));
      }
    } catch {
      if (!signal.aborted) resumeError = "Unable to load this conversation. Retry or start a new chat.";
    } finally {
      if (!signal.aborted) restoring = false;
    }
    await tick();
    if (signal.aborted || resumeError) return;
    resize();
    const y = handed ? null : readSession(scrollKey());
    if (messageList) messageList.scrollTop = y !== null && Number.isFinite(Number(y)) ? Number(y) : messageList.scrollHeight;
    composer?.focus({ preventScroll: true });
  }

  const sessionScope = $derived(chatScope(page.data.session));
  const openId = $derived(page.url.searchParams.get("c"));
  $effect(() => {
    const nextScope = sessionScope, requested = openId;
    untrack(() => { void resumeChat(nextScope, requested); });
  });

  onMount(() => {
    let polling=false;
    const pollController = new AbortController();
    const timer=setInterval(async()=>{
      if(polling||!turns.some(turn=>turn.taskId&&['queued','running'].includes(turn.taskStatus??'')))return;
      polling=true;
      try{
        const response=await fetch('/orchestrator/status', { signal: pollController.signal });if(!response.ok)return;
        const board=await response.json();
        const byId = new Map<string, OrchestratorTask>(board.tasks.map((task: OrchestratorTask) => [task.id, task]));
        await Promise.all(turns.filter(turn => turn.voiceLocale && turn.taskId && !byId.has(turn.taskId) &&
          ["queued", "running"].includes(turn.taskStatus ?? "")).map(async turn => {
          try {
            const task = await voiceRequest<OrchestratorTask>("status", { taskId: turn.taskId }, pollController.signal);
            byId.set(task.id, task);
          } catch { /* a later poll can recover */ }
        }));
        if (pollController.signal.aborted) return;
        turns=turns.map(turn=>{
          const task=turn.taskId ? byId.get(turn.taskId) : undefined;
          if(!task)return turn;
          return {...turn,taskStatus:task.status,taskActivity:task.progress?.current,taskQuestion:task.question??null,taskPlan:task.plan??null,...(task.result?{reply:task.result.reply,cards:task.result.cards??[],suggestions:task.result.suggestions,engine:task.result.engine,source:task.result.answeredFrom,period:task.result.accountingContext,voiceReply:!!turn.voiceLocale,error:task.result.outcome==='error'}:{})};
        });
      }catch{/* A later poll can recover from a transient connection failure. */}finally{polling=false;}
    },3000);

    window.addEventListener("pagehide", savePosition);
    const whenHidden = () => { if (document.hidden) cancelVoice(); };
    document.addEventListener("visibilitychange", whenHidden);
    return () => { savePosition(); resumeRequest?.abort(); window.removeEventListener("pagehide", savePosition); pollController.abort(); clearInterval(timer); document.removeEventListener("visibilitychange", whenHidden); cancelVoice(); };
  });
  async function suggest(value: string) { message = value; await tick(); form?.requestSubmit(); }
  function resize() { if (composer) { composer.style.height = "auto"; composer.style.height = `${Math.min(composer.scrollHeight, 168)}px`; } }
  function haptic(pattern: number | number[] = 12) {
    try { if ("vibrate" in navigator) navigator.vibrate(pattern); } catch { /* unsupported device */ }
  }
  function keydown(event: KeyboardEvent) {
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      const command = slashCommands.find((item) => item.command === message.trim());
      if (command) { message = command.prompt; commandOpen = false; resize(); return; }
      if (!busy && (message.trim() || file)) form?.requestSubmit();
    }
    if (event.key === "Escape") { commandOpen = false; toolsOpen = false; contextOpen = false; }
  }
  const maxVoiceBytes = 5 * 1024 * 1024;
  const speechConsent = { granted: true, retention: "none" };
  function releaseRecorder() {
    clearTimeout(voiceTimer);
    const recorder = voiceRecorder;
    voiceRecorder = null;
    if (recorder && recorder.state !== "inactive") recorder.stop();
    voiceStream?.getTracks().forEach(track => track.stop());
    voiceStream = null;
    voiceRecording = false;
  }
  function clearPlayback() {
    if (voicePlayback) URL.revokeObjectURL(voicePlayback.url);
    voicePlayback = null;
  }
  function cancelVoice() {
    voiceOperation?.abort(); voiceOperation = null; voiceBusy = false;
    releaseRecorder(); clearPlayback();
  }
  function startVoiceOperation() {
    const operation = new AbortController();
    voiceOperation = operation; voiceBusy = true; voiceNotice = "";
    return operation;
  }
  function finishVoiceOperation(operation: AbortController) {
    if (voiceOperation === operation) { voiceOperation = null; voiceBusy = false; }
  }
  class VoiceRequestError extends Error {
    readonly status: number;
    constructor(status: number, message: string) { super(message); this.status = status; }
  }
  async function voiceRequest<T>(stage: string, body: unknown, signal: AbortSignal): Promise<T> {
    const response = await fetch(`/agent/voice/${stage}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal });
    const value = await response.json();
    if (!response.ok) throw new VoiceRequestError(response.status, value.message ?? "Q-Kuber could not complete the voice request.");
    return value as T;
  }
  async function transcribeRecording(blob: Blob, locale: string) {
    if (!voiceConsent || !blob.size || blob.size > maxVoiceBytes) {
      voiceNotice = "Record a clip between 1 byte and 5 MB, or type your request.";
      return;
    }
    const operation = startVoiceOperation();
    try {
      const audioBase64 = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onerror = () => reject(reader.error);
        reader.onload = () => resolve(String(reader.result).split(",")[1] ?? "");
        reader.readAsDataURL(blob);
      });
      operation.signal.throwIfAborted();
      const contentType = blob.type.split(";")[0] || "audio/webm";
      const filename = contentType.includes("mp4") ? "voice.m4a" : "voice.webm";
      const transcript = await voiceRequest<VoiceTranscript>("transcribe", { audioBase64, contentType, filename, language: locale, consent: speechConsent }, operation.signal);
      if (!operation.signal.aborted) voiceDraft = { transcript, locale, text: transcript.transcript };
    } catch (error) {
      if (!operation.signal.aborted) voiceNotice = error instanceof Error ? error.message : "Could not transcribe the clip.";
    } finally { finishVoiceOperation(operation); }
  }
  async function toggleVoice() {
    if (voiceRecording) { if (voiceRecorder?.state === "recording") voiceRecorder.stop(); return; }
    if (voiceBusy || voiceDraft || pendingVoice) return;
    if (!voiceConsent || !navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
      voiceNotice = "Enable voice consent and microphone access, or type your request.";
      return;
    }
    const locale = voiceLanguage;
    const operation = startVoiceOperation();
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (operation.signal.aborted) { stream.getTracks().forEach(track => track.stop()); return; }
      voiceStream = stream;
      const preferred = ["audio/webm;codecs=opus", "audio/mp4", "audio/webm"].find(type => MediaRecorder.isTypeSupported(type));
      const recorder = new MediaRecorder(stream, preferred ? { mimeType: preferred } : undefined);
      voiceRecorder = recorder;
      const chunks: Blob[] = [];
      let bytes = 0;
      recorder.ondataavailable = event => {
        if (voiceRecorder !== recorder || !event.data.size) return;
        bytes += event.data.size;
        if (bytes <= maxVoiceBytes) chunks.push(event.data);
        else { releaseRecorder(); voiceNotice = "The recording exceeded 5 MB. Record a shorter clip."; }
      };
      recorder.onerror = () => { if (voiceRecorder === recorder) { releaseRecorder(); voiceNotice = "The microphone stopped recording."; } };
      recorder.onstop = () => {
        if (voiceRecorder !== recorder) return;
        releaseRecorder();
        void transcribeRecording(new Blob(chunks, { type: recorder.mimeType || "audio/webm" }), locale);
      };
      recorder.start(250);
      voiceTimer = setTimeout(() => { if (recorder.state === "recording") recorder.stop(); }, locale.endsWith("-IN") ? 29_000 : 60_000);
      voiceRecording = true; haptic();
    } catch {
      if (!operation.signal.aborted) { releaseRecorder(); voiceNotice = "Microphone access is unavailable. Check browser settings or type your request."; }
    } finally { finishVoiceOperation(operation); }
  }
  async function submitVoice() {
    if (voiceBusy) return;
    const text = voiceDraft?.text.trim();
    if (!pendingVoice && (!text || text.length > 2000 || !voiceDraft)) return;
    const selected = page.data.accounting;
    const accounting = selected ? { from: selected.from, to: selected.to, postingDate: selected.postingDate } : undefined;
    const submission = pendingVoice ?? { requestId: crypto.randomUUID(), text: text!, history: JSON.parse(history).slice(-8), locale: voiceDraft!.locale, accounting };
    pendingVoice = submission;
    const operation = startVoiceOperation();
    try {
      const { locale, ...body } = submission;
      const task = await voiceRequest<OrchestratorTask>("submit", body, operation.signal);
      if (operation.signal.aborted) return;
      turns = [...turns, { id: ++seq, question: task.goal, reply: task.result?.reply ?? "Queued for background work.",
        cards: task.result?.cards ?? [], taskId: task.id, taskStatus: task.status, voiceLocale: locale, voiceReply: !!task.result }];
      pendingVoice = null; voiceDraft = null;
      await tick(); messageList?.scrollTo({ top: messageList.scrollHeight });
    } catch (error) {
      if (operation.signal.aborted) return;
      if (error instanceof VoiceRequestError && [400, 401, 403, 404, 413, 422, 429].includes(error.status)) pendingVoice = null;
      voiceNotice = error instanceof Error ? error.message : "Task submission could not be confirmed.";
    } finally { finishVoiceOperation(operation); }
  }
  async function playVoice(turn: Turn) {
    if (!voiceConsent || voiceBusy || !turn.taskId || !turn.voiceLocale) return;
    clearPlayback();
    const operation = startVoiceOperation();
    try {
      const audio = await voiceRequest<VoiceSpeech>("speech", { taskId: turn.taskId, language: turn.voiceLocale, consent: speechConsent }, operation.signal);
      if (operation.signal.aborted) return;
      const bytes = Uint8Array.from(atob(audio.audioBase64), character => character.charCodeAt(0));
      voicePlayback = { turn: turn.id, url: URL.createObjectURL(new Blob([bytes], { type: audio.audioContentType })) };
    } catch (error) {
      if (!operation.signal.aborted) voiceNotice = error instanceof Error ? error.message : "Reply audio is unavailable. You can still read the reply.";
    } finally { finishVoiceOperation(operation); }
  }
</script>

<svelte:head>
  <title>{tx("Q-Kuber Agent")}</title>
</svelte:head>

<main class="agent-window" class:working={busy}>
  <header class="agent-top">
    <a href="/" class="brand" aria-label={tx("Return to Q-Kuber home")}><span class="brand-mark"><BrandImg size={34} /></span><span>{tx("Q-Kuber")}</span></a>
    <div class="top-title"><span class="eyebrow">{tx("FINANCE AGENT")}</span><span class="connection"><i></i> {busy ? "Submitting your request" : activeTasks.length ? `Working on ${activeTasks.length} task(s)` : blockedTasks.length ? "A task needs attention" : "Ready when you are"}</span></div>
    <div class="top-actions">
      <label class="sr-only" for="agent-mode">{tx("Agent mode")}</label>
      {#if page.data.shell?.canManageAdmin}<select id="agent-mode" name="mode" form="agent-ask" bind:value={mode} aria-label={tx("Agent mode")}><option value="auto">{tx("Auto")}</option><option value="finance">{tx("Finance")}</option><option value="administration">{tx("Development")}</option></select>{/if}
      <details class="provider-route"><summary>{tx("Auto · governed")}</summary><div><strong>{tx("Provider route")}</strong><p>{tx("OpenAI primary with Anthropic fallback when configured. Provider selection follows the approved gateway route; per-model selection is not exposed by the current API.")}</p></div></details>
      <button type="button" class="window-action" aria-label={tx("Close agent window")} title={tx("Close window")} onclick={() => window.close()}><Icon name="x" size={18} /></button>
    </div>
  </header>

  <div class="workspace">
    <aside class="context-rail">
      <div class="rail-head"><div class="rail-label">{tx("WORKSPACE")}</div><button class="new-chat" type="button" onclick={newConversation} aria-label={tx("Start a new chat")} title={tx("New chat")}>＋ <span>{tx("New chat")}</span></button></div>
      <div class="book-card"><span class="book-icon"><Icon name="book" size={16} /></span><span><strong>{page.data.session?.book ?? "Current book"}</strong><small>{page.data.session?.tenant ?? "Q-Kuber finance"}</small></span></div>
      <div class="rail-label task-label">TASKS & HISTORY <span class="session-pill">{tx("THIS SESSION")}</span></div>
      {#if busy}
        <div class="task-item active"><span class="task-spinner"></span><span><strong>{tx("Working on your request")}</strong><small>{tx("Reasoning and checking available actions")}</small></span></div>
      {:else if activeTasks.length}
        <div class="task-item active"><span class="task-spinner"></span><span><strong>{activeTasks.length} task(s) queued or in progress</strong><small>{activeTasks.at(-1)?.taskActivity ?? "Work continues in Orchestrator"}</small></span></div>
      {:else if turns.length}
        <div class="task-item" class:complete={!turns.at(-1)?.taskId||turns.at(-1)?.taskStatus==="completed"}><span class="task-check">{turns.at(-1)?.taskStatus==="blocked"||turns.at(-1)?.taskStatus==="failed"?"!":"✓"}</span><span><strong>{tx("Latest request")}</strong><small>{turns.at(-1)?.taskStatus?.replaceAll("_"," ")??"Response received"} · this session</small></span></div>
      {:else}
        <div class="quiet-empty">{tx("Your active work will appear here as Q-Kuber handles it.")}</div>
      {/if}
      {#if turns.length}
        <label class="history-search"><Icon name="search" size={14} /><input aria-label={tx("Search this session")} bind:value={historyQuery} placeholder={tx("Search this session")} /></label>
        <nav class="history-list" aria-label={tx("Current session chat history")}>
          {#each visibleTurns.slice().reverse() as turn (turn.id)}
            <button type="button" class="history-entry" onclick={() => document.getElementById(`turn-${turn.id}`)?.scrollIntoView({ behavior: "smooth", block: "start" })}><span class="history-dot"></span><span>{turn.question}</span></button>
          {/each}
          {#if !visibleTurns.length}<p class="quiet-empty">{tx("No matching messages in this session.")}</p>{/if}
        </nav>
      {/if}
      <a class="context-button" href="/orchestrator">{tx("Orchestrator · all tasks ↗")}</a>
      <div class="rail-label task-label">{tx("CONTEXT")}</div>
      <button class="context-button" type="button" onclick={() => contextOpen = !contextOpen} aria-expanded={contextOpen}><span>{tx("What Q-Kuber saw")}</span><span class="context-count">{lastManifest?.conversation ? `${lastManifest.conversation.verbatimTurns}+${lastManifest.conversation.summarisedTurns} turns` : `${Math.min(turns.length, 3)}/3 turns`} ↗</span></button>
      {#if contextOpen}<div class="context-detail">
        {#if lastManifest}
          <p>Last answer: {lastManifest.conversation ? `${lastManifest.conversation.verbatimTurns} recent turns word for word${lastManifest.conversation.summarisedTurns ? ` and ${lastManifest.conversation.summarisedTurns} older turns as a summary (${lastManifest.conversation.summaryChars} characters) that keeps every plan, task and approval` : ""}` : `${lastManifest.history} earlier messages`}; {lastManifest.memoryItems} memory item{lastManifest.memoryItems === 1 ? "" : "s"}; your role's mandate.</p>
          <p>{lastManifest.steps.length} reasoning step{lastManifest.steps.length === 1 ? "" : "s"}: {lastManifest.steps.at(-1)?.tools ?? 0} tools offered, {lastManifest.steps.at(-1)?.evidence ?? 0} results kept as evidence{lastManifest.steps.some(s => s.compactedCalls) ? `, older steps compacted` : ""}.</p>
          {#if lastManifest.tier}<p>Model: the {lastManifest.tier} tier{lastManifest.steps.at(-1)?.model ? ` (${lastManifest.steps.at(-1)?.model})` : ""}{lastManifest.check ? `; the independent check on the ${lastManifest.check.tier} tier` : ""}.{lastManifest.threadMessages ? ` ${lastManifest.threadMessages} message${lastManifest.threadMessages === 1 ? "" : "s"} from the task's thread.` : ""}</p>{/if}
        {:else}<p>{tx("This conversation is saved on the server for you only, sealed. Q-Kuber receives the last 3 exchanges word for word and a summary of older ones that never drops a plan, task or approval.")}</p>{/if}
      </div>{/if}
      <div class="rail-label task-label">{tx("SAVED CONVERSATIONS")}</div>
      <button class="context-button" type="button" onclick={newConversation}><span>{tx("New conversation")}</span><span class="context-count">+</span></button>
      {#if data.conversations.length}
        <nav class="history-list" aria-label={tx("Saved conversations")}>
          {#each data.conversations.slice(0, 12) as c (c.id)}
            <div class="saved-row" class:current={c.id === conversationId}>
              <a class="history-entry" href={`/agent?c=${c.id}`} aria-current={c.id === conversationId ? "page" : undefined}><span class="history-dot"></span><span>{c.title}</span><small class="saved-meta">{c.turns} turn{c.turns === 1 ? "" : "s"}</small></a>
              <form method="POST" action="?/forget" use:enhance={() => async ({ update }) => { if (c.id === conversationId) await newConversation(); await update(); }}><input type="hidden" name="conversationId" value={c.id} /><button class="forget" aria-label={`Forget ${c.title}`} title={tx("Forget: erases the text")}>×</button></form>
            </div>
          {/each}
        </nav>
      {/if}
      <div class="tool-access"><div class="rail-label">{tx("CAPABILITIES")}</div><button class="capability-button" type="button" onclick={() => toolsOpen = !toolsOpen} aria-expanded={toolsOpen}><span>{tx("Skills & connectors")}</span><span class="cap-count">{tx("Manage ↗")}</span></button>
        {#if toolsOpen}<div class="capability-detail"><p>{tx("Task-specific skill activation and MCP connector toggles are not yet wired into this chat. Workspace skill approvals remain available in settings.")}</p><a href="/settings/skills">{tx("Review skill approvals")}</a></div>{/if}
      </div>
      {#if data.copilot.engine === "rules"}<div class="provider-note"><span class="note-dot"></span><span>{tx("Reasoning provider unavailable. Q-Kuber may use built-in finance rules.")}</span></div>{/if}
      <div class="approval-note"><Icon name="shield" size={15} /><span>{tx("Actions that change financial records remain subject to Q-Kuber’s approval controls.")}</span></div>
      <a class="rail-home" href="/">{tx("← Return to finance workspace")}</a>
    </aside>

    <section class="conversation" aria-label={tx("Conversation with Q-Kuber")}>
      {#if data.pending?.length}<section class="pending-review"><div class="review-heading"><Icon name="shield" size={16} /><span>{tx("Awaiting your review")}</span><span class="pending-count">{data.pending.length}</span></div><div class="pending-cards">{#each data.pending as plan (plan.planId)}<PlanCard {plan} compact />{/each}</div></section>{/if}
      <div class="messages" bind:this={messageList} onscroll={savePosition} aria-live="polite" aria-relevant="additions text">
        {#if restoring}
          <p role="status">{tx("Opening the thread…")}</p>
        {:else if resumeError}
          <p role="alert">{resumeError} <button type="button" onclick={() => page.url.searchParams.has("c") ? window.location.reload() : resumeChat(scope, null)}>{tx("Retry")}</button></p>
        {:else if turns.length === 0}
          <div class="welcome">
            <div class="orb-wrap" aria-hidden="true"><div class="orb"><span></span><span></span><span></span></div><i class="orbit orbit-one"></i><i class="orbit orbit-two"></i></div>
            <p class="eyebrow">{tx("YOUR FINANCE COPILOT")}</p>
            <h1>What would you like<br />to understand or get done?</h1>
            <p class="welcome-copy">{tx("Ask about performance, investigate a variance, or move a finance task forward. Q-Kuber will show its findings and ask for review where required.")}</p>
            <div class="idea-list">{#each promptIdeas as idea}<button type="button" class="idea" onclick={() => suggest(idea)} disabled={busy}><span>{idea}</span><span aria-hidden="true">↗</span></button>{/each}</div>
          </div>
        {:else}
          {#each turns as turn (turn.id)}
            <article class="turn" id="turn-{turn.id}">
              <div class="user-message"><span class="avatar">{page.data.session?.name?.[0]?.toUpperCase() ?? "Y"}</span><p>{#if turn.file}<span class="file-sent"><Icon name="paperclip" size={13} /> {turn.file}</span>{#if turn.question}<br />{/if}{/if}{turn.question}</p></div>
              <div class="assistant-message"><div class="assistant-avatar"><BrandImg size={26} /></div><div class="answer-body">
                {#if turn.attachment && turn.reply !== turn.attachment.summary}<p class="answer">{turn.attachment.summary}</p>{/if}
                <div class="answer" class:error={turn.error}><Answer text={turn.reply} /></div>
                {#if turn.attachment}<p class="answer"><a href={turn.attachment.link.href}>{turn.attachment.link.label} <span aria-hidden="true">→</span></a></p>{/if}
                {#if turn.taskId}<p class="meta-line"><a href="/orchestrator">Task {turn.taskStatus?.replaceAll("_"," ")}{turn.taskActivity&&turn.taskStatus==="running"?` · ${turn.taskActivity}`:""} · view in Orchestrator</a></p>{/if}
                {#if turn.taskId&&turn.taskStatus==="waiting"&&turn.taskQuestion}<AgentQuestionForm question={turn.taskQuestion} taskId={turn.taskId} onanswered={()=>{turns=turns.map(t=>t.id===turn.id?{...t,taskStatus:"queued",taskQuestion:null}:t);}}/>{/if}
                {#if turn.taskPlan}<AgentPlanView plan={turn.taskPlan} open={turn.taskStatus==="running"||turn.taskStatus==="waiting"}/>{/if}
                {#if turn.period}<p class="meta-line">Report selection {turn.period.from} to {turn.period.to} · Default posting date {turn.period.postingDate}</p>{/if}
                {#if turn.source?.length}<p class="meta-line">Checked using {turn.source.map(toolLabel).join(", ")}</p>{/if}
                {#if engineLabel(turn.engine)}<p class="meta-line">{engineLabel(turn.engine)}</p>{/if}
                {#if turn.turnId && !turn.error}
                  <div class="rating">
                    {#if turn.rateNote}<p class="meta-line" role="status">{turn.rateNote}</p>{/if}
                    {#if !turn.rated}
                      <form method="POST" action="?/rate" use:enhance={rateWith(turn)}><input type="hidden" name="turn" value={turn.turnId} /><input type="hidden" name="rating" value="up" /><button class="rate" aria-label={tx("This answer was right")} title={tx("Right")}>{tx("Right")}</button></form>
                      <details><summary class="rate">{tx("Not right")}</summary>
                        <form method="POST" action="?/rate" class="correct" use:enhance={rateWith(turn)}><input type="hidden" name="turn" value={turn.turnId} /><input type="hidden" name="rating" value="down" />
                          <textarea name="correction" rows="2" maxlength="2000" placeholder={tx("What should it have said? (optional)")} aria-label={tx("Correction")}></textarea><button class="rate">{tx("Send")}</button></form>
                      </details>
                    {/if}
                  </div>
                {/if}
                {#if turn.suggestions?.length}<div class="suggestions">{#each turn.suggestions as suggestion}<button class="suggestion" type="button" onclick={() => suggest(suggestion)}>{suggestion}</button>{/each}</div>{/if}
                {#if turn.zteApprovals?.length}{#each turn.zteApprovals as approval (approval.requestId)}<ZteApproval {approval} onanswered={(yes) => { if (yes && !approval.flagOnly) message = "Go on with the approved action"; }} />{/each}{/if}
                {#if turn.cards.length}{#if turn.cards.some((c) => c.kind === "write")}<div class="review-heading"><Icon name="shield" size={16} /><span>{tx("Review required")}</span></div>{/if}<div class="plan-stack" class:read-only={!turn.cards.some((c) => c.kind === "write")}>{#each turn.cards as plan (plan.planId)}<PlanCard plan={plan} compact />{/each}</div>{/if}
                {#if turn.voiceReply}
                  <button type="button" class="suggestion" disabled={!voiceConsent || voiceBusy || voiceRecording} onclick={() => playVoice(turn)}>{tx("Prepare reply audio")}</button>
                  {#if voicePlayback?.turn === turn.id}<audio controls src={voicePlayback.url} aria-label={tx("Q-Kuber reply audio")}></audio>{/if}
                {/if}
                <div class="message-feedback"><span>{tx("Was this useful?")}</span><button type="button" disabled title={tx("Feedback recording is not connected yet")}>{tx("Good answer")}</button><button type="button" disabled title={tx("Feedback recording is not connected yet")}>{tx("Needs work")}</button></div>
              </div></div>
            </article>
          {/each}
        {/if}
        {#if busy}<div class="assistant-message live-turn"><div class="assistant-avatar"><div class="mini-orb"></div></div><div class="thinking"><span>{phase}</span><i></i><i></i><i></i></div></div>{/if}
      </div>

      <div class="composer-area">
        {#if commandOpen && matchingCommands.length}<div class="command-menu" role="listbox" aria-label={tx("Q-Kuber commands")}>{#each matchingCommands as item}<button type="button" role="option" aria-selected={false} onclick={() => { message = item.prompt; commandOpen = false; composer?.focus(); resize(); }}><code>{item.command}</code><span>{item.title}</span><kbd>↵</kbd></button>{/each}</div>{/if}
        {#if canAttach}<AttachControl mode="chip" bind:file bind:instrument bind:problem={attachProblem} disabled={busy} />{/if}
        <form id="agent-ask" bind:this={form} method="POST" action="?/ask" class="composer glass" use:enhance={async ({ formData, cancel }) => {
          if (restoring || resumeError || !conversationId) { cancel(); return; }
          const target = conversationId;
          const question = message.trim(), attached = file;
          let attachment: AttachmentResult | undefined;
          if (attached) {
            // The file goes to its parser first; the agent then hears what was attached, never the raw bytes.
            busy = true; phase = `Reading ${attached.name}…`; file = null; attachProblem = "";
            try { attachment = await uploadAttachment(attached, instrument); }
            catch (err) {
              cancel(); busy = false; phase = "";
              if (target !== conversationId) return;
              turns = [...turns, { id: ++seq, question, file: attached.name, reply: err instanceof Error ? err.message : "Q-Kuber could not read that file.", cards: [], error: true }];
              return;
            }
            if (target !== conversationId) { cancel(); busy = false; phase = ""; return; }
            if (!question) {
              cancel(); busy = false; phase = "";
              turns = [...turns, { id: ++seq, question, file: attached.name, attachment, reply: attachment.summary, cards: [] }];
              return;
            }
            formData.set("text", withAttachmentContext(question, attachment));
          }
          busy = true; phase = "Adding your request to Orchestrator…"; haptic();
          return async ({ result, update }) => {
            busy = false; haptic([18, 45, 18]);
            if (target !== conversationId) { phase = ""; return; }
            const payload = (result.type === "success" || result.type === "failure") ? (result.data ?? {}) as Record<string, any> : {};
            if (result.type === "success" && payload.answer) {
              const answer = payload.answer;
              requestId=crypto.randomUUID();
              turns = [...turns, { id: ++seq, file: attached?.name, attachment, turnId: answer.turnId, manifest: answer.manifest, question, reply: answer.reply ?? "",taskId:answer.task?.id,taskStatus:answer.task?.status,cards: answer.cards ?? [], zteApprovals: answer.zteApprovals, suggestions: answer.suggestions, engine: answer.engine, source: answer.answeredFrom, period: answer.accountingContext }];
            } else turns = [...turns, { id: ++seq, question, file: attached?.name, attachment, reply: payload.message ?? "Q-Kuber could not complete this request. Please try again.", cards: [], error: true }];
            message = ""; resize(); phase = ""; await update({ reset: false, invalidateAll: false }); await tick(); messageList?.scrollTo({ top: messageList.scrollHeight, behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
          };
        }}>
          <label class="sr-only" for="agent-message">{tx("Message Q-Kuber")}</label>
          <button type="button" class="composer-tool" aria-label={tx("Open slash commands")} title={tx("Commands")} onclick={() => { message = "/"; commandOpen = true; composer?.focus(); }}>/</button>
          <textarea id="agent-message" name="text" rows="1" bind:this={composer} bind:value={message} oninput={() => { resize(); commandOpen = message.startsWith("/"); }} onkeydown={keydown} placeholder={tx("Message Q-Kuber…")} maxlength="2000"></textarea>
          <input type="hidden" name="project" value={project}/><input type="hidden" name="requestId" value={requestId}/>
          <input type="hidden" name="history" value={history} /><input type="hidden" name="conversationId" value={conversationId} />
          {#if canAttach}<AttachControl bind:file bind:instrument bind:problem={attachProblem} disabled={busy} />{/if}
          <button type="button" class="composer-tool voice-button" class:recording={voiceRecording} aria-label={voiceRecording ? "Stop voice recording" : "Start voice recording"} title={voiceRecording ? "Stop recording" : "Talk to Q-Kuber"} onclick={toggleVoice} disabled={voiceBusy || !!voiceDraft || !!pendingVoice}><span class="mic-mark">{voiceRecording ? "■" : "◉"}</span></button>
          <button class="send" type="submit" disabled={restoring || !!resumeError || busy || (!message.trim() && !file)} aria-label={tx("Send message")}><Icon name="send" size={17} /></button>
        </form>
        <label class="voice-consent"><input type="checkbox" bind:checked={voiceConsent} onchange={(event) => { if (!event.currentTarget.checked) { cancelVoice(); voiceDraft = null; } }} /> {tx("I consent to sending recordings and reply text to the selected speech provider. Q-Kuber keeps no audio.")}</label>
        {#if voiceDraft || pendingVoice}
          <section class="voice-review" aria-label={tx("Review voice transcript")}>
            {#if voiceDraft}
              <label for="voice-transcript">Review transcript · {voiceDraft.transcript.language} · {voiceDraft.transcript.inputProvider}</label>
              <p>{voiceDraft.transcript.confidence === undefined ? "Transcription confidence unavailable" : `Confidence ${Math.round(voiceDraft.transcript.confidence * 100)}%`}</p>
              <textarea id="voice-transcript" rows="3" bind:value={voiceDraft.text} disabled={!!pendingVoice}></textarea>
              <p>{tx("Check names, amounts, dates and accounts. Confirmed text is saved in Orchestrator.")}</p>
            {/if}
            <button type="button" class="suggestion" onclick={submitVoice} disabled={voiceBusy || (!pendingVoice && (!voiceDraft?.text.trim() || voiceDraft.text.trim().length > 2000))}>{pendingVoice && !voiceBusy ? "Retry same request" : "Submit reviewed text"}</button>
            <button type="button" class="suggestion" disabled={voiceBusy} onclick={() => { voiceDraft = null; pendingVoice = null; voiceNotice = ""; }}>{tx("Discard draft")}</button>
          </section>
        {/if}
        {#if voiceBusy}<button type="button" class="suggestion" onclick={cancelVoice}>{tx("Stop waiting")}</button>{/if}
        {#if voiceNotice}<p class="voice-notice" role="status">{voiceNotice}</p>{/if}
        <div class="composer-footer"><label>{tx("Voice language")} <select bind:value={voiceLanguage} disabled={voiceBusy || voiceRecording} aria-label={tx("Voice language")}><option value="en-US">English</option><option value="hi-IN">हिन्दी</option><option value="ta-IN">தமிழ்</option><option value="te-IN">తెలుగు</option><option value="kn-IN">ಕನ್ನಡ</option><option value="ml-IN">മലയാളം</option><option value="mr-IN">मराठी</option><option value="bn-IN">বাংলা</option><option value="gu-IN">ગુજરાતી</option></select></label><span>{tx("Enter to send · Shift + Enter for a new line · / commands")}</span><span>{tx("Verify important figures against source reports.")}</span></div>
      </div>
    </section>
  </div>
</main>

<style>
  .voice-review { display: grid; gap: 6px; margin: 8px 0; }
  .voice-review textarea { width: 100%; }
  .voice-review .suggestion { justify-self: start; }
  audio { display: block; margin-top: 6px; max-width: 100%; }
  :global(body:has(.agent-window)) { background:radial-gradient(ellipse at 70% -25%,rgb(var(--brass-rgb) / .11),transparent 46%),var(--ink-0); }
  .agent-window { --glass:rgb(18 23 37 / .62); height:100dvh; min-height:540px; display:flex; flex-direction:column; overflow:hidden; color:var(--text); }
  .agent-top { z-index:2; height:68px; flex:none; display:grid; grid-template-columns:minmax(0,1fr) minmax(0,1fr) minmax(0,1fr); align-items:center; padding:0 24px; border-bottom:1px solid rgb(255 255 255 / .09); background:var(--ink-1); backdrop-filter:blur(24px) saturate(145%); -webkit-backdrop-filter:blur(24px) saturate(145%); }
  .brand { display:inline-flex; align-items:center; gap:10px; width:max-content; font:24px var(--serif); }
  .top-title { display:grid; justify-items:center; gap:3px; }.eyebrow { font:600 10px var(--sans); letter-spacing:.15em; color:var(--brass-2); }.connection { display:flex; align-items:center; gap:6px; color:var(--text-3); font-size:11px; }.connection i,.note-dot { width:6px; height:6px; display:inline-block; border-radius:50%; background:var(--sage); box-shadow:0 0 9px rgb(var(--sage-rgb) / .65); }
  .top-actions { display:flex; gap:10px; justify-content:flex-end; align-items:center; }.top-actions select { width:auto; min-height:34px; padding:6px 32px 6px 12px; border-radius:999px; font-size:12px; background-color:rgb(255 255 255 / .045); }.window-action { width:34px;height:34px;display:grid;place-items:center;border:1px solid transparent;border-radius:50%;background:transparent;color:var(--text-2);cursor:pointer; }.window-action:hover { border-color:var(--line);background:var(--ink-3);color:var(--text); }
  .provider-route{position:relative}.provider-route summary{list-style:none;cursor:pointer;padding:8px 11px;border:1px solid var(--line);border-radius:999px;background:rgb(255 255 255 / .035);color:var(--text-2);font-size:10px;white-space:nowrap}.provider-route summary::-webkit-details-marker{display:none}.provider-route[open] summary{border-color:rgb(var(--brass-rgb) / .4);color:var(--brass-2)}.provider-route>div{position:absolute;z-index:5;right:0;top:42px;width:250px;padding:13px;border:1px solid var(--line-strong);border-radius:14px;background:rgb(15 20 32 / .96);box-shadow:0 18px 44px rgb(0 0 0 / .32);backdrop-filter:blur(22px);font-size:11px;line-height:1.55}.provider-route strong{color:var(--text)}.provider-route p{margin:5px 0 0;color:var(--text-3)}
  .workspace { display:grid; grid-template-columns:276px minmax(0,1fr); flex:1; min-height:0; }.context-rail { position:relative; display:flex; flex-direction:column; gap:12px; padding:25px 16px 20px; border-right:1px solid rgb(255 255 255 / .08); background:linear-gradient(180deg,rgb(255 255 255 / .025),transparent 60%); }.rail-label { margin:0 8px; color:var(--text-3);font:600 10px var(--sans);letter-spacing:.14em; }.book-card,.task-item { display:flex;gap:11px;align-items:center;padding:11px 10px;border:1px solid rgb(255 255 255 / .08);border-radius:13px;background:rgb(255 255 255 / .035); }.book-icon,.assistant-avatar { display:grid;place-items:center;flex:none;width:34px;height:34px;border-radius:11px;border:1px solid rgb(var(--brass-rgb) / .24);color:var(--brass-2);background:rgb(var(--brass-rgb) / .09); }.book-card strong,.task-item strong { display:block;font-size:12px;font-weight:600; }.book-card small,.task-item small { display:block;margin-top:2px;color:var(--text-3);font-size:10.5px; }.task-label { margin-top:26px; }.task-item { align-items:flex-start; }.task-item.active { border-color:rgb(var(--brass-rgb) / .32);background:rgb(var(--brass-rgb) / .07); }.task-spinner { width:16px;height:16px;flex:none;margin:2px 3px 0 1px;border-radius:50%;border:2px solid rgb(var(--brass-rgb) / .25);border-top-color:var(--brass);animation:spin .9s linear infinite; }.task-check { flex:none;display:grid;place-items:center;width:20px;height:20px;border-radius:50%;color:var(--sage);background:var(--sage-wash);font-size:12px; }.quiet-empty { padding:8px 10px;color:var(--text-3);font-size:11px;line-height:1.6; }.provider-note { display:flex;gap:8px;align-items:flex-start;margin-top:8px;padding:10px;border-radius:11px;background:var(--clay-wash);color:var(--clay);font-size:10.5px;line-height:1.5; }.provider-note .note-dot { flex:none;margin-top:5px;background:var(--clay); }.approval-note { display:flex;gap:8px;align-items:flex-start;margin-top:auto;padding:12px;border:1px solid rgb(var(--sage-rgb) / .14);border-radius:12px;color:var(--text-3);font-size:10.5px;line-height:1.55; }.approval-note :global(svg) { flex:none;color:var(--sage); }.rail-home { padding:8px 9px;color:var(--text-3);font-size:11px; }.rail-home:hover { color:var(--text); }
  .rail-head{display:flex;align-items:center;justify-content:space-between;gap:4px}.new-chat{display:flex;align-items:center;gap:5px;padding:5px 7px;border:1px solid var(--line);border-radius:8px;background:rgb(255 255 255 / .035);color:var(--text-2);font:11px var(--sans);cursor:pointer}.new-chat:hover{border-color:var(--brass);color:var(--text)}.session-pill{margin-left:4px;font:8px var(--sans);letter-spacing:.04em;color:var(--brass-2)}.history-search{display:flex;align-items:center;gap:7px;margin:0 3px;padding:0 8px;border:1px solid var(--line);border-radius:9px;color:var(--text-3)}.history-search input{min-width:0;min-height:31px;padding:4px 0;border:0;background:transparent;box-shadow:none;font-size:10px}.history-search input:focus{box-shadow:none}.history-list{display:grid;gap:2px;max-height:165px;overflow:auto}.history-entry{display:flex;align-items:center;gap:8px;padding:7px 8px;border:0;border-radius:8px;background:transparent;color:var(--text-2);text-align:left;font:10px/1.35 var(--sans);cursor:pointer}.history-entry:hover{background:var(--line-soft);color:var(--text)}.history-entry span:last-child{overflow:hidden;display:-webkit-box;line-clamp:2;-webkit-line-clamp:2;-webkit-box-orient:vertical}.history-dot{width:5px;height:5px;flex:none;border-radius:50%;background:var(--text-3)}.context-button,.capability-button{display:flex;justify-content:space-between;gap:5px;width:100%;padding:8px 9px;border:1px solid var(--line);border-radius:9px;background:rgb(255 255 255 / .025);color:var(--text-2);font:10px var(--sans);cursor:pointer}.context-button:hover,.capability-button:hover{border-color:var(--line-strong);color:var(--text)}.context-count,.cap-count{color:var(--text-3);font-size:9px}.context-detail,.capability-detail{padding:8px 9px;color:var(--text-3);font-size:10px;line-height:1.5}.capability-detail p{margin:0 0 6px}.capability-detail a{color:var(--brass-2)}
  .message-feedback{display:flex;align-items:center;gap:7px;margin-top:13px;color:var(--text-3);font-size:10px}.message-feedback button{padding:4px 7px;border:1px solid var(--line);border-radius:7px;background:transparent;color:var(--text-3);font:9px var(--sans)}.message-feedback button:disabled{opacity:.55;cursor:not-allowed}
  .pending-review{width:min(850px,100%);max-height:240px;flex:none;overflow:auto;margin:14px auto 0;padding:0 clamp(18px,5vw,66px)}.pending-review .review-heading{margin:0 0 9px}.pending-count{display:inline-grid;place-items:center;min-width:19px;height:19px;padding:0 5px;border-radius:999px;background:var(--brass-wash);color:var(--brass-2);font-size:10px}.pending-cards{display:grid;gap:8px}
  .command-menu{position:absolute;z-index:4;left:clamp(18px,5vw,66px);right:clamp(18px,5vw,66px);bottom:calc(100% - 2px);display:grid;padding:6px;border:1px solid var(--line-strong);border-radius:14px;background:var(--ink-2);box-shadow:0 18px 44px rgb(0 0 0 / .34);backdrop-filter:blur(20px)}.command-menu button{display:flex;align-items:center;gap:12px;padding:10px;border:0;border-radius:8px;background:transparent;color:var(--text-2);text-align:left;font:11px var(--sans);cursor:pointer}.command-menu button:hover{background:var(--line-soft);color:var(--text)}.command-menu code{min-width:72px;color:var(--brass-2)}.command-menu span{flex:1}.command-menu kbd{color:var(--text-3)}.composer-tool{display:grid;place-items:center;width:34px;height:36px;flex:none;border:1px solid transparent;border-radius:10px;background:transparent;color:var(--text-3);font:16px var(--sans);cursor:pointer}.composer-tool:hover{border-color:var(--line);background:var(--line-soft);color:var(--text)}.composer-tool.recording{border-color:rgb(224 92 76 / .6);background:rgb(224 92 76 / .12);color:#f18676}.composer-tool:disabled{opacity:.5;cursor:not-allowed}.mic-mark{font-size:14px}.voice-notice{margin:8px 4px 0;padding:8px 10px;border:1px solid var(--line);border-radius:9px;color:var(--text-3);font-size:10px;line-height:1.5}.message-feedback{display:flex;align-items:center;gap:7px;margin-top:13px;color:var(--text-3);font-size:10px}.message-feedback button{padding:4px 7px;border:1px solid var(--line);border-radius:7px;background:transparent;color:var(--text-3);font:9px var(--sans)}.message-feedback button:disabled{opacity:.55;cursor:not-allowed}
  .conversation { position:relative;display:flex;flex-direction:column;min-width:0;min-height:0;background:radial-gradient(ellipse at 50% 8%,rgb(255 255 255 / .025),transparent 55%); }.messages { width:min(850px,100%);flex:1;min-height:0;overflow:auto;margin:0 auto;padding:30px clamp(18px,5vw,66px) 28px;scrollbar-width:thin;scrollbar-color:rgb(255 255 255 / .16) transparent; }.welcome { min-height:100%;display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center;padding:12px 0 34px; }.welcome h1 { margin:13px 0 10px;font-size:clamp(30px,4vw,43px);line-height:1.08; }.welcome-copy { max-width:520px;margin:0;color:var(--text-2);font:16px/1.65 var(--serif); }.orb-wrap { position:relative;width:112px;height:112px;display:grid;place-items:center;margin-bottom:14px; }.orb { width:64px;height:64px;display:flex;gap:4px;align-items:center;justify-content:center;border:1px solid rgb(var(--brass-rgb) / .48);border-radius:50%;background:radial-gradient(circle at 32% 28%,#fff3d9 0%,#f0a93b 18%,#a36a19 48%,#151b28 75%);box-shadow:0 0 28px rgb(var(--brass-rgb) / .32),inset 0 0 16px rgb(255 255 255 / .24);animation:orb-float 3.2s ease-in-out infinite; }.orb span { width:3px;height:9px;border-radius:3px;background:#fff4dc;opacity:.88;animation:wave 1.2s ease-in-out infinite; }.orb span:nth-child(2){animation-delay:.15s}.orb span:nth-child(3){animation-delay:.3s}.orbit { position:absolute;inset:4px;border:1px solid rgb(var(--brass-rgb) / .17);border-radius:50%;transform:rotate(-26deg) scaleY(.38); }.orbit-two { transform:rotate(58deg) scaleY(.39);border-color:rgb(255 255 255 / .08); }.idea-list { width:min(540px,100%);display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:9px;margin-top:28px; }.idea { min-height:68px;display:flex;justify-content:space-between;align-items:flex-start;gap:8px;padding:12px;border:1px solid rgb(255 255 255 / .09);border-radius:13px;background:rgb(255 255 255 / .035);color:var(--text-2);text-align:left;font:12px/1.45 var(--sans);cursor:pointer;transition:.2s ease; }.idea:hover { transform:translateY(-2px);border-color:rgb(var(--brass-rgb) / .42);background:rgb(var(--brass-rgb) / .065);color:var(--text); }.idea span:last-child { color:var(--brass); }
  .message-feedback{display:flex;align-items:center;gap:7px;margin-top:13px;color:var(--text-3);font-size:10px}.message-feedback button{padding:4px 7px;border:1px solid var(--line);border-radius:7px;background:transparent;color:var(--text-3);font:9px var(--sans)}.message-feedback button:disabled{opacity:.55;cursor:not-allowed}
  .turn { display:grid;gap:24px;margin:10px 0 32px; }.user-message,.assistant-message { display:flex;gap:12px;align-items:flex-start; }.avatar { flex:none;display:grid;place-items:center;width:30px;height:30px;border-radius:50%;background:rgb(255 255 255 / .1);color:var(--text);font-size:12px; }.user-message p { margin:4px 0 0;color:var(--text);font-size:14px;white-space:pre-wrap; }.assistant-avatar { width:31px;height:31px;border-radius:50%; }.answer-body { flex:1;min-width:0; }.answer { margin:3px 0 0;color:var(--text);font:17px/1.68 var(--serif); }.answer.error { color:var(--clay); }.meta-line { margin:9px 0 0;color:var(--text-3);font-size:10.5px; }.rating { display:flex;flex-wrap:wrap;gap:8px;align-items:flex-start;margin-top:10px; }.rating form { margin:0; }.rate { padding:4px 10px;border:1px solid var(--line);border-radius:999px;background:transparent;color:var(--text-3);font:11px var(--sans);cursor:pointer;list-style:none; }.rate:hover { color:var(--text);border-color:var(--brass); }.rating summary::-webkit-details-marker { display:none; }.correct { display:flex;gap:6px;margin-top:6px; }.correct textarea { min-width:240px;padding:6px 8px;border:1px solid var(--line);border-radius:var(--r-sm);background:transparent;color:var(--text);font:12px var(--sans); }.suggestions { display:flex;flex-wrap:wrap;gap:7px;margin-top:14px; }.suggestion { padding:7px 11px;border:1px solid var(--line);border-radius:999px;background:transparent;color:var(--text-2);font:11px var(--sans);cursor:pointer; }.suggestion:hover { border-color:var(--brass);color:var(--text); }.review-heading { display:flex;align-items:center;gap:7px;margin:18px 0 9px;color:var(--brass-2);font-size:12px;font-weight:600; }.review-heading :global(svg) { color:var(--brass); }.plan-stack { display:grid;gap:10px; }.plan-stack.read-only { margin-top:16px; }.live-turn { margin:0 0 12px; }.thinking { display:flex;align-items:center;gap:5px;min-height:31px;color:var(--text-2);font-size:12px; }.thinking i { width:4px;height:4px;border-radius:50%;background:var(--brass);animation:think 1.1s ease-in-out infinite; }.thinking i:nth-child(3){animation-delay:.16s}.thinking i:nth-child(4){animation-delay:.32s}.mini-orb { width:10px;height:10px;border-radius:50%;background:var(--brass);box-shadow:0 0 13px var(--brass);animation:orb-float 1.5s ease-in-out infinite; }
  .composer-area { position:relative;width:min(850px,100%);margin:0 auto;padding:0 clamp(18px,5vw,66px) 18px; }.command-menu{position:absolute;z-index:4;left:clamp(18px,5vw,66px);right:clamp(18px,5vw,66px);bottom:calc(100% - 2px);display:grid;padding:6px;border:1px solid var(--line-strong);border-radius:14px;background:var(--ink-2);box-shadow:0 18px 44px rgb(0 0 0 / .34);backdrop-filter:blur(20px)}.command-menu button{display:flex;align-items:center;gap:12px;padding:10px;border:0;border-radius:8px;background:transparent;color:var(--text-2);text-align:left;font:11px var(--sans);cursor:pointer}.command-menu button:hover{background:var(--line-soft);color:var(--text)}.command-menu code{min-width:72px;color:var(--brass-2)}.command-menu span{flex:1}.command-menu kbd{color:var(--text-3)}.composer { display:flex;align-items:flex-end;gap:8px;padding:9px 10px 9px 12px;border:1px solid var(--line-strong);border-radius:20px;background:var(--ink-2);box-shadow:0 14px 48px rgb(var(--shadow-rgb) / .2);backdrop-filter:blur(24px) saturate(150%);-webkit-backdrop-filter:blur(24px) saturate(150%);transition:border-color .2s,box-shadow .2s; }.composer:focus-within { border-color:rgb(var(--brass-rgb) / .54);box-shadow:0 0 0 3px rgb(var(--brass-rgb) / .08),0 14px 48px rgb(0 0 0 / .2); }.composer textarea { flex:1;color:var(--text);min-height:40px;max-height:168px;resize:none;padding:9px 0;border:0;background:transparent;box-shadow:none;font:14px/1.5 var(--sans); }.composer textarea:focus { border:0;box-shadow:none; }.composer textarea::placeholder { color:var(--text-3); }.composer-tool{display:grid;place-items:center;width:34px;height:36px;flex:none;border:1px solid transparent;border-radius:10px;background:transparent;color:var(--text-3);font:16px var(--sans);cursor:pointer}.composer-tool:hover{border-color:var(--line);background:var(--line-soft);color:var(--text)}.mic-mark{font-size:14px}.send { display:grid;place-items:center;width:37px;height:37px;flex:none;border:0;border-radius:13px;background:var(--brass);color:#111;cursor:pointer;transition:.15s ease; }.send:hover:not(:disabled){transform:translateY(-1px);box-shadow:0 4px 18px rgb(var(--brass-rgb) / .28)}.send:disabled { opacity:.38;cursor:not-allowed; }.composer-footer { display:flex;justify-content:space-between;gap:12px;padding:8px 5px 0;color:var(--text-3);font-size:9.5px; }.voice-notice{margin:8px 4px 0;padding:8px 10px;border:1px solid var(--line);border-radius:9px;color:var(--text-3);font-size:10px;line-height:1.5}.sr-only { position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0; }
  @keyframes spin { to { transform:rotate(360deg); } } @keyframes orb-float { 50% { transform:translateY(-4px) scale(1.025); } } @keyframes wave { 50% { transform:scaleY(1.65);opacity:.65; } } @keyframes think { 50% { opacity:.28;transform:translateY(-2px); } }
  @media(max-width:780px){ .workspace{grid-template-columns:minmax(0,1fr)}.context-rail{display:none}.agent-top{grid-template-columns:minmax(0,1fr) minmax(0,1fr);padding:0 15px}.top-title{display:none}.idea-list{grid-template-columns:minmax(0,1fr)}.idea{min-height:48px}.messages{padding-top:16px}.composer-footer span:last-child{display:none} }
  @media(prefers-reduced-motion:reduce){.orb,.orb span,.orbit,.task-spinner,.thinking i,.mini-orb{animation:none!important}.idea,.send{transition:none!important}}
  .saved-row { display: flex; align-items: center; gap: 4px; } .saved-row .history-entry { flex: 1; min-width: 0; } .saved-row.current .history-entry { font-weight: 600; }
  .saved-meta { margin-left: auto; color: var(--text-3); font-size: 11px; white-space: nowrap; }
  .forget { border: 0; background: transparent; color: var(--text-3); cursor: pointer; padding: 2px 6px; border-radius: var(--r-sm); } .forget:hover { color: var(--clay); }
  .file-sent { display:inline-flex;gap:6px;align-items:center;color:var(--text-2);font-size:13px; }
</style>
