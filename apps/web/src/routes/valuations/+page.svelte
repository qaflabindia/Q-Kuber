<script lang="ts">
  import { useT } from "$lib/i18n";
  const t = useT();
  import { enhance } from "$app/forms";
  import { TEMPLATES, STATE_LABEL, money, percent } from "$lib/valuation";
  let { data, form } = $props();
  const detail = $derived(data.detail);
  const me = $derived(data.access.principal);
  let busy = $state(false);
  let method = $state<"dcf" | "comparables" | "simulation">("dcf");
  let assumptions = $state(TEMPLATES.dcf);
  const pick = (m: typeof method) => { method = m; assumptions = TEMPLATES[m]; };
  const submit = () => { busy = true; return async ({ update }: { update: () => Promise<void> }) => { try { await update(); } finally { busy = false; } }; };
  const cur = $derived(detail?.engagement.mandate.currency ?? "INR");
</script>

<svelte:head><title>{t("Valuation & Risk · Q-Kuber Premium")}</title></svelte:head>
<header class="top">
  <p class="eyebrow">{t("Premium")}</p><h1>{t("Valuation & Risk")}</h1>
  <p class="muted">{t("Value a company, its equity or a security by discounted cash flow, trading comparables or simulation, with verified evidence, independent review and approval.")}</p>
</header>
{#if form?.message}<p class="error" role="alert">{form.message}</p>{/if}
{#if form?.done}<p role="status">{form.done}</p>{/if}
{#if !data.access.enabled}
  <section class="panel pad">
    <h2>{data.access.reason === "expired" ? "Renew Premium to continue valuation work" : "Available with Q-Kuber Premium"}</h2>
    <p>{t("Ask your workspace administrator to activate Valuation & Risk with a licence from your Q-Kuber provider.")}</p>
    <p class="muted">{t("Existing engagements, results and approved reports remain readable by authorized members.")}</p>
    {#if data.access.canViewLicence}<a href="/settings/licence">{t("Licence and premium features")}</a>{/if}
  </section>
{/if}
<section class="panel pad">
  <h2>{t("Engagements")}</h2>
  <ul>{#each data.engagements as e (e.engagementId)}
    <li><a href="/valuations?engagement={e.engagementId}">{e.mandate.subjectCompany}</a> · {e.mandate.valuationDate} · {e.mandate.basis.replaceAll("_", " ")} · {e.mandate.currency}</li>
  {:else}<li>{t("No valuation engagements in this book.")}</li>{/each}</ul>
</section>

{#if detail}
  <section class="panel pad">
    <h2>{detail.engagement.mandate.subjectCompany}</h2>
    <p>{detail.engagement.mandate.intendedUse}</p>
    <dl class="facts">
      <div><dt>{t("Purpose")}</dt><dd>{detail.engagement.mandate.purpose.replaceAll("_", " ")}</dd></div>
      <div><dt>{t("Basis")}</dt><dd>{detail.engagement.mandate.basis.replaceAll("_", " ")}</dd></div>
      <div><dt>{t("Framework")}</dt><dd>{detail.engagement.mandate.accountingBasis.replaceAll("_", " ")}</dd></div>
      <div><dt>{t("Unit of account")}</dt><dd>{detail.engagement.mandate.unitOfAccount.replaceAll("_", " ")}{detail.engagement.mandate.securityRef ? ` (${detail.engagement.mandate.securityRef})` : ""}</dd></div>
      <div><dt>{t("Valuation date")}</dt><dd>{detail.engagement.mandate.valuationDate}</dd></div>
      <div><dt>{t("Information cutoff")}</dt><dd>{detail.engagement.mandate.informationCutoff}</dd></div>
    </dl>
  </section>

  <section class="panel pad">
    <h2>{t("Evidence")}</h2>
    <ol>{#each detail.sources as s (s.source.sourceId)}
      <li>
        <strong>{s.source.title}</strong> · {s.source.evidenceClass} · available {s.source.availableAsOf} ·
        <span class="tag {s.state.toLowerCase()}">{s.state === "UNVERIFIED" ? "Not verified" : s.state === "VERIFIED" ? "Verified" : "Rejected"}</span>
        {#if s.verifications[0]}<span class="muted"> by {s.verifications[0].createdBy}</span>{/if}
        {#if s.state === "UNVERIFIED" && data.access.canReview && s.createdBy !== me}
          <form method="POST" action="?/verify" use:enhance={submit} class="inline">
            <input type="hidden" name="engagementId" value={detail.engagement.engagementId} /><input type="hidden" name="sourceId" value={s.source.sourceId} />
            <label>{t("SHA-256 of the document you hold")}<input name="observedSha256" required pattern={"[a-fA-F0-9]{64}"} maxlength="64" /></label>
            <label>{t("What you checked")}<input name="note" required minlength="3" /></label>
            <button class="btn" disabled={busy}>{t("Record verification")}</button>
          </form>
        {/if}
      </li>
    {:else}<li>{t("No sources registered.")}</li>{/each}</ol>
  </section>

  <section class="panel pad">
    <h2>{t("Runs")}</h2>
    {#each detail.runs as r (r.runId)}
      {@const x = r.execution}
      <article class="run">
        <h3>{r.manifest.method.toUpperCase()} · {r.manifest.scenarioVersion} <span class="tag {r.state.toLowerCase()}">{STATE_LABEL[r.state]}</span></h3>
        <p class="muted">Prepared by {r.createdBy}{x ? ` · executed by ${x.createdBy}` : ""}{r.approval ? ` · approved by ${r.approval.createdBy}` : ""}</p>
        {#if x}
          <dl class="facts">
            <div><dt>{r.manifest.mandate.unitOfAccount === "operating_enterprise" ? "Equity value" : "Value"}</dt><dd class="big">{money(x.result.equityValue, cur)}</dd></div>
            <div><dt>{t("Enterprise value")}</dt><dd>{money(x.result.enterpriseValue, cur)}</dd></div>
            {#if x.result.perUnit}<div><dt>{t("Per unit")}</dt><dd>{money(x.result.perUnit, cur)}</dd></div>{/if}
            <div><dt>{t("Range")}</dt><dd>{money(x.result.range.low, cur)} to {money(x.result.range.high, cur)}<br /><span class="muted">{x.result.range.basis}</span></dd></div>
            {#if x.result.fairValue}<div><dt>{t("Fair value")}</dt><dd>{x.result.fairValue.level ? `Level ${x.result.fairValue.level}` : "No hierarchy"} · {x.result.fairValue.standard}</dd></div>{/if}
            {#if x.result.details.method === "dcf"}<div><dt>{t("Terminal share")}</dt><dd>{percent(x.result.details.terminalShare)}</dd></div>{/if}
          </dl>
          {#each x.result.warnings as w}<p class="warn">{w}</p>{/each}
          {#each x.result.fairValue?.blockers ?? [] as b}<p class="error">{b}</p>{/each}
          {#each r.reviews as rv (rv.reviewId)}<p class="muted">{rv.outcome === "accepted" ? "Accepted" : "Challenged"} by {rv.createdBy}: {rv.comments}</p>{/each}
          <p><a href="/valuations/report?engagement={detail.engagement.engagementId}&run={r.runId}">{t("Open report")}</a></p>
        {/if}
        {#if r.state === "PREPARED" && data.access.canRun}
          <form method="POST" action="?/execute" use:enhance={submit}>
            <input type="hidden" name="engagementId" value={detail.engagement.engagementId} /><input type="hidden" name="runId" value={r.runId} />
            <button class="btn primary" disabled={busy}>{t("Execute run")}</button>
          </form>
        {/if}
        {#if x && !r.approval && data.access.canReview && r.createdBy !== me && x.createdBy !== me}
          <form method="POST" action="?/review" use:enhance={submit} class="formgrid">
            <input type="hidden" name="engagementId" value={detail.engagement.engagementId} /><input type="hidden" name="runId" value={r.runId} />
            <input type="hidden" name="reviewId" value={data.reviewId} /><input type="hidden" name="resultHash" value={x.resultHash} />
            <label>{t("Review outcome")}<select name="outcome"><option value="accepted">{t("Accept the result")}</option><option value="challenged">{t("Challenge it")}</option></select></label>
            <label class="wide">{t("Review comments")}<textarea name="comments" required minlength="3"></textarea></label>
            <button class="btn" disabled={busy}>{t("Record review")}</button>
          </form>
        {/if}
        {#if r.state === "ACCEPTED" && data.access.canApprove && r.createdBy !== me && x?.createdBy !== me && data.reports[r.runId]}
          <form method="POST" action="?/approve" use:enhance={submit} class="formgrid">
            <input type="hidden" name="engagementId" value={detail.engagement.engagementId} /><input type="hidden" name="runId" value={r.runId} />
            <input type="hidden" name="resultHash" value={x?.resultHash} /><input type="hidden" name="reportHash" value={data.reports[r.runId]} />
            <label class="wide">{t("Approval statement")}<textarea name="statement" required minlength="3">Approved as the {detail.engagement.mandate.basis.replaceAll("_", " ")} of {detail.engagement.mandate.subjectCompany} at {detail.engagement.mandate.valuationDate}.</textarea></label>
            <button class="btn primary" disabled={busy}>{t("Approve and release")}</button>
          </form>
        {/if}
      </article>
    {:else}<p>{t("No runs prepared.")}</p>{/each}
  </section>

  {#if data.access.canPrepare}
    <section class="panel pad">
      <h2>{t("Register a source reference")}</h2>
      <p class="muted">{t("Keep the original in your controlled evidence store and record its SHA-256 fingerprint. A different person verifies it.")}</p>
      <form method="POST" action="?/source" use:enhance={submit} class="formgrid">
        <input type="hidden" name="engagementId" value={detail.engagement.engagementId} /><input type="hidden" name="sourceId" value={data.sourceId} />
        <label>{t("Title")}<input name="title" required maxlength="200" /></label>
        <label>{t("Document reference")}<input name="documentRef" required maxlength="1000" /></label>
        <label>{t("Page or passage")}<input name="sourceSpan" required minlength="3" /></label>
        <label>{t("Document SHA-256")}<input name="declaredSha256" required pattern={"[a-fA-F0-9]{64}"} maxlength="64" /></label>
        <label>{t("Evidence classification")}<select name="evidenceClass"><option value="F1">{t("Audited filing")}</option><option value="F2">{t("Unaudited filing")}</option><option value="F3">{t("Contract or management record")}</option><option value="F4">{t("Market data")}</option><option value="S1">{t("Illustrative synthetic")}</option><option value="X1">{t("Disputed or missing")}</option></select></label>
        <label>{t("Effective date")}<input type="date" name="effectiveDate" required /></label>
        <label>{t("Publication date")}<input type="date" name="publishedAt" required /></label>
        <label>{t("Available as of")}<input type="date" name="availableAsOf" max={detail.engagement.mandate.informationCutoff} required /></label>
        <button class="btn primary" disabled={busy}>{t("Save source reference")}</button>
      </form>
    </section>
    {#if detail.sources.some((s) => s.state !== "REJECTED")}
      <section class="panel pad"><h2>{t("Prepare a run")}</h2>
        <p class="muted">{t("One assumption per line. The template's figures are placeholders: replace each with a supported value and rationale. Number a source to link it (sources are numbered as listed under Evidence).")}</p>
        <form method="POST" action="?/prepare" use:enhance={submit} class="formgrid">
          <input type="hidden" name="engagementId" value={detail.engagement.engagementId} /><input type="hidden" name="runId" value={data.runId} />
          <input type="hidden" name="currency" value={cur} />
          {#each detail.sources as s (s.source.sourceId)}<input type="hidden" name="allSourceIds" value={s.source.sourceId} />{/each}
          <fieldset class="wide"><legend>{t("Source pack")}</legend>{#each detail.sources as s, n (s.source.sourceId)}{#if s.state !== "REJECTED"}<label class="check"><input type="checkbox" name="sourceIds" value={s.source.sourceId} checked />#{n + 1} {s.source.title}</label>{/if}{/each}</fieldset>
          <label>{t("Method")}<select name="method" value={method} onchange={(e) => pick((e.currentTarget as HTMLSelectElement).value as typeof method)}><option value="dcf">{t("Discounted cash flow")}</option><option value="comparables">{t("Trading comparables")}</option><option value="simulation">{t("Monte Carlo simulation")}</option></select></label>
          <label>{t("Scenario")}<input name="scenarioVersion" value="base-v1" required /></label>
          {#if method === "simulation"}<label>{t("Random seed")}<input name="seed" type="number" min="0" max="4294967295" value="20261115" required /></label>{/if}
          <label class="wide">{t("Assumptions")}<textarea name="assumptions" rows="12" class="mono" bind:value={assumptions}></textarea></label>
          <button class="btn primary" disabled={busy}>{t("Freeze inputs")}</button>
        </form>
      </section>
    {/if}
  {/if}
{/if}
{#if data.access.canPrepare}
<section class="panel pad">
  <h2>{t("New valuation mandate")}</h2>
  <form method="POST" action="?/create" use:enhance={submit} class="formgrid">
    <input type="hidden" name="engagementId" value={data.engagementId} />
    <label>{t("Company")}<input name="subjectCompany" required minlength="2" maxlength="200" /></label>
    <label>{t("Entity reference")}<input name="subjectEntityRef" required placeholder={t("company-code")} /></label>
    <label>{t("Purpose")}<select name="purpose"><option value="investment_decision">{t("Investment decision")}</option><option value="financial_reporting">{t("Financial reporting")}</option><option value="illustrative">{t("Illustrative study")}</option></select></label>
    <label>{t("Basis")}<select name="basis"><option value="investment_value">{t("Investment value")}</option><option value="market_value">{t("Market value")}</option><option value="fair_value">{t("Fair value")}</option></select></label>
    <label>{t("Accounting framework")}<select name="accountingBasis"><option value="IND_AS">{t("Ind AS")}</option><option value="AS_ICAI">{t("AS (ICAI)")}</option><option value="IFRS">{t("IFRS")}</option><option value="US_GAAP">{t("US GAAP")}</option><option value="UK_GAAP">{t("UK GAAP")}</option><option value="not_applicable">{t("Not applicable")}</option></select></label>
    <label>{t("Unit of account")}<select name="unitOfAccount"><option value="operating_enterprise">{t("Operating enterprise")}</option><option value="total_equity">{t("Total equity")}</option><option value="security">{t("Specific security")}</option></select></label>
    <label>{t("Security reference (if applicable)")}<input name="securityRef" /></label>
    <label>{t("Currency")}<input name="currency" value="INR" required pattern={"[A-Za-z]{3}"} maxlength="3" /></label>
    <label>{t("Valuation date")}<input type="date" name="valuationDate" value={data.today} required /></label>
    <label>{t("Information cutoff")}<input type="date" name="informationCutoff" value={data.today} required /></label>
    <label class="wide">{t("Intended use")}<textarea name="intendedUse" required minlength="3" maxlength="2000"></textarea></label>
    <button class="btn primary" disabled={busy}>{t("Create mandate")}</button>
  </form>
</section>
{/if}
<style>
  .pad{padding:1.4rem;margin:1rem 0}.formgrid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:1rem;margin-top:1rem}label{display:flex;flex-direction:column;gap:.4rem}.wide{grid-column:1/-1}input,select,textarea{width:100%}.check{flex-direction:row;align-items:center}.check input{width:auto}li{margin:.6rem 0}dt{color:var(--muted)}dd{margin-left:0}fieldset{min-width:0}
  .facts{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,12rem),1fr));gap:.8rem 1.2rem;margin:.8rem 0}.big{font-size:1.3rem;font-weight:600}
  .run{border-top:1px solid var(--line,#ddd);padding:1rem 0}.run:first-of-type{border-top:0}.inline{display:flex;flex-wrap:wrap;gap:.6rem;align-items:end;margin:.5rem 0}.inline label{flex:1 1 14rem}
  .tag{font-size:.8rem;padding:.1rem .5rem;border-radius:1rem;background:var(--surface-2,#eee)}.tag.verified,.tag.approved{background:var(--ok-bg,#e3f4e8)}.tag.rejected,.tag.challenged{background:var(--bad-bg,#fbe4e4)}
  .warn{color:var(--warn,#8a5a00)}.mono{font-family:ui-monospace,monospace;font-size:.85rem}
  @media(max-width:650px){.formgrid{grid-template-columns:minmax(0,1fr)}}
</style>
