<script lang="ts">
  import { useT } from "$lib/i18n";
  const t = useT();
  import { enhance } from "$app/forms";
  import { confirmWithPasskey } from "$lib/stepup";
  import { LICENCE_STATE_LABEL, LICENCE_STATE_TONE, licenceState } from "$lib/licence";

  let { data, form } = $props();
  const today = new Date().toISOString().slice(0, 10);
  let editing = $state<string | null>(null), error = $state(""), filter = $state("");
  const f = $derived(form as { target?: string; ok?: boolean; message?: string } | null | undefined);
  const shown = $derived(data.workspaces.filter((w) => `${w.tenant} ${w.name ?? ""} ${w.licence.plan ?? ""}`.toLowerCase().includes(filter.toLowerCase())));
  const totals = $derived({
    workspaces: data.workspaces.length,
    seats: data.workspaces.reduce((n, w) => n + (w.licence.seats ?? 0), 0),
    used: data.workspaces.reduce((n, w) => n + w.licence.used, 0),
    attention: data.workspaces.filter((w) => ["expiring", "grace", "expired"].includes(licenceState(w.licence, today))).length,
  });
</script>

<svelte:head><title>{t("Platform console · Q-Kuber")}</title></svelte:head>

<header class="top">
  <p class="eyebrow">{t("Platform operator")}</p>
  <h1>{t("Platform console")}</h1>
  <p class="muted">{t("Every workspace on this Q-Kuber deployment, its licence and its seat use. You set licences for other workspaces here; your own workspace's licence is set by the provider. Changes need a reason and your passkey, and are recorded in that workspace's audit stream.")}</p>
</header>

<section class="tiles">
  <div class="panel tile"><span class="label">{t("Workspaces")}</span><strong>{totals.workspaces}</strong></div>
  <div class="panel tile"><span class="label">{t("Licensed seats")}</span><strong>{totals.seats}</strong></div>
  <div class="panel tile"><span class="label">{t("Seats in use")}</span><strong>{totals.used}</strong></div>
  <div class="panel tile"><span class="label">{t("Licences needing renewal")}</span><strong>{totals.attention}</strong></div>
</section>

{#if error}<p class="small banner clay" role="alert">{error}</p>{/if}
{#if f?.message}<p class="small banner" class:clay={!f.ok} class:sage={f.ok} role={f.ok ? "status" : "alert"}>{f.message}</p>{/if}

<section class="panel block">
  <div class="panel-head"><h2>{t("Workspaces")}</h2><input class="search" type="search" placeholder={t("Filter")} aria-label={t("Filter workspaces")} bind:value={filter} /></div>
  <div class="panel-body table-scroll">
    <table>
      <thead><tr><th>{t("Workspace")}</th><th>{t("Licence")}</th><th>{t("Seats")}</th><th>{t("Plan")}</th><th>{t("Valid until")}</th><th></th></tr></thead>
      <tbody>
        {#each shown as w (w.tenant)}
          {@const st = licenceState(w.licence, today)}
          <tr>
            <td><strong>{w.tenant}</strong>{#if w.name}<br /><span class="faint small">{w.name}</span>{/if}{#if w.tenant === data.own}<br /><span class="faint small">{t("Your workspace")}</span>{/if}</td>
            <td><span class="pill {LICENCE_STATE_TONE[st]}">{LICENCE_STATE_LABEL[st]}</span></td>
            <td>{w.licence.used}{w.licence.reserved ? ` + ${w.licence.reserved} invited` : ""} / {w.licence.seats ?? "∞"}</td>
            <td>{w.licence.plan ?? "—"}</td>
            <td>{w.licence.validUntil ?? "—"}{w.licence.graceDays ? ` (+${w.licence.graceDays}d)` : ""}</td>
            <td>{#if w.tenant !== data.own}<button class="btn sm" onclick={() => (editing = editing === w.tenant ? null : w.tenant)}>{editing === w.tenant ? "Close" : "Change licence"}</button>{/if}</td>
          </tr>
          {#if editing === w.tenant}
            <tr class="edit"><td colspan="6">
              <form method="POST" action="?/setLicence" class="fields" use:enhance={async ({ cancel }) => {
                const message = await confirmWithPasskey();
                if (message) { error = message; cancel(); return; }
                error = "";
                return async ({ update, result }) => { await update(); if (result.type === "success") editing = null; };
              }}>
                <input type="hidden" name="tenant" value={w.tenant} />
                <label>{t("Seats")} <input name="seats" type="number" min="1" step="1" value={w.licence.seats ?? ""} placeholder={t("No limit")} /></label>
                <label>{t("Plan")} <input name="plan" maxlength="40" value={w.licence.plan ?? ""} /></label>
                <label>{t("Valid until")} <input name="validUntil" type="date" value={w.licence.validUntil ?? ""} /></label>
                <label>{t("Renewal window (days)")} <input name="graceDays" type="number" min="0" max="90" value={w.licence.graceDays ?? 0} /></label>
                <label class="wide">{t("Reason")} <input name="reason" required minlength="3" maxlength="500" placeholder={t("Order or contract reference")} /></label>
                <div class="wide"><button class="btn primary">{t("Confirm with passkey and save")}</button></div>
              </form>
            </td></tr>
          {/if}
        {/each}
      </tbody>
    </table>
  </div>
</section>

<style>
  .top { margin-bottom: 18px; } .top h1 { margin: 4px 0 6px; } .top p { margin: 0; }
  .tiles { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 12px; margin-bottom: 18px; }
  .tile { padding: 14px 18px; display: grid; gap: 4px; } .tile strong { font-size: 22px; }
  .label { font-size: 11px; font-weight: 700; letter-spacing: 0.04em; text-transform: uppercase; color: var(--text-3); }
  .banner { padding: 10px 14px; border-radius: var(--r-md); border: 1px solid var(--line); margin: 0 0 16px; }
  .banner.clay { background: var(--clay-wash); color: var(--clay); } .banner.sage { background: var(--sage-wash); color: var(--sage); }
  .search { padding: 6px 10px; border: 1px solid var(--line); border-radius: var(--r-sm); background: var(--ink-0); color: var(--text); max-width: 220px; }
  .table-scroll { overflow-x: auto; } table { width: 100%; border-collapse: collapse; font-size: 13px; min-width: 640px; }
  th, td { text-align: left; padding: 10px; border-bottom: 1px solid var(--line-soft); vertical-align: top; } th { font-size: 11px; text-transform: uppercase; letter-spacing: 0.04em; color: var(--text-3); }
  .fields { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 12px; padding: 6px 0; }
  .fields label { display: grid; gap: 5px; font-size: 12.5px; font-weight: 600; color: var(--text-2); }
  .fields input { padding: 8px 10px; border: 1px solid var(--line); border-radius: var(--r-sm); background: var(--ink-0); color: var(--text); font: inherit; }
  .wide { grid-column: 1 / -1; }
</style>
