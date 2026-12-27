<script lang="ts">
  import { inr } from "$lib/currency.svelte";
  import { useT } from "$lib/i18n";
  const t = useT();
  import { PUBLICATION_FORMATS } from "@kuber/contracts/organisation";
  import { enhance } from "$app/forms";
  import Icon from "$lib/components/Icon.svelte";
  import { date } from "$lib/format";
  import type { ReportRunImpact, ReportRunView } from "$lib/server/api";

  let { data, form } = $props();
  type Form = { form?: string; ok?: boolean; message?: string; runId?: string; impact?: ReportRunImpact } | null;
  const f = $derived(form as Form);
  let busy = $state(false);
  const submit = () => { busy = true; return async ({ update }: { update: (o?: { reset?: boolean }) => Promise<void> }) => { busy = false; await update({ reset: false }); }; };
  const STATUS: Record<string, string> = { draft: "Draft", reviewed: "Reviewed", issued: "Issued", superseded: "Superseded", discarded: "Discarded" };
  const PURPOSE: Record<string, string> = { management: "Management", board: "Board", lender: "Lender", statutory: "Statutory", audit: "Audit", tax: "Tax" };
  const runs = $derived((data.view?.runs ?? []) as ReportRunView[]);
  const attention = $derived(data.view?.attention ?? { staleIssued: [], awaitingReview: [], awaitingIssue: [] });
  const short = (h: string | null) => (h ? `${h.slice(0, 10)}…` : "none");
  const amt = (x: string | null) => (x === null ? "n/a" : /^-?\d+$/.test(x) ? inr(x) : x);
  const live = (r: ReportRunView) => r.status === "draft" || r.status === "reviewed" || r.status === "issued";
</script>

<svelte:head><title>{t("Report runs · Q-Kuber")}</title></svelte:head>

<header class="top">
  <div class="eyebrow">{t("Reports")}</div>
  <h1>{t("Report runs")}</h1>
  <p class="muted">{t("A report run freezes the financial statements at a ledger position, under one statement mapping, with a record of what produced it. Someone other than the preparer reviews it, and someone other than the preparer issues it. When entries are later posted into its period, the run shows as stale and can be reissued with a reason; the original is kept.")}</p>
</header>

{#if !data.book}
  <div class="panel pad"><p class="muted">{t("Choose a book first.")}</p></div>
{:else}
  {#if data.error}<p class="error" role="alert"><Icon name="alert" size={15} /> {data.error}</p>{/if}
  {#if f?.message && f.form === "prepare"}<p class={f.ok ? "ok" : "error"} role={f.ok ? "status" : "alert"}><Icon name={f.ok ? "check" : "alert"} size={15} /> {f.message}</p>{/if}

  <section class="panel pad attention" aria-label={t("Needs attention")}>
    <div><strong class="num">{attention.awaitingReview.length}</strong> <span class="small faint">{t("waiting for review")}</span></div>
    <div><strong class="num">{attention.awaitingIssue.length}</strong> <span class="small faint">{t("waiting to be issued")}</span></div>
    <div class:bad={attention.staleIssued.length > 0}><strong class="num">{attention.staleIssued.length}</strong> <span class="small faint">{t("issued but stale")}</span></div>
  </section>

  {#if data.can.prepare}
    <section class="panel pad">
      <h2>{t("Prepare a run")}</h2>
      <form method="POST" action="?/prepare" use:enhance={submit} class="formgrid">
        <div class="field"><label for="r-from">{t("From")}</label><input id="r-from" type="date" name="from" value={data.from} required /></div>
        <div class="field"><label for="r-to">{t("To")}</label><input id="r-to" type="date" name="to" value={data.to} required /></div>
        <div class="field"><label for="r-purpose">{t("Purpose")}</label>
          <select id="r-purpose" name="purpose">{#each Object.entries(PURPOSE) as [k, v] (k)}<option value={k}>{v}</option>{/each}</select></div>
        <div class="field"><label for="r-title">{t("Title (optional)")}</label><input id="r-title" name="title" maxlength="200" placeholder={t("Board pack, Q3")} /></div>
        <label class="check"><input type="checkbox" name="comparative" checked /> {t("Include the comparative year")}</label>
        <button class="btn" disabled={busy}>{t("Prepare run")}</button>
      </form>
      <p class="small faint">{t("The run waits for the ledger to catch up, then freezes the statements. Failed balance checks block review; gaps such as unmapped accounts are listed and need a note from the reviewer.")}</p>
    </section>
  {/if}

  {#each runs as r (r.runId)}
    <section class="panel pad run" id={`run-${r.runId}`} aria-label={`${r.title} version ${r.version}`}>
      <div class="row">
        <h2>{r.title} <span class="faint small">v{r.version}</span></h2>
        <span class="tag {r.status}">{STATUS[r.status]}</span>
        {#if r.standing}<span class="tag" class:bad={r.standing.state === "stale"}>{r.standing.state === "stale" ? "Stale" : "Current"}</span>{/if}
      </div>
      <dl class="manifest small">
        <div><dt>{t("Purpose")}</dt><dd>{PURPOSE[r.context.purpose] ?? r.context.purpose}</dd></div>
        <div><dt>{t("Period")}</dt><dd>{date(r.context.period.from)} to {date(r.context.period.to)}{#if r.context.comparative} · compared with {date(r.context.comparative.from)} to {date(r.context.comparative.to)}{/if}</dd></div>
        <div><dt>{t("Framework")}</dt><dd>{r.context.framework} ({r.context.basis}), {r.context.currency}</dd></div>
        <div><dt>{t("Ledger position")}</dt><dd>journal {r.sources.ledgerSeq} · chain {short(r.sources.ledgerHash)}</dd></div>
        <div><dt>{t("Mapping")}</dt><dd>{r.sources.mapping ? `${r.sources.mapping.id} v${r.sources.mapping.version}` : "none"} · engine {r.sources.engine}</dd></div>
        <div><dt>{t("Output hash")}</dt><dd class="mono">{short(r.outputHash)}</dd></div>
        <div><dt>{t("People")}</dt><dd>prepared by {r.preparedBy}{r.reviewedBy ? ` · reviewed by ${r.reviewedBy}` : ""}{r.issuedBy ? ` · issued by ${r.issuedBy}` : ""}</dd></div>
        {#if r.reason}<div><dt>{t("Reissued because")}</dt><dd>{r.reason}</dd></div>{/if}
        {#if r.reviewNote}<div><dt>{t("Review note")}</dt><dd>{r.reviewNote}</dd></div>{/if}
        {#if r.supersededBy}<div><dt>{t("Replaced by")}</dt><dd><a href={`#run-${r.supersededBy}`}>{t("the next version")}</a></dd></div>{/if}
      </dl>

      {#if r.standing?.reasons.length}<p class="error small"><Icon name="alert" size={14} /> {r.standing.reasons.join("; ")}</p>{/if}
      {#if r.checks.length}
        <p class="error small"><Icon name="alert" size={14} /> Failed checks: {r.checks.map((c) => `${c.statement}: ${c.label}${c.detail ? ` (${c.detail})` : ""}`).join("; ")}</p>
      {:else if live(r)}<p class="small ok"><Icon name="check" size={14} /> {t("Every balance and reconciliation check passes.")}</p>{/if}
      {#if r.gapList.length}
        <details class="small"><summary>{r.gapList.length} gap(s) shown, not filled</summary>
          <ul>{#each r.gapList as g, i (i)}<li>{g.statement}: {g.text}</li>{/each}</ul></details>
      {/if}
      {#if r.bridge}<p class="small faint">Bridge from the previous version: {r.bridge.changed} figure(s) changed, {r.bridge.unchanged} unchanged, {r.bridge.journals} journal(s){r.bridge.mappingChange ? `, mapping ${r.bridge.mappingChange.from} to ${r.bridge.mappingChange.to}` : ""}.</p>{/if}

      {#if f?.runId === r.runId && f.message}<p class={f.ok ? "ok small" : "error small"} role={f.ok ? "status" : "alert"}>{f.message}</p>{/if}

      <div class="actions">
        {#each PUBLICATION_FORMATS as format}<a class="btn quiet" href={`/reports/runs/export?run=${r.runId}&format=${format}`}>{format.toUpperCase()}</a>{/each}
        <a class="btn quiet" href={`/reports/runs/export?run=${r.runId}&format=csv`}>{t("Export CSV")}</a>
        <a class="btn quiet" href={`/reports/runs/export?run=${r.runId}&format=json`}>{t("Export JSON with manifest")}</a>
        <form method="POST" action="?/replay" use:enhance={submit}><input type="hidden" name="runId" value={r.runId} /><button class="btn quiet" disabled={busy}>{t("Replay")}</button></form>
        {#if r.standing?.state === "stale"}
          <form method="POST" action="?/impact" use:enhance={submit}><input type="hidden" name="runId" value={r.runId} /><button class="btn quiet" disabled={busy}>{t("Show what changed")}</button></form>
        {/if}
        {#if r.status === "draft" && data.can.review && r.preparedBy !== data.principal}
          <form method="POST" action="?/review" use:enhance={submit} class="inline">
            <input type="hidden" name="runId" value={r.runId} />
            <input name="note" aria-label={t("Review note")} placeholder={r.gaps ? "Why it can still be issued (required)" : "Review note (optional)"} required={r.gaps > 0} maxlength="1000" />
            <button class="btn" disabled={busy}>{t("Mark reviewed")}</button>
          </form>
        {/if}
        {#if r.status === "reviewed" && data.can.issue && r.preparedBy !== data.principal}
          <form method="POST" action="?/issue" use:enhance={submit}><input type="hidden" name="runId" value={r.runId} /><button class="btn" disabled={busy}>{t("Issue")}</button></form>
        {/if}
        {#if (r.status === "draft" || r.status === "reviewed") && data.can.prepare}
          <form method="POST" action="?/discard" use:enhance={submit} class="inline">
            <input type="hidden" name="runId" value={r.runId} />
            <input name="note" aria-label={t("Why discard")} placeholder={t("Why discard")} required minlength="3" maxlength="500" />
            <button class="btn quiet" disabled={busy}>{t("Discard")}</button>
          </form>
        {/if}
        {#if r.status === "issued" && data.can.prepare && r.standing?.state === "stale"}
          <form method="POST" action="?/reissue" use:enhance={submit} class="inline">
            <input type="hidden" name="runId" value={r.runId} />
            <input name="reason" aria-label={t("Reason for reissue")} placeholder={t("Why it is reissued (printed with it)")} required minlength="10" maxlength="1000" />
            <button class="btn" disabled={busy}>{t("Prepare reissue")}</button>
          </form>
        {/if}
      </div>

      {#if f?.form === "impact" && f.runId === r.runId && f.impact}
        <div class="impact">
          <h3>{t("What would change")}</h3>
          <p class="small faint">Ledger position {f.impact.ledgerSeqFrom} to {f.impact.ledgerSeqTo}: {f.impact.changed.length} figure(s) changed, {f.impact.unchanged} unchanged{f.impact.mappingChange ? `; mapping ${f.impact.mappingChange.from} to ${f.impact.mappingChange.to}` : ""}.</p>
          <div class="scroll"><table class="table">
            <thead><tr><th>{t("Statement")}</th><th>{t("Line")}</th><th>{t("Column")}</th><th class="r">{t("Issued")}</th><th class="r">{t("Now")}</th><th class="r">{t("Change")}</th></tr></thead>
            <tbody>{#each f.impact.changed as c, i (i)}<tr><td>{c.statement}</td><td>{c.label}</td><td>{c.column}</td><td class="r num">{amt(c.before)}</td><td class="r num">{amt(c.after)}</td><td class="r num">{amt(c.delta)}</td></tr>{/each}</tbody>
          </table></div>
          <h3>{t("Journals behind the change")}</h3>
          <ul class="small">{#each f.impact.journals as j (j.journalId)}<li>{date(j.date)} · {j.narration} <span class="faint">({j.voucherType}, journal {j.seq})</span></li>{/each}
            {#if f.impact.journalsMore}<li class="faint">and {f.impact.journalsMore} more</li>{/if}</ul>
        </div>
      {/if}
    </section>
  {:else}
    <div class="panel pad"><p class="muted">No report runs yet for this book.{data.can.prepare ? " Prepare one above." : ""}</p></div>
  {/each}
{/if}

<style>
  .attention { display: flex; gap: 2rem; flex-wrap: wrap; }
  .attention .bad strong { color: var(--danger, #b42318); }
  .row { display: flex; gap: .6rem; align-items: center; flex-wrap: wrap; }
  .manifest { display: grid; grid-template-columns: repeat(auto-fit, minmax(16rem, 1fr)); gap: .4rem 1.2rem; margin: .6rem 0; }
  .manifest dt { color: var(--muted, #667085); font-size: .8em; }
  .manifest dd { margin: 0; overflow-wrap: anywhere; }
  .mono { font-family: ui-monospace, monospace; }
  .actions { display: flex; flex-wrap: wrap; gap: .5rem; align-items: center; margin-top: .6rem; }
  .actions form.inline { display: flex; gap: .4rem; flex-wrap: wrap; }
  .tag.bad { background: var(--danger-soft, #fee4e2); color: var(--danger, #b42318); }
  .impact { margin-top: 1rem; }
  .check { display: flex; gap: .4rem; align-items: center; }
</style>
