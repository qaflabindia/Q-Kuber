<script lang="ts">
  import { useT } from "$lib/i18n";
  import { ALGORITHMS, FEATURES, GLOSSARY, STATUS_LABEL } from "$lib/quantum-help";
  const t = useT();
</script>

<svelte:head><title>{t("Quantum: getting started and documentation · Q-Kuber")}</title></svelte:head>

<div class="quantum">
  <a href="/help">{t("← Help centre")}</a>
  <h1>{t("Quantum (Premium)")}</h1>
  <p class="lede">{t("Q-Kuber turns a hard choice, such as which bills to pay this week, into a form that classical and quantum engines can both solve. Classical engines give the answer you can use. Quantum engines are there to compare.")}</p>
  <p class="note" role="note">{t("The payment run works today. Most other features are still being built; each one says where it stands.")} <a href="/features/quantum" data-sveltekit-reload>{t("See it in 3D")}</a></p>

  <div class="columns">
    <section aria-labelledby="q-start">
      <h2 id="q-start">{t("Getting started")}</h2>
      <ol>
        <li><strong>{t("Turn on Premium.")}</strong> {t("Quantum is a Premium feature.")} <a href="/settings/licence">{t("See your plan")}</a></li>
        <li><strong>{t("Keep the books current.")}</strong> {t("Record open bills with due dates and mark your MSME suppliers. Set a minimum cash amount.")} <a href="/payables">{t("Payables")}</a></li>
        <li><strong>{t("Plan the payment run.")}</strong> {t("Choose the bank account and date; Q-Kuber shows what to pay and what waits.")} <a href="/quantum">{t("Payment run")}</a></li>
        <li><strong>{t("Read the comparison.")}</strong> {t("The suggestion is shown beside the current rule, including when it is no better.")}</li>
        <li><strong>{t("Approve.")}</strong> {t("The suggestion becomes a draft payment batch. Another person approves it, as today. An engine never posts or pays.")}</li>
      </ol>
      <h3>{t("Before anything leaves your workspace")}</h3>
      <p>{t("An outside provider is used only if you say yes, or have chosen Auto. Only numbered items and rounded amounts are sent: no names, GSTINs, bank details or document numbers.")}</p>
    </section>

    <section aria-labelledby="q-docs">
      <h2 id="q-docs">{t("Documentation")}</h2>

      <h3>{t("What to expect")}</h3>
      <ul>
        <li>{t("No quantum computer is better than a good classical method for these problems today.")}</li>
        <li>{t("A quantum computer does not speed up large volumes of transactions.")}</li>
        <li>{t("Every result is an estimate. A separate exact check in paise rejects any answer that breaks a rule.")}</li>
        <li>{t("A quantum simulator runs on an ordinary computer. It is not a quantum computer.")}</li>
      </ul>

      <h3>{t("Features")}</h3>
      {#each FEATURES as f}
        <details>
          <summary>{t(f.name)} <span class="status">{t(STATUS_LABEL[f.status])}</span></summary>
          <p>{t(f.what)}</p>
          <p><strong>{t("Limit")}:</strong> {t(f.limit)}</p>
        </details>
      {/each}

      <h3>{t("Algorithms")}</h3>
      <div class="scroll">
        <table>
          <thead><tr><th scope="col">{t("Algorithm")}</th><th scope="col">{t("Use in Q-Kuber")}</th><th scope="col">{t("Hardware it needs")}</th></tr></thead>
          <tbody>{#each ALGORITHMS as a}<tr><th scope="row">{a.name}</th><td>{t(a.use)}</td><td>{t(a.hardware)}</td></tr>{/each}</tbody>
        </table>
      </div>

      <h3>{t("Words used here")}</h3>
      <dl>{#each GLOSSARY as g}<dt>{t(g.term)}</dt><dd>{t(g.def)}</dd>{/each}</dl>
    </section>
  </div>
</div>

<style>
  .quantum { max-width: 1120px; margin: 0 auto; padding: 32px 24px; }
  h1 { margin: 24px 0 12px; }
  h3 { margin: 24px 0 8px; }
  p, li, dd { color: var(--text-2); line-height: 1.6; }
  .note { padding: 12px 16px; border: 1px solid var(--line); border-radius: 12px; background: var(--brass-wash); }
  .columns { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 32px; margin-top: 24px; align-items: start; }
  @media (max-width: 860px) { .columns { grid-template-columns: minmax(0, 1fr); } }
  section { min-width: 0; padding: 24px; border: 1px solid var(--line); border-radius: 16px; background: var(--ink-1); }
  details { border-bottom: 1px solid var(--line); padding: 10px 0; }
  summary { cursor: pointer; }
  .status { margin-left: 8px; font-size: 0.8em; color: var(--text-2); border: 1px solid var(--line); border-radius: 999px; padding: 1px 8px; }
  .scroll { overflow-x: auto; }
  table { width: 100%; border-collapse: collapse; font-size: 0.92em; }
  th, td { text-align: left; vertical-align: top; padding: 8px; border-bottom: 1px solid var(--line); }
  dt { font-weight: 600; margin-top: 12px; }
  dd { margin: 2px 0 0; }
</style>
