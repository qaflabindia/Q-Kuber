<script lang="ts">
  import { useT } from "$lib/i18n";
  const t = useT();
  import { money, percent } from "$lib/valuation";
  let { data } = $props();
  const r = $derived(data.report);
  const m = $derived(r.engagement.mandate);
  const x = $derived(r.execution.result);
  const cur = $derived(m.currency);
</script>

<svelte:head><title>Valuation report · {m.subjectCompany}</title></svelte:head>
<article class="report">
  <p class="noprint"><a href="/valuations?engagement={r.engagement.engagementId}">{t("Back to the engagement")}</a> · <button class="btn" onclick={() => window.print()}>{t("Print")}</button></p>
  <header>
    <p class="eyebrow">Valuation report · {r.integrity === "approved" ? "Approved" : r.integrity === "unapproved" ? "Draft, not approved" : "Approval does not match this content"}</p>
    <h1>{m.subjectCompany}</h1>
    <p>{m.basis.replaceAll("_", " ")} of the {m.unitOfAccount.replaceAll("_", " ")}{m.securityRef ? ` (${m.securityRef})` : ""} at {m.valuationDate}, for {m.purpose.replaceAll("_", " ")}.</p>
  </header>
  {#if r.integrity === "approval_mismatch"}<p class="error" role="alert">{t("The recorded approval was given for different content. Do not rely on this report.")}</p>{/if}

  <section><h2>{t("Conclusion")}</h2>
    <dl class="facts">
      <div><dt>{t("Value")}</dt><dd class="big">{money(x.equityValue, cur)}</dd></div>
      <div><dt>{t("Enterprise value")}</dt><dd>{money(x.enterpriseValue, cur)}</dd></div>
      {#if x.perUnit}<div><dt>{t("Per unit")}</dt><dd>{money(x.perUnit, cur)}</dd></div>{/if}
      <div><dt>{t("Range")}</dt><dd>{money(x.range.low, cur)} to {money(x.range.high, cur)} ({x.range.basis})</dd></div>
    </dl>
    <p>{m.intendedUse}</p>
  </section>

  <section><h2>{t("Method")}</h2>
    <p>{r.execution.modelVersion} on {r.execution.engineVersion}. Information cutoff {m.informationCutoff}.</p>
    {#if x.details.method === "dcf"}
      <table><thead><tr><th>{t("Year")}</th><th>{t("Cash flow")}</th><th>{t("Rate")}</th><th>{t("Discount factor")}</th><th>{t("Present value")}</th></tr></thead>
        <tbody>{#each x.details.periods as p (p.period)}<tr><td>{p.period}</td><td>{money(p.cashFlow, cur)}</td><td>{percent(p.discountRate)}</td><td>{Number(p.discountFactor).toFixed(6)}</td><td>{money(p.presentValue, cur)}</td></tr>{/each}</tbody></table>
      <p>Terminal value ({x.details.terminalMethod.replaceAll("_", " ")}) {money(x.details.terminalValue, cur)}, present value {money(x.details.presentValueOfTerminal, cur)}: {percent(x.details.terminalShare)} of operating value{x.details.midYear ? "; mid-year convention" : ""}.</p>
      <h3>{t("Sensitivity of equity value")}</h3>
      <table><thead><tr><th>{t("Discount rate shift")}</th><th>{x.details.sensitivityAxis === "terminal_growth" ? "Growth shift" : "Multiple shift"}</th><th>{t("Equity value")}</th></tr></thead>
        <tbody>{#each x.details.sensitivity as c, i (i)}<tr><td>{percent(c.discountShift)}</td><td>{x.details.sensitivityAxis === "terminal_growth" ? percent(c.secondShift) : `${Number(c.secondShift).toFixed(1)}x`}</td><td>{c.equityValue ? money(c.equityValue, cur) : "Not defined"}</td></tr>{/each}</tbody></table>
    {:else if x.details.method === "comparables"}
      <table><thead><tr><th>{t("Peer")}</th><th>{t("Multiple")}</th></tr></thead><tbody>{#each x.details.peers as p (p.id)}<tr><td>{p.id}</td><td>{Number(p.multiple).toFixed(2)}x</td></tr>{/each}</tbody></table>
      <p>{x.details.multipleBasis} multiples: lower quartile {Number(x.details.lowerQuartile).toFixed(2)}x, median {Number(x.details.median).toFixed(2)}x, upper quartile {Number(x.details.upperQuartile).toFixed(2)}x, applied to {money(x.details.subjectMetric, cur)}. Control premium {percent(x.details.controlPremium)}, marketability discount {percent(x.details.discountForLackOfMarketability)}.</p>
    {:else}
      <p>{x.details.iterations} draws ({x.details.rejectedDraws} redrawn). Mean {money(x.details.mean, cur)}, standard deviation {money(x.details.standardDeviation, cur)}; 5th, 50th and 95th percentiles {money(x.details.p5, cur)}, {money(x.details.p50, cur)}, {money(x.details.p95, cur)}. Deterministic DCF {money(x.details.deterministicEquityValue, cur)}.</p>
    {/if}
  </section>

  <section><h2>{t("Assumptions")}</h2>
    <table><thead><tr><th>{t("Input")}</th><th>{t("Value")}</th><th>{t("Evidence")}</th><th>{t("Rationale")}</th></tr></thead>
      <tbody>{#each r.run.manifest.assumptions as a (a.key)}<tr><td>{a.key}</td><td>{a.unit === "currency_units" ? `${a.currency} ${a.value}` : a.value}</td><td>{a.evidenceClass}</td><td>{a.rationale}</td></tr>{/each}</tbody></table>
  </section>

  {#if x.fairValue}
    <section><h2>{t("Fair value measurement")}</h2>
      <p>{x.fairValue.standard}. {x.fairValue.hierarchyCategory}. {x.fairValue.technique}.</p>
      {#if x.fairValue.unobservableInputs.length}<p>Significant unobservable inputs: {x.fairValue.unobservableInputs.join(", ")}.</p>{/if}
      <ul>{#each x.fairValue.disclosures as d, i (i)}<li><strong>{d.reference}</strong> {d.requirement}: {d.status === "provided" ? "provided in this report" : "to be completed by the preparer"}</li>{/each}</ul>
      {#each x.fairValue.blockers as b}<p class="error">{b}</p>{/each}
    </section>
  {/if}
  {#if x.warnings.length}<section><h2>{t("Matters for attention")}</h2><ul>{#each x.warnings as w}<li>{w}</li>{/each}</ul></section>{/if}

  <section><h2>{t("Evidence")}</h2>
    <ul>{#each r.sources as s (s.source.sourceId)}<li>{s.source.title} ({s.source.evidenceClass}), {s.source.documentRef}, {s.source.sourceSpan}: {s.state === "VERIFIED" ? `verified by ${s.verifications[0]?.createdBy}` : s.state === "REJECTED" ? "rejected" : "not verified"}</li>{/each}</ul>
  </section>

  <section><h2>{t("Review and approval")}</h2>
    <ul>
      <li>Prepared by {r.run.createdBy} on {r.run.createdAt.slice(0, 10)}; executed by {r.execution.createdBy} on {r.execution.createdAt.slice(0, 10)}.</li>
      {#each r.reviews as v (v.reviewId)}<li>{v.outcome === "accepted" ? "Accepted" : "Challenged"} by {v.createdBy} on {v.createdAt.slice(0, 10)}: {v.comments}</li>{/each}
      {#if r.approval}<li>Approved by {r.approval.createdBy} on {r.approval.createdAt.slice(0, 10)}: {r.approval.statement}</li>{/if}
    </ul>
    <p class="muted hashes">Input {r.run.inputHash}<br />Result {r.execution.resultHash}<br />Report {r.reportHash}</p>
  </section>
</article>
<style>
  .report{max-width:60rem;margin:0 auto;padding:1rem}section{margin:1.6rem 0}.facts{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,12rem),1fr));gap:.8rem 1.2rem}
  dt{color:var(--muted)}dd{margin-left:0}.big{font-size:1.4rem;font-weight:600}table{width:100%;border-collapse:collapse;display:block;overflow-x:auto}th,td{text-align:left;padding:.35rem .6rem;border-bottom:1px solid var(--line,#ddd)}
  .hashes{font-family:ui-monospace,monospace;font-size:.75rem;overflow-wrap:anywhere}@media print{.noprint{display:none}}
</style>
