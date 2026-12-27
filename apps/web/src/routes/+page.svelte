<script lang="ts">
  import { useT } from "$lib/i18n";
  const tx = useT();
  import { takePendingAsk, handOff } from "$lib/ask.svelte";
  import { engineLabel } from "$lib/format";
  import { enhance } from "$app/forms";
  import { goto, beforeNavigate } from "$app/navigation";
  import { chatScope, readSession, writeSession, readThread, threadId, dockState, loadDock } from "$lib/chat-resume";
  import { page } from "$app/state";
  import { onMount, tick } from "svelte";
  import PlanCard from "$lib/components/PlanCard.svelte";
  import Answer from "$lib/components/Answer.svelte";
  import ReportViewer from "$lib/components/ReportViewer.svelte";
  import { downloadPdf } from "$lib/pdf-download";
  import type { ReportTable } from "$lib/report";
  import { downloadWorkbook } from "$lib/xlsx-download";
  import Icon from "$lib/components/Icon.svelte";
  import AgentPlanView from "$lib/components/AgentPlanView.svelte";
  import AgentQuestionForm from "$lib/components/AgentQuestionForm.svelte";
  import TaskPanel from "$lib/components/TaskPanel.svelte";
  import SideChat from "$lib/components/SideChat.svelte";
  import AttachControl from "$lib/components/AttachControl.svelte";
  import { uploadAttachment, withAttachmentContext, type AttachmentResult } from "$lib/attach";
  import type { Plan, AgentPlan, CopilotReply, OrchestratorTask } from "$lib/server/api";

  let { data } = $props();

  /**
   * AGT-36: the Canvas is one conversation. Q-Kuber answers each message here, streaming what it is doing. When a job is
   * longer than a chat answer allows, Q-Kuber asks whether to run it in the background. Background work runs as threads of
   * this chat, several at once: the Threads panel beside the conversation lists them by state with a live line each, and
   * any thread opens there to follow and steer it. Reports and charts open in the same panel. Nothing leaves the window.
   */
  interface Step { text: string; ok?: boolean }
  interface Exchange {
    id: number; asked: string; reply: string; cards: Plan[]; suggestions?: string[]; error?: boolean; answeredFrom?: string[]; engine?: string;
    streaming?: boolean; activity?: string; steps: Step[]; plan?: AgentPlan | null; taskId?: string; queuedWhy?: string;
    offer?: { message: string; text: string } | null;
    configurations?: { title: string; hash: string; body: Record<string, unknown> }[]; accountingContext?: { from: string; to: string; postingDate: string };
    file?: string; attachment?: AttachmentResult;
  }
  type Panel = { kind: "threads" } | { kind: "chat"; id: string } | { kind: "task"; taskId: string; why?: string } | { kind: "report"; card: Plan } | { kind: "approvals" } | null;

  let thread = $state<Exchange[]>([]);
  let tasks = $state<Record<string, OrchestratorTask>>({});
  /** The person's threads in this book, newest first (top-level tasks only; subtasks show inside their parent). */
  let board = $state<OrchestratorTask[]>([]);
  let panel = $state<Panel>(null);
  /** Side chats: conversations of their own, open beside the main chat. Each stays mounted, so it keeps answering while
   *  another is shown (laksh, 17 Nov 2026: several chats at once, like the Claude app's threads). */
  interface Side { id: string; saved: boolean; title: string; busy: boolean; last: string; collapsed?: boolean; restoreTop?: number }
  let sides = $state<Side[]>([]);
  let earlier = $state<{ id: string; title: string; updatedAt: string }[]>([]);
  const activeCount = $derived(sides.filter((c) => c.busy).length + board.filter((t) => ACTIVE.includes(t.status) && t.status !== "waiting").length);
  /** Side chats stack one below another in the panel (newest at the bottom); opening one scrolls to it and focuses it. */
  async function focusSide(id: string) {
    sides = sides.map((c) => (c.id === id ? { ...c, collapsed: false } : c));
    panel = { kind: "chat", id };
    await tick();
    const el = document.getElementById(`side-card-${id}`);
    el?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    el?.querySelector("textarea")?.focus();
  }
  function newSide() { const c: Side = { id: crypto.randomUUID(), saved: false, title: "New side chat", busy: false, last: "" }; sides = [...sides, c]; void focusSide(c.id); }
  function openSide(id: string, title: string) {
    if (!sides.some((c) => c.id === id)) sides = [...sides, { id, saved: true, title, busy: false, last: "" }];
    void focusSide(id);
  }
  function closeSide(id: string) { sides = sides.filter((c) => c.id !== id); if (panel?.kind === "chat" && panel.id === id) panel = sides.length ? { kind: "chat", id: sides.at(-1)!.id } : { kind: "threads" }; }
  function sideState(u: { id: string; title: string; busy: boolean; last: string }) { sides = sides.map((c) => (c.id === u.id ? { ...c, ...u, saved:c.saved || u.busy || !!u.last } : c)); }
  let earlierFailed = $state(false);
  async function loadEarlier() {
    earlierFailed = false;
    try {
      const r = await fetch("/threads", {cache:"no-store",signal:restoreController.signal});
      if (!r.ok) throw Error("History unavailable");
      const rows = await r.json();
      if (scope === chatScope(page.data.session)) earlier = rows;
    } catch { if (!restoreController.signal.aborted) earlierFailed = true; }
  }
  function showThreads() { panel = panel?.kind === "threads" ? null : { kind: "threads" }; if (panel) void loadEarlier(); }
  let project = $state(""), requestId = $state(""), conversationId = $state("");
  let text = $state(""), inflight = $state(0), mode = $state("auto"), now = $state(Date.now());
  let file = $state<File | null>(null), instrument = $state("BANK"), attachProblem = $state("");
  // Attaching uses the capture permission (as /scan and /import do); unknown permissions leave it to the core to refuse.
  const canAttach = $derived(!data.shell?.permissions || data.shell.permissions.includes("capture"));
  let input: HTMLTextAreaElement, form: HTMLFormElement, scroller: HTMLElement;
  // Phones get a shorter prompt so the whole hint shows in one line of the composer.
  let narrow = $state(false);
  // Inside the Q-Kuber iOS app the chat has a mic: it opens the app's voice conversation (no separate Voice tab).
  type VoiceBridge = { webkit?: { messageHandlers?: { kuberVoice?: { postMessage: (m: unknown) => void } } } };
  let nativeVoice = $state(false);
  const openVoice = () => (window as unknown as VoiceBridge).webkit?.messageHandlers?.kuberVoice?.postMessage({ open: true });
  onMount(() => { nativeVoice = !!(window as unknown as VoiceBridge).webkit?.messageHandlers?.kuberVoice; });
  onMount(() => {
    const q = matchMedia("(max-width: 520px)");
    const set = () => (narrow = q.matches);
    set(); q.addEventListener("change", set);
    return () => q.removeEventListener("change", set);
  });
  let seq = 0;

  const hour = new Date().getHours();
  const greeting = hour < 12 ? "Good morning" : hour < 17 ? "Good afternoon" : "Good evening";
  const first = $derived(data.session?.name?.split(" ")[0] ?? "");
  const inThread = $derived(new Set(thread.flatMap((x) => x.cards.map((c) => c.planId))));
  const waiting = $derived((data.pending ?? []).filter((p) => !inThread.has(p.planId)));
  const ACTIVE = ["queued", "running", "waiting", "not_started"];
  const activeTasks = $derived(board.filter((t) => ACTIVE.includes(t.status)));
  const NEEDS_YOU = ["waiting", "blocked", "failed"], DONE = ["completed", "cancelled"];
  const groups = $derived([
    { title: "Waiting on you", items: board.filter((t) => NEEDS_YOU.includes(t.status)) },
    { title: "Working", items: board.filter((t) => ACTIVE.includes(t.status) && t.status !== "waiting") },
    { title: "Done", items: board.filter((t) => DONE.includes(t.status)).slice(0, 8) },
  ].filter((g) => g.items.length));
  const needsYou = $derived(board.filter((t) => NEEDS_YOU.includes(t.status)).length);
  const firstLine = (t: string) => (t.split("\n").find((l) => l.trim()) ?? "").trim();
  const line = (t: OrchestratorTask) => t.status === "running" ? t.progress?.current ?? "Starting" : t.status === "waiting" ? t.question?.question ?? "Waiting for your answer"
    : t.status === "queued" ? "Queued · starts when a worker is free" : t.result ? firstLine(t.result.reply) : t.progress?.outcome ?? STATUS[t.status] ?? t.status;
  const GROUPS: { title: string; items: string[] }[] = [
    { title: "Ask", items: ["Sales this month", "Expenses by category", "P&L with YoY for the last 5 years"] },
    { title: "Check", items: ["What needs my attention?", "Cash and runway", "Are the books in order?"] },
  ];
  const STATUS: Record<string, string> = { not_started: "Yet to begin", queued: "Queued", running: "Working", waiting: "Needs your answer", blocked: "Needs attention", completed: "Done", failed: "Failed", cancelled: "Cancelled" };
  const toolLabel = (t: string) => t.replace(/^kuber_/, "").replace(/^ext_/, "external ").replace(/_/g, " ");
  const isReport = (c: Plan) => c.kind === "read";
  let charting = $state<{ title: string; tables: ReportTable[] } | null>(null);
  const wide = () => typeof window !== "undefined" && window.matchMedia("(min-width: 961px)").matches;

  let sidePanel: HTMLElement;
  let restoreProblem = $state(false), restoring = $state(false);
  let scope = $state("");
  let dockKey = "", restoreCount = 0, dockTop = 0;
  const restoreController = new AbortController();
  function saveDock() {
    if (!dockKey || !conversationId || scope !== chatScope(page.data.session)) return;
    const open = panel?.kind === "chat" ? panel.id : panel?.kind === "threads" ? "threads" : null;
    const positions = sides.map(c => {
      const list = document.getElementById("side-card-" + c.id)?.querySelector(".turns");
      return { id:c.id, collapsed:c.collapsed, saved:c.saved, top:list?.scrollTop ?? c.restoreTop };
    });
    writeSession(dockKey, JSON.stringify(dockState({main:conversationId, y:window.scrollY, open,
      top:sidePanel?.scrollTop, sides:positions},conversationId)));
  }
  beforeNavigate(saveDock);
  // The shell can switch books without unmounting the canvas.
  $effect(() => {
    if (scope && scope !== chatScope(page.data.session)) {
      restoreController.abort();
      thread = []; sides = []; panel = null; earlier = []; text = ""; file = null;
      window.location.reload();
    }
  });
  function sideReady() {
    if (restoreCount > 0 && --restoreCount === 0 && sidePanel) sidePanel.scrollTop = dockTop;
  }
  async function restoreMain(y:number) {
    const id = conversationId;
    restoring = true;
    restoreProblem = false;
    try {
      const saved = await readThread(id, page.data.session?.book ?? "", restoreController.signal);
      if (restoreController.signal.aborted || id !== conversationId || scope !== chatScope(page.data.session)) return;
      if (!saved) {
        // An empty conversation has no server row yet. Never reuse a deleted ID.
        conversationId = crypto.randomUUID();
        writeSession("kuber-conversation:"+scope,conversationId);
        return;
      }
      const rows = saved.map(t => ({ id:++seq, asked:t.question, reply:t.reply, cards:[], steps:[],
        taskId:t.refs?.task, error:t.refs?.outcome==="error" }));
      if (!thread.length) {
        thread = rows;
        await tick();
        if (!restoreController.signal.aborted && !page.url.hash && !page.url.searchParams.has("ask"))
          window.scrollTo({top:y,behavior:"instant"});
      }
    } catch { if (!restoreController.signal.aborted) restoreProblem = true; }
    finally { restoring = false; }
  }
  onMount(() => {
    scope = chatScope(page.data.session);
    const key = "kuber-project:" + scope;
    project = readSession(key) ?? "chat-" + crypto.randomUUID();
    writeSession(key, project);
    requestId = crypto.randomUUID();
    const ckey = "kuber-conversation:" + scope;
    // For an existing tab, migrate the old unscoped pointer only through the
    // principal- and book-checked server endpoint. Never load legacy guest history automatically.
    const existing = readSession(ckey) ?? (page.data.guest ? null :
      readSession("kuber-conversation:" + page.data.session?.tenant + ":" + page.data.session?.book));
    conversationId = threadId(existing) ? existing : crypto.randomUUID();
    writeSession(ckey, conversationId);
    dockKey = "kuber-dock:" + scope;
    const dock = loadDock(dockKey,conversationId);
    dockTop = dock.top;
    restoreCount = dock.sides.length;
    sides = dock.sides.map(c=>({...c,restoreTop:c.top,title:"New side chat",busy:false,last:""}));
    if (dock.open === "threads") { panel={kind:"threads"}; void loadEarlier(); }
    else if (dock.open) panel={kind:"chat",id:dock.open};
    if (threadId(existing)) void restoreMain(dock.y);
    window.addEventListener("pagehide",saveDock);
    let polling = false, last = 0;
    void refreshTasks().catch(() => undefined);
    const timer = setInterval(async () => {
      now = Date.now();
      const watching = activeTasks.length > 0 || panel?.kind === "task" || panel?.kind === "threads";
      if (polling || document.hidden || now - last < (watching ? 2000 : 15000)) return;
      polling = true; last = now;
      try { await refreshTasks(); } catch { /* retry on the next tick */ } finally { polling = false; }
    }, 1000);
    return () => { clearInterval(timer); restoreController.abort(); window.removeEventListener("pagehide",saveDock); };
  });

  async function refreshTasks() {
    const response = await fetch("/orchestrator/status");
    if (!response.ok) return;
    const all = ((await response.json()) as { tasks: OrchestratorTask[] }).tasks;
    tasks = Object.fromEntries(all.map((t) => [t.id, t]));
    board = all.filter((t) => !t.parentId).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  $effect(() => {
    if (restoring || restoreProblem || !conversationId || !page.url.searchParams.has("ask")) return;
    input?.focus();
    // A question typed in the command palette (lib/ask.svelte.ts): submit it once, as if typed here.
    const handed = takePendingAsk();
    if (handed) ask(handed);
  });

  async function ask(t: string) { text = t; await tick(); form.requestSubmit(); }
  /** The person accepted Q-Kuber's offer to run a long job in the background. */
  async function runInBackground(x: Exchange) { const t = x.offer?.text; x.offer = null; if (t) await ask(t); }
  function onKey(e: KeyboardEvent) { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); if (text.trim() || file) form.requestSubmit(); } }
  function grow() { if (!input) return; input.style.height = "auto"; input.style.height = Math.min(input.scrollHeight, 180) + "px"; }
  async function toBottom() { await tick(); scroller?.scrollIntoView({ block: "end", behavior: "smooth" }); }

  /** Live progress line from the agent loop. */
  function progress(x: Exchange, ev: { kind: string; text?: string; tool?: string; status?: string; detail?: string; plan?: AgentPlan }) {
    if (ev.kind === "phase" && ev.text) x.activity = ev.text;
    else if (ev.kind === "tool" && ev.tool) {
      const label = toolLabel(ev.tool);
      if (ev.status === "started") x.activity = `Using ${label}${ev.detail ? ` · ${ev.detail}` : ""}`;
      else x.steps = [...x.steps, { text: `${label}${ev.detail ? ` · ${ev.detail}` : ""}`, ok: ev.status === "ok" }].slice(-12);
    } else if (ev.kind === "plan_update" && ev.plan) x.plan = ev.plan;
  }

  async function settle(x: Exchange, status: number, a: CopilotReply) {
    x.streaming = false; x.activity = "";
    x.reply = a.reply; x.cards = a.cards ?? []; x.suggestions = a.suggestions; x.configurations = a.configurations;
    x.answeredFrom = a.answeredFrom; x.engine = a.engine; x.accountingContext = a.accountingContext; x.plan = a.plan ?? x.plan;
    x.error = a.outcome === "error"; x.offer = a.offer ?? null;
    const up = (a as { upgrade?: { subscribe: string } }).upgrade; if (up) setTimeout(() => void goto(up.subscribe), 1500);   // Premium work from a free workspace: the subscription page
    // "Export to Excel / as PDF / show a chart": the same report cards, saved or drawn by the one viewer; nothing is built per request.
    if (a.output && !x.error) {
      const reports = x.cards.filter((c) => c.kind === "read" && c.sections?.some((t) => t.rows.length));
      const name = reports.length === 1 ? reports[0]!.title : "Q-Kuber reports";
      const tables = reports.flatMap((c) => c.sections!.map((t) => reports.length === 1 ? t : { ...t, title: `${c.title} ${t.title}` }));
      if (!tables.length) { /* no card: a table in the answer itself opens from under it */ }
      else if (a.output.format === "xlsx") downloadWorkbook(name, tables);
      else if (a.output.format === "pdf") downloadPdf(name, tables);
      else charting = { title: name, tables };
    }
    if (a.task) {
      x.taskId = a.task.id; x.queuedWhy = a.queued?.message;
      const t = a.task as unknown as OrchestratorTask;
      tasks = { ...tasks, [t.id]: t }; if (!board.some((b) => b.id === t.id)) board = [t, ...board];
      if (wide()) panel = { kind: "task", taskId: a.task.id, why: a.queued?.message };
    } else {
      // On a phone the panel covers the chat, so it opens only when the person taps the row.
      const report = [...x.cards].reverse().find(isReport);
      if (report && wide()) panel = { kind: "report", card: report };
    }
    if (status < 300 || status === 202) requestId = crypto.randomUUID();
    if (a.accountingContextChanged && a.accountingContext) {
      const next = new URL(page.url); next.searchParams.set("preset", "custom");
      for (const k of ["from", "to", "postingDate"] as const) next.searchParams.set(k, a.accountingContext[k]);
      await goto(next, { invalidateAll: true, replaceState: true, keepFocus: true, noScroll: true });
    }
  }

  /** Send one message and read the streamed answer (NDJSON: route, progress…, answer | error). */
  async function send(e: SubmitEvent) {
    e.preventDefault();
    if (restoring || restoreProblem || !conversationId || scope !== chatScope(page.data.session)) return;
    const asked = text.trim(), attached = file;
    if (!asked && !attached) return;
    const history = thread.filter((x) => !x.streaming && !x.error).slice(-8).flatMap((x) => [{ role: "user", text: x.asked }, { role: "assistant", text: x.reply }]);
    thread = [...thread, { id: ++seq, asked, file: attached?.name, reply: "", cards: [], steps: [], streaming: true, activity: attached ? `Reading ${attached.name}` : "Reading your question" }];
    const x = thread[thread.length - 1]!;
    // The chat stays usable: another message can be sent while this one is answered (the server admits or queues it).
    inflight++; text = ""; file = null; attachProblem = ""; grow(); void toBottom();
    try {
      let question = asked;
      if (attached) {
        // The file goes to its parser first; the agent then hears what was attached, never the raw bytes.
        x.attachment = await uploadAttachment(attached, instrument);
        if (!asked) { x.streaming = false; x.activity = ""; x.reply = x.attachment.summary; return; }
        question = withAttachmentContext(asked, x.attachment);
        x.activity = "Reading your question";
      }
      const res = await fetch("/ask", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: question, mode, requestId, project, conversationId, history }) });
      if (!res.ok || !res.body) { const j = await res.json().catch(() => null); throw new Error(j?.message ?? "Q-Kuber could not answer."); }
      const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
      let buffer = "", answered = false;
      for (;;) {
        const { value, done } = await reader.read();
        if (value) buffer += value;
        let nl: number;
        while ((nl = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, nl).trim(); buffer = buffer.slice(nl + 1);
          if (!line) continue;
          const msg = JSON.parse(line);
          if (msg.type === "progress") progress(x, msg.event);
          else if (msg.type === "answer") { answered = true; await settle(x, msg.status, msg.answer); }
          else if (msg.type === "error") throw new Error(msg.message ?? "Q-Kuber could not answer.");
        }
        if (done) break;
      }
      if (!answered) throw new Error("The answer was cut off. Ask again.");
    } catch (err) {
      x.streaming = false; x.activity = ""; x.error = true; x.reply = err instanceof Error ? err.message : "Q-Kuber could not answer.";
    } finally { inflight--; void toBottom(); }
  }

  /** Expand: move this conversation, and any unsent text, into the larger agent window. */
  async function expand() {
    handOff({ scope, project, conversationId, draft: text, mode, turns: thread.filter((x) => !x.streaming).map((x) => ({ taskId: x.taskId, taskStatus: x.taskId ? tasks[x.taskId]?.status : undefined, question: x.asked, reply: x.reply, cards: x.cards, suggestions: x.suggestions,
      engine: x.engine, source: x.answeredFrom, period: x.accountingContext, error: x.error })) });
    const popup = window.open("/agent?popup=1", "kuber-agent", "popup,width=1180,height=860,resizable=yes,scrollbars=yes");
    if (popup) { text = ""; grow(); }
    else await goto("/agent");   // popups blocked: same tab, client-side so the handoff survives
  }
  const panelTask = $derived(panel?.kind === "task" ? tasks[panel.taskId] : undefined);
</script>

<svelte:head><title>{tx("Q-Kuber")}</title></svelte:head>

<div class="canvas" class:with-panel={panel !== null}>
  <div class="chat">
    <div class="chat-bar">
      <button type="button" class="threads-toggle" class:on={panel?.kind === "threads" || panel?.kind === "task" || panel?.kind === "chat"} onclick={showThreads}>
        <Icon name="list" size={14} /> {tx("Threads")}
        <!-- laksh (17 Nov 2026): the number of threads working right now (side chats answering + background work); none, no badge. -->
        {#if activeCount}<span class="active-badge" data-active={activeCount} aria-label={`${activeCount} active thread${activeCount === 1 ? "" : "s"}`}><span class="pulse" aria-hidden="true"></span>{activeCount} active</span>{/if}
        {#if needsYou}<span class="count attention">{needsYou} need{needsYou === 1 ? "s" : ""} you</span>{/if}
      </button>
      <button type="button" class="threads-toggle new-side" onclick={newSide}><span aria-hidden="true">+</span> New side chat</button>
    </div>
    {#if restoring}
      <p role="status">{tx("Opening the thread…")}</p>
    {:else if restoreProblem}
      <p role="alert">Could not restore this conversation. <button type="button" onclick={() => restoreMain(0)}>Retry</button></p>
    {:else if !thread.length}
      <header class="hero">
        <h1>{greeting}, {first}.</h1>
        <p class="lede">{data.position?.summary ?? "Ask Q-Kuber anything about your books, or tell it what to do. Every change is shown to you before it is posted."}</p>
        {#if data.finishSetup}<a class="briefing-link panel" href="/setup"><span><strong>{tx("Add your opening balances")}</strong><br />{tx("Nothing is posted yet. Add your bank, cash and loan balances to finish setting up.")}</span><span aria-hidden="true">→</span></a>{/if}
        <a class="briefing-link panel" href="/cfo"><span><strong>{tx("Your CFO briefing")}</strong><br />Cash, accountable exceptions, downside scenarios and the board story.</span><span aria-hidden="true">→</span></a>
      </header>
      <div class="chips" aria-label={tx("Suggestions")}>
        {#each GROUPS as g}
          <span class="grp faint">{g.title}</span>
          {#each g.items as s}<button type="button" class="chip" onclick={() => ask(s)} >{s}</button>{/each}
        {/each}
        <a class="chip" href="/import"><Icon name="upload" size={13} /> {tx("Import a statement")}</a>
      </div>
      {#if data.pending === null}
        <p class="unavailable" role="status">{tx("Plans waiting for approval could not be loaded. This is not an empty list: reload, or check that the core is running.")}</p>
      {:else if waiting.length}
        <section class="block"><h2>{tx("Waiting for your approval")}</h2><div class="cards">{#each waiting as p (p.planId)}<PlanCard plan={p} compact />{/each}</div></section>
      {/if}
      {#if data.position}<section class="block"><PlanCard plan={data.position} /></section>{/if}
    {:else if waiting.length}
      <button type="button" class="chip waiting-chip" onclick={() => (panel = { kind: "approvals" })}><Icon name="spark" size={13} /> {waiting.length} plan{waiting.length === 1 ? "" : "s"} waiting for your approval</button>
    {/if}

    <ol class="messages" aria-live="polite">
      {#each thread as x (x.id)}
        <li class="you">{#if x.file}<p class="file-sent"><Icon name="paperclip" size={13} /> {x.file}</p>{/if}{#if x.asked}<p>{x.asked}</p>{/if}</li>
        <li class="kuber">
          <span class="who"><Icon name="spark" size={14} /> {tx("Q-Kuber")}</span>
          {#if x.streaming}
            <p class="activity"><span class="pulse" aria-hidden="true"></span>{x.activity || "Thinking"}…</p>
            {#if x.steps.length}<ul class="steps">{#each x.steps as s}<li class:bad={s.ok === false}>{s.ok === false ? "✕" : "✓"} {s.text}</li>{/each}</ul>{/if}
            {#if x.plan}<AgentPlanView plan={x.plan} open />{/if}
          {:else}
            {#if x.attachment && x.reply !== x.attachment.summary}<p class="reply">{x.attachment.summary}</p>{/if}
            {#if x.reply}<div class="reply" class:err={x.error && !x.offer}><Answer text={x.reply} /></div>{/if}
            {#if x.attachment}<p class="trace"><a href={x.attachment.link.href}>{x.attachment.link.label} <span aria-hidden="true">→</span></a></p>{/if}
            {#if x.offer}
              <div class="offer" role="group" aria-label={tx("Run this in the background?")}>
                <button type="button" class="btn primary sm" onclick={() => runInBackground(x)}>{tx("Run in the background")}</button>
                <button type="button" class="btn quiet sm" onclick={() => (x.offer = null)}>{tx("Not now")}</button>
              </div>
            {/if}
            {#if x.taskId}
              {@const t = tasks[x.taskId]}
              <button type="button" class="task-row" class:open={panel?.kind === "task" && panel.taskId === x.taskId} onclick={() => (panel = { kind: "task", taskId: x.taskId!, why: x.queuedWhy })}>
                <span class="dot {t?.status ?? 'queued'}" aria-hidden="true"></span>
                <span class="label"><strong>{tx("Thread")}</strong> · {STATUS[t?.status ?? "queued"] ?? t?.status}{t?.status === "running" && t.progress?.current ? ` · ${t.progress.current}` : ""}</span>
                <span class="open-label">Open <span aria-hidden="true">→</span></span>
              </button>
              {#if t?.status === "waiting" && t.question}<AgentQuestionForm question={t.question} taskId={t.id} onanswered={refreshTasks} />{/if}
            {/if}
            {#if x.steps.length && !x.error}<details class="trace"><summary>{x.steps.length} step{x.steps.length === 1 ? "" : "s"}</summary><ul class="steps">{#each x.steps as s}<li class:bad={s.ok === false}>{s.ok === false ? "✕" : "✓"} {s.text}</li>{/each}</ul></details>{/if}
            {#if x.accountingContext}<p class="trace faint">Report selection {x.accountingContext.from} to {x.accountingContext.to} · Default posting date {x.accountingContext.postingDate}</p>{/if}
            {#if (x.answeredFrom?.length || engineLabel(x.engine)) && !x.error}
              <p class="trace faint">{#if x.answeredFrom?.length}Answered from: {x.answeredFrom.map(toolLabel).join(", ")}{#if engineLabel(x.engine)} · {/if}{/if}{engineLabel(x.engine)}</p>
            {/if}
            {#each x.cards.filter(isReport) as c (c.planId + c.op)}
              <button type="button" class="task-row report" class:open={panel?.kind === "report" && panel.card === c} onclick={() => (panel = { kind: "report", card: c })}>
                <Icon name="reports" size={14} /><span class="label"><strong>{c.title ?? toolLabel(c.op)}</strong></span><span class="open-label">View <span aria-hidden="true">→</span></span>
              </button>
            {/each}
            <div class="cards">{#each x.cards.filter((c) => !isReport(c)) as c (c.planId)}<PlanCard plan={c} />{/each}</div>
            {#each x.configurations ?? [] as configuration}<section class="panel" style="padding:16px"><h3>{configuration.title}</h3><pre style="white-space:pre-wrap;overflow-wrap:anywhere">{JSON.stringify(configuration.body, null, 2)}</pre><form method="POST" action="?/configureCentre" use:enhance><input type="hidden" name="body" value={JSON.stringify(configuration.body)} /><input type="hidden" name="hash" value={configuration.hash} /><button class="btn primary">{tx("Approve centre configuration")}</button></form></section>{/each}
            {#if x.suggestions?.length}
              <div class="chips">{#each x.suggestions as s}<button type="button" class="chip" onclick={() => ask(s)} >{s.startsWith("Approve Q-Kuber development ") ? "Approve development scope" : s.startsWith("Deny Q-Kuber development ") ? "Deny development" : s}</button>{/each}</div>
            {/if}
          {/if}
        </li>
      {/each}
    </ol>
    <div class="end" bind:this={scroller}></div>

    <div class="composer-wrap">
      {#if data.shell?.canManageAdmin}<div class="agent-mode"><label for="agent-mode">{tx("Q-Kuber tools")}</label> <select id="agent-mode" form="kuber-ask" name="mode" bind:value={mode}><option value="auto">{tx("Automatic")}</option><option value="finance">{tx("Finance")}</option><option value="administration">{tx("Development & instance")}</option></select></div>{/if}
      {#if canAttach}<AttachControl mode="chip" bind:file bind:instrument bind:problem={attachProblem} />{/if}
      <form id="kuber-ask" bind:this={form} method="POST" action="?/ask" class="ask panel" onsubmit={send}>
        <Icon name="spark" size={18} />
        <label for="ask" class="sr-only">{tx("Ask Q-Kuber or tell it what to do")}</label>
        <textarea id="ask" name="text" rows="1" bind:this={input} bind:value={text} oninput={grow} onkeydown={onKey}
          placeholder={thread.length ? "Message Q-Kuber" : narrow ? "Ask, or say what to do…" : "Ask about your books, or say what to do: record, reconcile, close, simulate…"} autocomplete="off" maxlength="2000"></textarea>
        <input type="hidden" name="project" value={project} /><input type="hidden" name="requestId" value={requestId} /><input type="hidden" name="conversationId" value={conversationId} />
        {#if canAttach}<AttachControl bind:file bind:instrument bind:problem={attachProblem} />{/if}
        <button type="button" class="expand" onclick={expand}  aria-label={tx("Expand chat into its own window")} title={tx("Expand chat")}><Icon name="expand" size={16} /></button>
        {#if nativeVoice}
          <button type="button" class="expand" onclick={openVoice} aria-label={tx("Talk to Q-Kuber")} title={tx("Talk to Q-Kuber")}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/></svg>
          </button>
        {/if}
        <button class="btn primary" disabled={restoring || restoreProblem || (!text.trim() && !file)} aria-label={tx("Send")}><Icon name="send" size={15} /></button>
      </form>
      {#if activeTasks.length}<p class="faint working">{activeTasks.length} thread{activeTasks.length === 1 ? "" : "s"} working beside this chat · you can keep chatting</p>{/if}
      {#if data.copilot.engine === "rules"}<p class="engine faint">{tx("Finance is using built-in rules. Check provider configuration and billing for open-ended reasoning.")}</p>{/if}
    </div>
  </div>

  <aside bind:this={sidePanel} class="side panel" hidden={!panel} aria-label={panel?.kind === "threads" ? "Threads" : panel?.kind === "chat" ? "Side chat" : panel?.kind === "task" ? "Thread" : panel?.kind === "report" ? "Report" : "Approvals"}>
    {#if panel}
      <div class="side-head">
        {#if panel.kind === "task" || panel.kind === "chat"}<button type="button" class="back" onclick={() => { panel = { kind: "threads" }; void loadEarlier(); }}><span aria-hidden="true">←</span> All threads</button>
        {:else}<span class="eyebrow">{panel.kind === "threads" ? "THREADS" : panel.kind === "report" ? "REPORT" : "WAITING FOR YOUR APPROVAL"}</span>{/if}
        <button type="button" class="close" onclick={() => (panel = null)} aria-label={tx("Close panel")}><span aria-hidden="true">×</span></button>
      </div>
      {#if panel.kind === "chat"}<div class="stack-head"><h3>Side chats <span>{sides.length}</span></h3><button type="button" class="btn sm" onclick={newSide}>{tx("+ New side chat")}</button></div>{/if}
    {/if}
    <!-- Every side chat stays mounted (so it keeps answering) and they stack one below another; the panel scrolls. -->
    <div class="side-stack" hidden={panel?.kind !== "chat"}>
      {#each sides as c (c.id)}
        <article id={`side-card-${c.id}`} class="side-card" class:focus={panel?.kind === "chat" && panel.id === c.id}>
          <header>
            <button type="button" class="card-title" aria-expanded={!c.collapsed} onclick={() => { c.collapsed = !c.collapsed; if (!c.collapsed) void focusSide(c.id); }}>
              <span class="dot {c.busy ? 'running' : 'completed'}" aria-hidden="true"></span>
              <span class="ti"><strong>{c.title}</strong>{#if c.collapsed || c.busy}<small>{c.busy ? c.last || "Answering" : c.last}</small>{/if}</span>
              <span class="chev" aria-hidden="true">{c.collapsed ? "▸" : "▾"}</span>
            </button>
            <button type="button" class="close" aria-label={`Close ${c.title}`} onclick={() => closeSide(c.id)}><span aria-hidden="true">×</span></button>
          </header>
          <div hidden={c.collapsed}><SideChat id={c.id} saved={c.saved} {mode} restoreTop={c.restoreTop} onready={sideReady} onstate={sideState} /></div>
        </article>
      {/each}
    </div>
    {#if panel}
      {#if panel.kind === "threads"}
        <section class="group"><h3>Side chats <span>{sides.length}</span></h3>
          <button type="button" class="btn sm primary new-side-btn" onclick={newSide}>{tx("+ New side chat")}</button>
          {#if sides.length}
            <ul class="thread-list">
              {#each sides as c (c.id)}
                <li><button type="button" class="thread-item" onclick={() => focusSide(c.id)}>
                  <span class="dot {c.busy ? 'running' : 'completed'}" aria-hidden="true"></span>
                  <span class="ti"><strong>{c.title}</strong><small>{c.busy ? c.last || "Answering" : c.last || "Ready"}</small></span>
                </button></li>
              {/each}
            </ul>
          {:else}<p class="faint">{tx("Open a side chat to ask something else while the main chat keeps going. Several can answer at once.")}</p>{/if}
        </section>
        {#if earlierFailed}
          <p role="alert">Saved chats are temporarily unavailable. <button type="button" onclick={loadEarlier}>Retry</button></p>
        {/if}
        {@const older = earlier.filter((e) => (e.id !== conversationId || !thread.length) && !sides.some((c) => c.id === e.id))}
        {#if older.length}
          <section class="group"><h3>Earlier chats <span>{older.length}</span></h3>
            <ul class="thread-list">
              {#each older as e (e.id)}
                <li><button type="button" class="thread-item" onclick={() => openSide(e.id, e.title)}>
                  <span class="dot" aria-hidden="true"></span>
                  <span class="ti"><strong>{e.title}</strong><small>{new Date(e.updatedAt).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}</small></span>
                </button></li>
              {/each}
            </ul>
          </section>
        {/if}
        {#if groups.length}<h3 class="bg-head">{tx("Background work")}</h3>{/if}
        {#each groups as g (g.title)}
          <section class="group"><h3>{g.title} <span>{g.items.length}</span></h3>
            <ul class="thread-list">
              {#each g.items as t (t.id)}
                <li><button type="button" class="thread-item" onclick={() => (panel = { kind: "task", taskId: t.id })}>
                  <span class="dot {t.status}" aria-hidden="true"></span>
                  <span class="ti"><strong>{t.goal}</strong><small>{line(t)}</small></span>
                </button></li>
              {/each}
            </ul>
          </section>
        {/each}
        {#if board.length}<a class="faint all" href="/orchestrator">{tx("Open the full Orchestrator board")}</a>{/if}
      {:else if panel.kind === "task"}
        {#if panelTask}<TaskPanel task={panelTask} {now} reason={panel.why} onchanged={refreshTasks} />{:else}<p class="faint">{tx("Loading the task…")}</p>{/if}
      {:else if panel.kind === "report"}
        <PlanCard plan={panel.card} />
      {:else}
        <div class="cards">{#each waiting as p (p.planId)}<PlanCard plan={p} compact />{/each}</div>
        {#if !waiting.length}<p class="faint">{tx("Nothing is waiting for you.")}</p>{/if}
      {/if}
    {/if}
  </aside>
</div>

{#if charting}<ReportViewer title={charting.title} tables={charting.tables} view="chart" onclose={() => (charting = null)} />{/if}

<style>
  .canvas { display: grid; grid-template-columns: minmax(0, 1fr); gap: 24px; align-items: start; }
  .side[hidden], .side-stack[hidden], .side-card [hidden] { display: none; }
  .side-stack { display: grid; gap: 12px; }
  .side-card { border: 1px solid var(--line); border-radius: 14px; padding: 10px 12px; background: var(--ink-0); display: grid; gap: 8px; }
  .side-card.focus { border-color: var(--brass); }
  .side-card header { display: flex; align-items: center; gap: 6px; }
  .card-title { flex: 1; min-width: 0; display: flex; align-items: center; gap: 8px; background: none; border: 0; padding: 0; font: inherit; color: var(--text); text-align: left; cursor: pointer; }
  .card-title .ti { display: grid; min-width: 0; }
  .card-title strong { font-size: 14px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .card-title small { font-size: 12px; color: var(--text-3); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .chev { color: var(--text-3); font-size: 12px; }
  .stack-head { display: flex; align-items: center; justify-content: space-between; margin-bottom: 8px; }
  .stack-head h3 { margin: 0; font-size: 15px; }
  .stack-head h3 span { color: var(--text-3); font-weight: 400; }
  .chat-bar { display: flex; gap: 8px; flex-wrap: wrap; }
  .side-title { margin: 0 0 8px; font-size: 15px; overflow-wrap: anywhere; }
  .new-side-btn { margin: 4px 0 8px; }
  .bg-head { margin: 14px 0 4px; font-size: 12px; letter-spacing: .08em; text-transform: uppercase; color: var(--text-3); }
  .canvas.with-panel { grid-template-columns: minmax(0, 1fr) minmax(340px, 42%); }
  .chat { display: flex; flex-direction: column; min-height: calc(100vh - 120px); min-width: 0; }
  .side { position: sticky; top: 16px; max-height: calc(100vh - 32px); overflow: auto; overflow-x: hidden; padding: 16px 18px 20px; min-width: 0; }
  .side :global(.panel) { max-width: 100%; }
  .side-head { display: flex; justify-content: space-between; align-items: center; margin-bottom: 10px; }
  .chat-bar { display: flex; justify-content: flex-end; margin-bottom: 8px; }
  .threads-toggle { display: inline-flex; align-items: center; gap: 8px; border: 1px solid var(--line); background: var(--ink-1); color: var(--text-2); border-radius: 999px; padding: 6px 12px; font: inherit; font-size: 13px; cursor: pointer; }
  .threads-toggle:hover, .threads-toggle.on { border-color: var(--brass); color: var(--text); }
  .count { font-size: 11.5px; color: var(--text-3); }
  .count.attention { color: var(--brass-2); }
  .active-badge { display: inline-flex; align-items: center; gap: 6px; font-size: 11.5px; font-weight: 600; color: var(--text); background: var(--ink-1); border: 1px solid var(--sage); border-radius: 999px; padding: 1px 8px; }
  .active-badge .pulse { width: 6px; height: 6px; border-radius: 50%; background: var(--sage); animation: pulse 1.4s ease-in-out infinite; }
  .offer { display: flex; gap: 8px; flex-wrap: wrap; }
  .back { border: 0; background: none; color: var(--brass-2); font: inherit; font-size: 13px; cursor: pointer; padding: 2px 0; }
  .group { margin: 4px 0 14px; }
  .group h3 { font-size: 11px; letter-spacing: .12em; text-transform: uppercase; color: var(--text-3); margin: 0 0 6px; font-weight: 600; }
  .group h3 span { margin-left: 4px; }
  .thread-list { list-style: none; margin: 0; padding: 0; display: grid; gap: 2px; }
  .thread-item { display: flex; gap: 10px; align-items: flex-start; width: 100%; text-align: left; border: 0; border-radius: 8px; background: none; color: var(--text); font: inherit; padding: 8px 8px; cursor: pointer; }
  .thread-item:hover { background: rgb(var(--brass-rgb) / 0.08); }
  .thread-item .dot { margin-top: 6px; }
  .ti { display: grid; min-width: 0; gap: 2px; }
  .ti strong { font-weight: 500; font-size: 14px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .ti small { font-size: 12.5px; color: var(--text-3); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .all { display: inline-block; margin-top: 4px; font-size: 12.5px; }
  .eyebrow { font-size: 11px; letter-spacing: .12em; color: var(--text-3); }
  .close { border: 0; background: none; color: var(--text-2); font-size: 22px; line-height: 1; cursor: pointer; padding: 2px 6px; border-radius: 6px; }
  .close:hover { color: var(--text); background: rgb(var(--brass-rgb) / 0.08); }
  @media (max-width: 960px) {
    .canvas.with-panel { grid-template-columns: minmax(0, 1fr); }
    .side { position: fixed; inset: 0 0 0 auto; width: min(100vw, 520px); max-height: none; height: 100dvh; border-radius: 0; padding-top: max(16px, env(safe-area-inset-top, 0px)); z-index: 40; box-shadow: var(--shadow); }
  }
  .hero { margin-bottom: 18px; }
  .hero h1 { margin: 0 0 8px; font-size: clamp(30px, 1.2rem + 3vw, 42px); }
  .lede { font-family: var(--serif); font-size: 19px; color: var(--text-2); margin: 0; max-width: 70ch; }
  .briefing-link { display: flex; justify-content: space-between; align-items: center; gap: 16px; padding: 16px 20px; margin-top: 20px; color: var(--text-2); line-height: 1.6; }
  .briefing-link strong { color: var(--brass-2); }
  .briefing-link:hover { border-color: var(--brass); }
  .messages { list-style: none; margin: 8px 0 0; padding: 0; display: grid; gap: 14px; flex: 1; align-content: start; }
  .you { justify-self: end; max-width: min(78%, 640px); background: rgb(var(--brass-rgb) / 0.1); border: 1px solid rgb(var(--brass-rgb) / 0.25); border-radius: 14px 14px 4px 14px; padding: 9px 14px; }
  .you p { margin: 0; white-space: pre-line; overflow-wrap: anywhere; }
  .kuber { display: grid; gap: 8px; max-width: 78ch; }
  .who { display: inline-flex; gap: 6px; align-items: center; font-size: 11px; letter-spacing: .12em; text-transform: uppercase; color: var(--brass-2); }
  .reply { margin: 0; font-family: var(--serif); font-size: 18px; color: var(--text-2); overflow-wrap: anywhere; }
  .reply.err { color: var(--clay); }
  .file-sent { display: inline-flex; gap: 6px; align-items: center; font-size: 13px; }
  .activity { margin: 0; color: var(--text-2); font-size: 14px; display: flex; align-items: center; gap: 8px; }
  .pulse { width: 8px; height: 8px; border-radius: 50%; background: var(--brass); animation: pulse 1.4s ease-in-out infinite; flex: none; }
  @keyframes pulse { 50% { opacity: .25; } }
  @media (prefers-reduced-motion: reduce) { .pulse { animation: none; } }
  .steps { list-style: none; margin: 0; padding: 0; font-size: 12.5px; color: var(--text-3); display: grid; gap: 2px; }
  .steps .bad { color: var(--clay); }
  details.trace summary { cursor: pointer; font-size: 12px; color: var(--text-3); }
  .trace { margin: 0; font-size: 12px; }
  .task-row { display: flex; align-items: center; gap: 10px; width: 100%; max-width: 560px; text-align: left; border: 1px solid var(--line); background: var(--ink-1); color: var(--text-2); border-radius: 10px; padding: 9px 12px; font: inherit; font-size: 13.5px; cursor: pointer; }
  .task-row:hover, .task-row.open { border-color: var(--brass); color: var(--text); }
  .task-row .label { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .task-row .open-label { font-size: 12px; color: var(--brass-2); flex: none; }
  .task-row.report > :global(svg) { color: var(--brass); flex: none; }
  .dot { width: 9px; height: 9px; border-radius: 50%; background: var(--text-3); flex: none; }
  .dot.running { background: var(--sage); animation: pulse 1.4s ease-in-out infinite; }
  .dot.waiting { background: var(--brass); }
  .dot.completed { background: var(--sage); }
  .dot.blocked, .dot.failed { background: var(--clay); }
  .end { scroll-margin-bottom: 190px; }
  .composer-wrap { container: composer / inline-size; position: sticky; bottom: 0; padding: 12px 0 12px; margin-top: 18px; background: var(--ink-0); z-index: 2; }
  .composer-wrap::before { content: ""; position: absolute; left: 0; right: 0; top: -24px; height: 24px; background: linear-gradient(to bottom, transparent, var(--ink-0)); pointer-events: none; }
  .agent-mode { display: flex; align-items: center; gap: 8px; font-size: 12.5px; margin-bottom: 8px; color: var(--text-3); }
  .agent-mode select { width: auto; min-width: 0; padding: 4px 28px 4px 10px; font-size: 12.5px; height: auto; }
  .ask { display: flex; gap: 12px; align-items: flex-end; padding: 12px 12px 12px 18px; border-color: rgb(var(--brass-rgb) / 0.35); }
  .ask > :global(svg) { color: var(--brass); margin-bottom: 12px; flex: none; }
  .ask:focus-within { border-color: var(--brass); box-shadow: 0 0 0 4px rgb(var(--brass-rgb) / 0.08); }
  .ask textarea, .ask textarea:focus { box-shadow: none; }
  .ask textarea { flex: 1; resize: none; border: 0; min-height: 0; background: transparent; color: var(--text); font: inherit; font-size: 16.5px; padding: 9px 0; outline: none; line-height: 1.45; }
  textarea::placeholder { color: var(--text-3); }
  /* Narrow: the text box takes the whole first line and the buttons sit under it on the right. */
  @container composer (max-width: 460px) {
    .ask { flex-wrap: wrap; justify-content: flex-end; row-gap: 6px; padding-left: 14px; }
    .ask textarea { flex: 1 1 calc(100% - 34px); }
  }
  .expand { display: grid; place-items: center; width: 38px; height: 38px; flex: none; border: 1px solid var(--line); border-radius: 10px; background: none; color: var(--text-2); cursor: pointer; }
  .expand:hover:not(:disabled) { border-color: var(--brass); color: var(--text); }
  .expand:disabled { opacity: .45; cursor: not-allowed; }
  .working, .engine { font-size: 12px; margin: 8px 0 0; }
  .chips { display: flex; gap: 8px; flex-wrap: wrap; margin: 12px 0 0; }
  .chip { display: inline-flex; gap: 6px; align-items: center; border: 1px solid var(--line); background: var(--ink-1); color: var(--text-2); border-radius: 999px; padding: 6px 12px; font-size: 13px; cursor: pointer; font-family: inherit; }
  .chip:hover:not(:disabled) { border-color: var(--brass); color: var(--text); }
  .waiting-chip { align-self: flex-start; }
  .grp { font-size: 11px; letter-spacing: .12em; text-transform: uppercase; align-self: center; margin-left: 4px; }
  .unavailable { margin: 16px 0 0; color: var(--clay); font-size: 14px; }
  .cards { display: grid; gap: 14px; }
  .block { margin-top: 28px; }
  .block h2 { font-size: 20px; margin: 0 0 12px; }
  .sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
</style>
