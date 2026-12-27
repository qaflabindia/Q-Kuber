<script lang="ts">
  import { useT } from "$lib/i18n";
  const t = useT();
  import { enhance } from "$app/forms";
  import { invalidate } from "$app/navigation";

  let { data, form } = $props();
  let check = $state(true);
  let busy = $state(false);
  const job = $derived(data.job);
  const running = $derived(job?.state === "running");
  const nameOf = (code: string) => data.languages.find((l) => l.code === code)?.name ?? code;
  const percent = (n: number) => (data.total ? (100 * n) / data.total : 0);
  const estimate = (missing: number) => Math.ceil((missing * (check ? data.tokensPerWord.checked : data.tokensPerWord.unchecked)) / 1000) * 1000;
  const STATE: Record<string, string> = { running: "Running", done: "Finished", stopped: "Stopped", failed: "Failed" };

  // While a run is on, the figures are read again every few seconds.
  $effect(() => {
    if (!running) return;
    const timer = setInterval(() => invalidate("kuber:languages"), 4000);
    return () => clearInterval(timer);
  });
  const submit = () => { busy = true; return async ({ update }: { update: () => Promise<void> }) => { await update(); busy = false; }; };
</script>

<svelte:head><title>{t("Interface languages · Q-Kuber")}</title></svelte:head>

<header class="top">
  <p class="eyebrow">{t("Deployment operator")}</p>
  <h1>{t("Interface languages")}</h1>
  <p class="muted">{t("Every workspace on this deployment shares these words. Seeding a language translates only the words it is missing, with Sarvam, on your workspace's Sarvam key. Only interface text is sent, never a workspace's data. A word with no translation shows in English.")}</p>
</header>

{#if form?.message}<p class="small banner clay" role="alert">{form.message}</p>{/if}
{#if !data.keyStored}<p class="small banner clay" role="alert">{t("No Sarvam key is stored for this workspace. Add one in Settings, Admin settings, Keys before seeding.")}</p>{/if}

{#if job}
  <section class="panel block">
    <div class="panel-head">
      <h2>{nameOf(job.lang)} · {t(STATE[job.state])}</h2>
      {#if running}<form method="POST" action="?/stop" use:enhance={submit}><button class="btn sm" disabled={busy}>{t("Stop")}</button></form>{/if}
    </div>
    <div class="panel-body">
      <progress max={Math.max(job.total, 1)} value={job.done} aria-label={t("Seeding progress")}></progress>
      <p class="small" role="status">
        {job.done} / {job.total} {t("words processed")} · {job.stored} {t("stored")} · {job.held} {t("kept in English")}{job.failed ? ` · ${job.failed} failed` : ""} · {job.tokens.toLocaleString("en-IN")} {t("tokens")}
      </p>
      {#if job.message}<p class="small clay-text">{job.message}</p>{/if}
    </div>
  </section>
{/if}

<section class="panel block">
  <div class="panel-head"><h2>{t("Coverage")}</h2><span class="faint small">{data.total} {t("words")}</span></div>
  <div class="panel-body">
    <label class="check"><input type="checkbox" bind:checked={check} /> <span>{t("Check the meaning before storing")}<small class="faint">{t("A second pass translates each word back and compares it. It costs about three times the tokens, and words that fail stay in English.")}</small></span></label>
    <div class="table-scroll">
      <table>
        <thead><tr><th>{t("Language")}</th><th>{t("Coverage")}</th><th>{t("Not translated")}</th><th>{t("Estimated tokens")}</th><th></th></tr></thead>
        <tbody>
          {#each data.languages as l (l.code)}
            <tr>
              <td><strong>{l.name}</strong></td>
              <td><span class="bar" aria-hidden="true"><span style="width: {percent(l.translated)}%"></span></span> {percent(l.translated).toFixed(1)}%</td>
              <td>{l.missing}</td>
              <td>{l.missing ? estimate(l.missing).toLocaleString("en-IN") : "—"}</td>
              <td>
                <form method="POST" action="?/seed" use:enhance={submit}>
                  <input type="hidden" name="lang" value={l.code} />
                  <input type="hidden" name="check" value={check ? "on" : "off"} />
                  <button class="btn sm" disabled={busy || running || !l.missing || !data.keyStored}>{t("Seed translations")}</button>
                </form>
              </td>
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
  </div>
</section>

<style>
  .top { margin-bottom: 18px; } .top h1 { margin: 4px 0 6px; } .top p { margin: 0; max-width: 70ch; }
  .block { margin-bottom: 18px; }
  .banner { padding: 10px 14px; border-radius: var(--r-md); border: 1px solid var(--line); margin: 0 0 16px; }
  .banner.clay { background: var(--clay-wash); color: var(--clay); } .clay-text { color: var(--clay); }
  progress { width: 100%; height: 8px; accent-color: var(--brass); }
  .check { display: flex; gap: 10px; align-items: flex-start; margin: 0 0 12px; font-weight: 600; }
  .check small { display: block; font-weight: 400; }
  .table-scroll { overflow-x: auto; } table { width: 100%; border-collapse: collapse; font-size: 13px; min-width: 560px; }
  th, td { text-align: left; padding: 10px; border-bottom: 1px solid var(--line-soft); vertical-align: middle; } th { font-size: 11px; text-transform: uppercase; letter-spacing: 0.04em; color: var(--text-3); }
  .bar { display: inline-block; width: 110px; height: 8px; border-radius: 999px; background: var(--ink-3); overflow: hidden; margin-right: 8px; vertical-align: middle; }
  .bar span { display: block; height: 100%; background: var(--sage); }
</style>
