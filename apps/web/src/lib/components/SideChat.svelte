<script lang="ts">
  import { page } from "$app/state";
  import { readThread } from "$lib/chat-resume";
  import { goto } from "$app/navigation";
  import Answer from "./Answer.svelte";
  import { useT } from "$lib/i18n";
  const tx = useT();
  // AGT-36 (laksh, 17 Nov 2026): a side chat. A thread of its own conversation, open in the panel beside the main chat,
  // answered here and streamed like the main chat. Several can run at once; each keeps answering while another is shown.
  import { onMount, tick } from "svelte";
  import PlanCard from "$lib/components/PlanCard.svelte";
  import type { Plan, CopilotReply } from "$lib/server/api";

  let { id, mode = "auto", saved = false, restoreTop, onready, onstate }: {
    id: string; mode?: string; saved?: boolean; restoreTop?: number; onready?: () => void;
    /** Tells the Threads list this chat's title, whether it is answering, and its last line. */
    onstate?: (s: { id: string; title: string; busy: boolean; last: string }) => void;
  } = $props();

  interface Turn { asked: string; reply: string; cards: Plan[]; streaming?: boolean; activity?: string; error?: boolean; offer?: { message: string; text: string } | null }
  let turns = $state<Turn[]>([]);
  let text = $state(""), busy = $state(0), loading = $state(false), requestId = crypto.randomUUID();
  let input: HTMLTextAreaElement, end: HTMLElement;

  const report = () => {
    const last = turns.at(-1);
    onstate?.({ id, title: turns[0]?.asked ?? "New side chat", busy: busy > 0, last: last ? (last.streaming ? last.activity ?? "Answering" : (last.reply.split("\n").find((l) => l.trim()) ?? "")) : "" });
  };

  let list: HTMLElement, loadFailed = $state(false);
  const controller = new AbortController();
  async function restore() {
    loading = true;
    loadFailed = false;
    try {
      const items = await readThread(id, page.data.session?.book ?? "", controller.signal);
      if (controller.signal.aborted) return;
      if (!items) { loadFailed = true; return; }
      turns = items.map(t => ({ asked:t.question, reply:t.reply, cards:[], error:t.refs?.outcome==="error" }));
      report();
    } catch { if (!controller.signal.aborted) loadFailed = true; }
    finally {
      loading = false;
      await tick();
      if (!controller.signal.aborted && list) list.scrollTop = restoreTop ?? list.scrollHeight;
    }
  }
  onMount(() => {
    if (saved) void restore().then(() => { if (!controller.signal.aborted) onready?.(); });
    else { report(); if (restoreTop !== undefined) onready?.(); }
    return () => controller.abort();
  });

  async function ask(asked: string) {
    if (loading || loadFailed) return;
    const history = turns.filter((t) => !t.streaming && !t.error).slice(-8).flatMap((t) => [{ role: "user", text: t.asked }, { role: "assistant", text: t.reply }]);
    turns = [...turns, { asked, reply: "", cards: [], streaming: true, activity: "Reading your question" }];
    const t = turns[turns.length - 1]!;
    busy++; report(); await tick(); end?.scrollIntoView({ block: "end", behavior: "smooth" });
    try {
      const res = await fetch("/ask", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: asked, mode, requestId, conversationId: id, history }) });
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
          if (msg.type === "progress") {
            const ev = msg.event as { kind: string; text?: string; tool?: string; status?: string };
            if (ev.kind === "phase" && ev.text) t.activity = ev.text;
            else if (ev.kind === "tool" && ev.tool && ev.status === "started") t.activity = `Using ${ev.tool.replace(/^kuber_/, "").replaceAll("_", " ")}`;
            report();
          } else if (msg.type === "answer") {
            answered = true;
            const a = msg.answer as CopilotReply;
            t.reply = a.reply; t.cards = a.cards ?? []; t.error = a.outcome === "error"; t.offer = a.offer ?? null;
            const up = (a as { upgrade?: { subscribe: string } }).upgrade; if (up) setTimeout(() => void goto(up.subscribe), 1500);   // Premium work from a free workspace: the subscription page

            requestId = crypto.randomUUID();
          } else if (msg.type === "error") throw new Error(msg.message ?? "Q-Kuber could not answer.");
        }
        if (done) break;
      }
      if (!answered) throw new Error("The answer was cut off. Ask again.");
    } catch (err) {
      t.error = true; t.reply = err instanceof Error ? err.message : "Q-Kuber could not answer.";
    } finally {
      t.streaming = false; t.activity = ""; busy--; report();
      await tick(); end?.scrollIntoView({ block: "end", behavior: "smooth" });
    }
  }

  function submit(e: SubmitEvent) { e.preventDefault(); const q = text.trim(); if (!q) return; text = ""; void ask(q); }
  function onKey(e: KeyboardEvent) { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); const q = text.trim(); if (q) { text = ""; void ask(q); } } }
</script>

<section class="side-chat" aria-label={tx("Side chat")}>
  <ol bind:this={list} class="turns" aria-live="polite">
    {#if loading}<li class="faint">{tx("Opening the thread…")}</li>
    {:else if loadFailed}<li role="alert">Could not reopen this conversation. <button type="button" onclick={restore}>Retry</button></li>
    {:else if !turns.length}<li class="faint">{tx("A separate chat beside your main one. Ask anything; it is answered here while you keep working there.")}</li>{/if}
    {#each turns as t, i (i)}
      <li class="you">{t.asked}</li>
      <li class="kuber" class:error={t.error}>
        {#if t.streaming}<span class="activity"><span class="pulse" aria-hidden="true"></span>{t.activity}</span>
        {:else}
          <div class="reply"><Answer text={t.reply} /></div>
          {#each t.cards as c (c.planId + c.op)}<PlanCard plan={c} compact />{/each}
          {#if t.offer}<div class="offer"><button type="button" class="btn sm primary" onclick={() => { const o = t.offer!; t.offer = null; void ask(o.text); }}>{tx("Run in the background")}</button><button type="button" class="btn sm quiet" onclick={() => (t.offer = null)}>{tx("Not now")}</button></div>{/if}
        {/if}
      </li>
    {/each}
    <li bind:this={end} class="end" aria-hidden="true"></li>
  </ol>
  <form class="composer" onsubmit={submit}>
    <label class="sr-only" for={`side-${id}`}>{tx("Message this side chat")}</label>
    <textarea id={`side-${id}`} disabled={loading || loadFailed} bind:this={input} bind:value={text} rows="2" placeholder={tx("Ask in this side chat…")} onkeydown={onKey}></textarea>
    <button class="btn primary sm" disabled={loading || loadFailed || !text.trim()}>{tx("Send")}</button>
  </form>
</section>

<style>
  .side-chat { display: grid; grid-template-rows: minmax(0, 1fr) auto; gap: 10px; height: min(460px, 60vh); }
  .turns { list-style: none; margin: 0; padding: 0; overflow: auto; display: grid; gap: 10px; align-content: start; }
  .you { justify-self: end; max-width: 88%; background: var(--ink-1); border: 1px solid var(--line); border-radius: 14px; padding: 8px 12px; font-size: 14px; white-space: pre-line; overflow-wrap: anywhere; }
  .kuber { display: grid; gap: 8px; font-size: 14px; }
  .kuber.error .reply { color: var(--clay); }
  .reply { margin: 0; overflow-wrap: anywhere; color: var(--text); }
  .activity { display: inline-flex; align-items: center; gap: 8px; color: var(--text-3); font-size: 13px; }
  .pulse { width: 7px; height: 7px; border-radius: 50%; background: var(--sage); animation: pulse 1.4s ease-in-out infinite; }
  @keyframes pulse { 50% { opacity: .25; } }
  @media (prefers-reduced-motion: reduce) { .pulse { animation: none; } }
  .offer { display: flex; gap: 8px; flex-wrap: wrap; }
  .faint { color: var(--text-3); font-size: 13px; }
  .end { height: 1px; }
  .composer { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 8px; align-items: end; border-top: 1px solid var(--line); padding-top: 10px; }
  .composer textarea { resize: none; font: inherit; font-size: 14px; border: 1px solid var(--line); border-radius: 12px; padding: 8px 10px; background: var(--ink-0); color: var(--text); }
  .sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
</style>
