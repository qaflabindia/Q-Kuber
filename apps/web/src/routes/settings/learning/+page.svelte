<script lang="ts">
  import { useT } from "$lib/i18n";
  const tx = useT();
  import { enhance } from "$app/forms";
  import { date } from "$lib/format";

  let { data, form } = $props();
  const f = $derived(form as { id?: string; ok?: boolean; message?: string } | null | undefined);
  const o = $derived(data.overview);
  const PROGRAM: Record<string, string> = { next_step: "Choosing the next step", compose: "Writing the answer", classify: "Classifying requests" };
  const SIGNAL: Record<string, string> = { repair: "Tool call the agent corrected", good_step: "Step in an answer rated right", good_final: "Answer rated right", good_answer: "Answer rated right",
    bad_answer: "Answer rated not right", failure: "Task that failed or stopped", manual: "Added by a curator" };
  const STATUS: Record<string, string> = { candidate: "Waiting for approval", blocked: "Blocked by the gate", active: "In use", superseded: "Replaced", rejected: "Rejected", rolled_back: "Rolled back" };
  const pct = (n: number | undefined) => n === undefined || n === null ? "–" : `${Math.round(n * 100)}%`;
  const waiting = $derived(o.artifacts.filter((a) => a.status === "candidate" || a.status === "blocked"));
  const history = $derived(o.artifacts.filter((a) => a.status !== "candidate" && a.status !== "blocked"));
  const openRun = $derived(o.runs.find((r) => r.status === "queued" || r.status === "running"));
  const proposedSkills = $derived((data.skills ?? []).filter((s) => s.status === "proposed"));
  const otherSkills = $derived((data.skills ?? []).filter((s) => s.status !== "proposed").slice(0, 20));
</script>

<svelte:head><title>{tx("Agent learning · Q-Kuber")}</title></svelte:head>

<header class="top">
  <p class="eyebrow">{tx("Administration · System Owner and Admins")}</p>
  <h1>{tx("Agent learning")}</h1>
  <nav aria-label={tx("Workspace settings")}><a href="/settings">{tx("Administration overview")}</a> · <a href="/settings/tools">{tx("Agent tools")}</a> · <a href="/settings/skills">{tx("Agent skills")}</a></nav>
  <p class="muted">Q-Kuber's agent learns from this workspace's own work, inside Q-Kuber. Answers people rate and tool calls the agent had to correct become candidate examples. Once a curator accepts them, a run compiles a new version of the agent's instructions and scores it on examples it never trained on. A version that does worse on any measure is blocked. One that passes is used only after a second System Owner approves it, and any version can be rolled back. Nothing leaves this workspace, and figures and personal data are masked before anything is kept.</p>
</header>

{#if f?.message}<p class="small banner" class:clay={!f.ok} class:sage={f.ok} role={f.ok ? "status" : "alert"}>{f.message}</p>{/if}

<section class="grid">
  <div class="panel card">
    <h2>{tx("Status")}</h2>
    {#if !o.optIn}
      <p class="pill clay">{tx("Not learning")}</p>
      <p class="faint small">{tx("The workspace has not opted in to optimisation, so no answers are kept. A superuser turns it on under Admin settings.")}</p>
    {:else}
      <p class="pill sage">{tx("Learning")}</p>
      <p class="faint small">{o.traces.n} answers kept for 90 days, {o.traces.rated} rated.</p>
    {/if}
    {#if !o.configured}<p class="faint small">{tx("The optimiser service is not configured for this deployment, so runs cannot start.")}</p>{/if}
  </div>
  <div class="panel card">
    <h2>{tx("Examples")}</h2>
    <table class="mini"><thead><tr><th>{tx("Program")}</th><th>{tx("To review")}</th><th>{tx("Accepted")}</th></tr></thead><tbody>
      {#each o.examples as e}<tr><td>{PROGRAM[e.program]}</td><td>{e.candidate}{e.unlabelled ? ` (${e.unlabelled} need a label)` : ""}</td><td>{e.accepted}</td></tr>{/each}
    </tbody></table>
  </div>
  <div class="panel card">
    <h2>{tx("Schedule")}</h2>
    {#if data.system}
      <form method="POST" action="?/settings" class="row" use:enhance>
        <select name="schedule" aria-label={tx("Schedule")}><option value="off" selected={o.settings.schedule === "off"}>{tx("On demand only")}</option><option value="weekly" selected={o.settings.schedule === "weekly"}>{tx("Weekly")}</option></select>
        <label class="small">after <input name="minNewExamples" type="number" min="3" max="1000" value={o.settings.minNewExamples} aria-label={tx("New accepted examples before a weekly run")} /> new examples</label>
        <button class="btn sm">{tx("Save")}</button>
      </form>
    {:else}<p class="small">{o.settings.schedule === "weekly" ? `Weekly, after ${o.settings.minNewExamples} new accepted examples` : "On demand only"}</p>{/if}
    {#if o.settings.updatedBy}<p class="faint small">Set by {o.settings.updatedBy}, {date(o.settings.updatedAt ?? "")}</p>{/if}
  </div>
</section>

<section class="panel block">
  <div class="panel-head"><h2>Examples to review · {data.candidates.length}</h2></div>
  <div class="panel-body">
    {#if !data.candidates.length}<p class="faint small">{tx("Nothing to review. Candidates appear when people rate answers or the agent corrects a tool call.")}</p>{/if}
    {#each data.candidates as e (e.id)}
      <article class="item" class:flash={f?.id === e.id}>
        <p class="small"><span class="pill">{PROGRAM[e.program]}</span> {SIGNAL[e.signal] ?? e.signal} · {e.createdBy} · {date(e.createdAt)}</p>
        <p class="quote">{e.utterance}</p>
        {#if e.priorTools.length}<p class="faint small">Steps before: {e.priorTools.join(" → ")}</p>{/if}
        {#if e.gold}<p class="small">Label: {e.gold.action === "final" ? "answer now" : e.gold.tool}{e.gold.args ? ` ${JSON.stringify(e.gold.args)}` : ""}</p>{/if}
        {#if e.facts?.length}<p class="small">Facts the answer must state: {e.facts.join("; ")}</p>{/if}
        {#if e.comment}<p class="small">Comment: {e.comment}</p>{/if}
        <form method="POST" action="?/example" class="decide" use:enhance>
          <input type="hidden" name="id" value={e.id} />
          {#if e.program === "next_step"}
            <select name="tool" aria-label={tx("Correct step")}>
              <option value="">{e.labelled ? "Keep the label" : "Choose the right step"}</option>
              <option value="final">{tx("Answer now")}</option>
              {#each e.tools as t}<option value={t}>{t}</option>{/each}
            </select>
            <input name="args" placeholder={'Arguments as JSON, e.g. {"from":"2026-04-01"}'} aria-label={tx("Arguments")} />
          {:else if e.program === "compose"}
            <textarea name="facts" rows="2" placeholder={tx("Facts the right answer states, one per line")} aria-label={tx("Facts")}></textarea>
          {/if}
          <input name="note" placeholder={tx("Note (needed to reject)")} aria-label={tx("Note")} maxlength="300" />
          <button class="btn sm" name="action" value="accept">{tx("Accept")}</button>
          <button class="btn sm ghost" name="action" value="reject">{tx("Reject")}</button>
        </form>
      </article>
    {/each}
  </div>
</section>

<section class="panel block">
  <div class="panel-head">
    <h2>{tx("Runs")}</h2>
    {#if data.system && !openRun}
      <form method="POST" action="?/run" class="row" use:enhance>
        <select name="program" aria-label={tx("Program")}>{#each o.examples as e}<option value={e.program}>{PROGRAM[e.program]} ({e.accepted} accepted)</option>{/each}</select>
        <select name="optimizer" aria-label={tx("Optimiser")}><option value="gepa">{tx("GEPA (reflective search)")}</option><option value="miprov2">{tx("MIPROv2")}</option></select>
        <button class="btn sm">{tx("Start a run")}</button>
      </form>
    {/if}
  </div>
  <div class="panel-body table-scroll">
    {#if !o.runs.length}<p class="faint small">{tx("No runs yet. A run needs at least 3 accepted examples for its program.")}</p>
    {:else}
      <table><thead><tr><th>{tx("Started")}</th><th>{tx("Program")}</th><th>{tx("How")}</th><th>{tx("Examples")}</th><th>{tx("Status")}</th><th></th></tr></thead><tbody>
        {#each o.runs as r (r.id)}
          <tr><td class="small">{date(r.createdAt)}<br /><span class="faint">{r.requestedBy}</span></td><td class="small">{PROGRAM[r.program]}</td><td class="small">{r.optimizer} · {r.trigger}</td><td>{r.examples}</td>
            <td class="small">{r.status}{r.error ? `: ${r.error}` : ""}{r.artifactId ? ` → ${r.artifactId}` : ""}</td>
            <td>{#if data.system && (r.status === "queued" || r.status === "running")}<form method="POST" action="?/cancel" use:enhance><input type="hidden" name="id" value={r.id} /><button class="btn sm ghost">{tx("Cancel")}</button></form>{/if}</td></tr>
        {/each}
      </tbody></table>
    {/if}
  </div>
</section>

<section class="panel block">
  <div class="panel-head"><h2>Versions waiting for a decision · {waiting.length}</h2></div>
  <div class="panel-body">
    {#if !waiting.length}<p class="faint small">{tx("No version is waiting.")}</p>{/if}
    {#each waiting as a (a.id)}
      {@const d = data.details[a.id]}
      <article class="item" class:flash={f?.id === a.id}>
        <p class="small"><span class="pill" class:clay={a.status === "blocked"}>{STATUS[a.status]}</span> <code>{a.id}</code> · {PROGRAM[a.program]} · {a.proposedBy} · {date(a.createdAt)}</p>
        <table class="mini"><thead><tr><th></th><th>{tx("In use now")}</th><th>{tx("This version")}</th></tr></thead><tbody>
          <tr><td>Examples it never trained on ({a.evaluation.examples})</td><td>{pct(a.evaluation.incumbent)}</td><td>{pct(a.evaluation.candidate)}</td></tr>
          <tr><td>{tx("Held-out score")}</td><td>{pct(a.scores.before)}</td><td>{pct(a.scores.after)}</td></tr>
          <tr><td>{tx("Hard failures")}</td><td>{a.evaluation.hardFailures.incumbent}</td><td>{a.evaluation.hardFailures.candidate}</td></tr>
          <tr><td>{tx("Examples it does worse on")}</td><td></td><td>{a.evaluation.regressions.length}</td></tr>
        </tbody></table>
        {#if a.gate.reasons.length}<ul class="reasons">{#each a.gate.reasons as r}<li>{r}</li>{/each}</ul>{:else}<p class="small sage-text">{tx("Passed every gate check.")}</p>{/if}
        {#if d?.instructions?.length}
          <details><summary class="small">{tx("The instructions this version gives the model")}</summary>
            {#each d.instructions as i}<p class="faint small">{i.predictor} · {i.demos} worked examples</p><pre>{i.instructions}</pre>{/each}
          </details>
        {/if}
        {#if data.system}
          <form method="POST" action="?/version" class="decide" use:enhance>
            <input type="hidden" name="id" value={a.id} />
            <input name="note" placeholder={tx("Note (needed to reject)")} aria-label={tx("Note")} maxlength="300" />
            {#if a.status === "candidate"}<button class="btn sm" name="action" value="approve" disabled={a.proposedBy === data.me}>{tx("Approve")}</button>{/if}
            <button class="btn sm ghost" name="action" value="reject">{tx("Reject")}</button>
          </form>
          {#if a.status === "candidate" && a.proposedBy === data.me}<p class="faint small">{tx("You started this run, so a second System Owner approves it.")}</p>{/if}
        {/if}
      </article>
    {/each}
  </div>
</section>

<section class="panel block">
  <div class="panel-head"><h2>{tx("Versions in use and history")}</h2></div>
  <div class="panel-body table-scroll">
    {#if !history.length}<p class="faint small">{tx("Every program uses the deployment's approved version.")}</p>
    {:else}
      <table><thead><tr><th>{tx("Version")}</th><th>{tx("Program")}</th><th>{tx("Status")}</th><th>{tx("Decided")}</th><th></th></tr></thead><tbody>
        {#each history as a (a.id)}
          <tr><td><code>{a.id}</code></td><td class="small">{PROGRAM[a.program]}</td><td class="small">{STATUS[a.status]}{a.note ? ` · ${a.note}` : ""}</td><td class="small">{a.decidedBy ?? ""}{a.decidedAt ? `, ${date(a.decidedAt)}` : ""}</td>
            <td>{#if data.system && a.status === "active"}
              <form method="POST" action="?/rollback" class="row" use:enhance><input type="hidden" name="program" value={a.program} /><input name="reason" placeholder={tx("Reason")} aria-label={tx("Reason for rollback")} required minlength="3" maxlength="300" /><button class="btn sm ghost">{tx("Roll back")}</button></form>
            {/if}</td></tr>
        {/each}
      </tbody></table>
    {/if}
  </div>
</section>

{#if data.skills}
  <section class="panel block">
    <div class="panel-head"><h2>Skills the agent wrote · {proposedSkills.length} to review</h2></div>
    <div class="panel-body">
      <p class="faint small">{tx("When the agent finishes work by a method no approved skill covers, it can write the method down. An Admin other than the person it was working for decides. An approved skill is available from the next task, in Approve or Auto mode, pinned to this exact text.")}</p>
      {#each proposedSkills as s (s.id + s.version)}
        <article class="item" class:flash={f?.id === s.id}>
          <p class="small"><span class="pill">Version {s.version}</span> <strong>{s.name}</strong> · written while working for {s.proposedFor} · {date(s.createdAt)}</p>
          <p class="small">{s.description}</p>
          <pre>{s.instructions}</pre>
          <p class="faint small">Why: {s.rationale}</p>
          <form method="POST" action="?/skill" class="decide" use:enhance>
            <input type="hidden" name="id" value={s.id} /><input type="hidden" name="version" value={s.version} />
            <select name="mode" aria-label={tx("Mode")}><option value="approve">{tx("Approve mode (ask before each use)")}</option><option value="auto">{tx("Auto")}</option></select>
            <input name="note" placeholder={tx("Note (needed to reject)")} aria-label={tx("Note")} maxlength="300" />
            <button class="btn sm" name="action" value="approve" disabled={s.proposedFor === data.me}>{tx("Approve")}</button>
            <button class="btn sm ghost" name="action" value="reject">{tx("Reject")}</button>
          </form>
        </article>
      {/each}
      {#if otherSkills.length}
        <table><thead><tr><th>{tx("Skill")}</th><th>{tx("Version")}</th><th>{tx("Status")}</th><th>{tx("Decided")}</th></tr></thead><tbody>
          {#each otherSkills as s (s.id + s.version)}<tr><td><code>{s.id}</code><br /><span class="small">{s.name}</span></td><td>{s.version}</td><td class="small">{s.status}{s.mode ? ` · ${s.mode}` : ""}{s.note ? ` · ${s.note}` : ""}</td><td class="small">{s.decidedBy ?? ""}{s.decidedAt ? `, ${date(s.decidedAt)}` : ""}</td></tr>{/each}
        </tbody></table>
      {/if}
    </div>
  </section>
{/if}

<p class="faint small foot">Gate: at least {o.gate.minRegressionExamples} held-back examples scored, {o.gate.maxHardFailures} hard failures, no lower score than the version in use, worse on at most {Math.round(o.gate.maxRegressedShare * 100)}% of examples, under {Math.round(o.gate.maxContentBytes / 1024)} KiB, and no long digit runs in the instructions.</p>

<style>
  .top { margin-bottom: 18px; } .top h1 { margin: 4px 0 6px; } .top p { margin: 0; }
  .banner { padding: 10px 14px; border-radius: var(--r-md); border: 1px solid var(--line); margin: 0 0 16px; }
  .banner.clay { background: var(--clay-wash); color: var(--clay); } .banner.sage { background: var(--sage-wash); color: var(--sage); }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 14px; margin-bottom: 16px; }
  .card { padding: 16px; } .card h2 { margin: 0 0 8px; font-size: 14px; }
  .row, .decide { display: flex; gap: 6px; flex-wrap: wrap; align-items: center; }
  .decide { margin-top: 10px; }
  input, select, textarea { padding: 6px 10px; border: 1px solid var(--line); border-radius: var(--r-sm); background: var(--ink-0); color: var(--text); font: inherit; font-size: 12.5px; max-width: 100%; }
  input[type=number] { width: 70px; } .decide input[name=args] { min-width: 220px; } .decide textarea { min-width: 260px; }
  .item { padding: 12px 0; border-bottom: 1px solid var(--line-soft); } .item:last-child { border-bottom: 0; }
  .item.flash { outline: 1px solid var(--brass); outline-offset: 4px; border-radius: var(--r-sm); }
  .quote { margin: 6px 0; padding-left: 10px; border-left: 2px solid var(--line); }
  pre { white-space: pre-wrap; font-size: 12px; background: var(--ink-0); border: 1px solid var(--line-soft); border-radius: var(--r-sm); padding: 10px; max-height: 280px; overflow: auto; }
  .reasons { margin: 8px 0; padding-left: 18px; color: var(--clay); font-size: 12.5px; } .sage-text { color: var(--sage); }
  .table-scroll { overflow-x: auto; } table { width: 100%; border-collapse: collapse; font-size: 13px; }
  .table-scroll table { min-width: 640px; } table.mini { font-size: 12.5px; margin-top: 6px; }
  th, td { text-align: left; padding: 8px; border-bottom: 1px solid var(--line-soft); vertical-align: top; } th { font-size: 11px; text-transform: uppercase; letter-spacing: 0.04em; color: var(--text-3); }
  p.small { margin: 4px 0; } .foot { margin-top: 12px; }
</style>
