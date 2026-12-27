<script lang="ts">
  import { useT } from "$lib/i18n";
  const t = useT();
  import { enhance } from "$app/forms";
  import { date } from "$lib/format";
  import { seatsFree } from "@kuber/contracts/organisation";
  import { LICENCE_STATE_LABEL, LICENCE_STATE_TONE, licenceDaysLeft, licenceNotice, licenceState } from "$lib/licence";

  let { data, form } = $props();
  const today = new Date().toISOString().slice(0, 10);
  const l = $derived(data.licence);
  const lstate = $derived(licenceState(l, today));
  const notice = $derived(licenceNotice(l, today));
  const left = $derived(licenceDaysLeft(l, today));
  type F = { action?: string; ok?: boolean; message?: string; key?: string; inspection?: { verified: boolean; problem: string | null;
    licence: { tenant: string; seats: number | null; plan: string; validUntil: string | null; graceDays: number; issuedAt: string; issuer: string; features?: string[] } } };
  const f = $derived(form as F | null | undefined);
  let busy = $state(false);
</script>

<svelte:head><title>{t("Licence and seats · Q-Kuber")}</title></svelte:head>

<header class="top">
  <p class="eyebrow">{t("Administration")}</p>
  <h1>{t("Licence and seats")}</h1>
  <nav aria-label={t("Workspace settings")}><a href="/settings">{t("Administration overview")}</a> · <a href="/settings/members">{t("Members and access")}</a> · <a href="/settings/organisation">{t("Organisation settings")}</a> · <a href="/subscribe">{t("Subscribe to Premium")}</a></nav>
  <p class="muted">{t("Q-Kuber is licensed by the number of people who work in it. Each person in an internal role takes a seat; customers, suppliers, investors, guests and agents do not.")}</p>
</header>

{#if notice}<p class="banner small {notice.tone}" role="status">{notice.text}</p>{/if}

<section class="panel block" aria-labelledby="now-h">
  <div class="panel-head"><h2 id="now-h">{t("Licence in force")}</h2><span class="pill {LICENCE_STATE_TONE[lstate]}">{LICENCE_STATE_LABEL[lstate]}</span></div>
  <div class="panel-body">
    <div class="status-grid">
      <div class="status-item"><span class="label">{t("Seats")}</span><span class="value">{l.seats ?? "No limit"}</span></div>
      <div class="status-item"><span class="label">{t("In use")}</span><span class="value">{l.used}</span></div>
      <div class="status-item"><span class="label">{t("Held by open invitations")}</span><span class="value">{l.reserved}</span></div>
      <div class="status-item"><span class="label">{t("Free")}</span><span class="value">{seatsFree(l) ?? "—"}</span></div>
      <div class="status-item"><span class="label">{t("Premium features")}</span><span class="value">{l.features?.includes("valuation") ? "Valuation & Risk" : "None"}</span></div>
      <div class="status-item"><span class="label">{t("Plan")}</span><span class="value">{l.plan ?? "—"}</span></div>
      <div class="status-item"><span class="label">{t("Valid until")}</span><span class="value">{l.validUntil ?? "No end date"}{left !== null && left >= 0 ? ` (${left} days)` : ""}</span></div>
      <div class="status-item"><span class="label">{t("Renewal window")}</span><span class="value">{l.graceDays ?? 0} days</span></div>
      <div class="status-item"><span class="label">{t("Source")}</span><span class="value">{l.source === "key" ? "Signed licence key" : l.source === "operator" ? "Set by your Q-Kuber provider" : "—"}</span></div>
    </div>
    {#if l.seats !== null}
      <div class="meter" role="img" aria-label="{l.used + l.reserved} of {l.seats} seats taken or held">
        <span class="used" style="width: {Math.min(100, (l.used / l.seats) * 100)}%"></span><span class="held" style="width: {Math.min(100, (l.reserved / l.seats) * 100)}%"></span>
      </div>
    {/if}
    <p class="faint small">{t("When a licence ends, new seats stay open for its renewal window. After that nobody new can be added, but existing records stay readable. Premium preparation stops after the renewal window.")}</p>
  </div>
</section>

{#if data.canApply}
  <section class="panel block" aria-labelledby="key-h">
    <div class="panel-head"><h2 id="key-h">{t("Apply a licence key")}</h2></div>
    <div class="panel-body">
      <p class="small muted">{t("Paste the key your Q-Kuber provider sent. Q-Kuber checks the provider's signature, that it is for this workspace and that it is newer than the licence in force, then shows you what it contains before you apply it.")}</p>
      <form method="POST" action="?/inspect" class="key-form" use:enhance={() => { busy = true; return async ({ update }) => { busy = false; await update({ reset: false }); }; }}>
        <label for="lic-key">{t("Licence key")}</label>
        <textarea id="lic-key" name="key" rows="4" required spellcheck="false" placeholder={t("KUBER-LIC-1.…")}>{f?.key ?? ""}</textarea>
        <div><button class="btn" disabled={busy}>{t("Check key")}</button></div>
      </form>
      {#if f?.action === "inspect" && f.inspection}
        <div class="inspection" class:bad={!f.inspection.verified}>
          <p><strong>{f.inspection.verified ? "Signed by your Q-Kuber provider, for this workspace." : `This key cannot be applied: ${f.inspection.problem}`}</strong></p>
          <p class="small">{f.inspection.licence.seats ?? "Unlimited"} seats · {f.inspection.licence.plan} · {f.inspection.licence.validUntil ? `until ${f.inspection.licence.validUntil}` : "no end date"} · {f.inspection.licence.graceDays}-day renewal window · issued {date(f.inspection.licence.issuedAt)} by {f.inspection.licence.issuer}</p>
          <p class="small">Premium features: {f.inspection.licence.features?.join(", ") || "None"}</p>
          {#if f.inspection.verified}
            <form method="POST" action="?/apply" use:enhance><input type="hidden" name="key" value={f.key} /><button class="btn primary">{t("Apply this licence")}</button></form>
          {/if}
        </div>
      {/if}
      {#if f?.message && (f.action === "inspect" || f.action === "apply")}<p class="small banner" class:clay={!f.ok} role={f.ok ? "status" : "alert"}>{f.message}</p>{/if}
    </div>
  </section>
{/if}

<section class="panel block" aria-labelledby="hist-h">
  <div class="panel-head"><h2 id="hist-h">{t("History")}</h2><span class="faint small">{t("Recorded in the workspace's identity audit stream")}</span></div>
  <div class="panel-body">
    {#if !data.history.length}<p class="small muted">{t("No licence has been recorded for this workspace.")}</p>
    {:else}
      <div class="table-scroll"><table>
        <thead><tr><th>{t("When")}</th><th>{t("Seats")}</th><th>{t("Plan")}</th><th>{t("Valid until")}</th><th>{t("Source")}</th><th>{t("By")}</th></tr></thead>
        <tbody>{#each data.history as h (h.at)}<tr>
          <td>{date(h.at)}</td><td>{h.seats ?? "No limit"}</td><td>{h.plan ?? "—"}</td><td>{h.validUntil ?? "—"}{h.graceDays ? ` (+${h.graceDays}d)` : ""}</td>
          <td>{h.source === "key" ? "Licence key" : "Provider"}{h.reason ? ` · ${h.reason}` : ""}</td><td>{h.operator ?? h.by}</td>
        </tr>{/each}</tbody>
      </table></div>
    {/if}
  </div>
</section>

<style>
  .top { margin-bottom: 18px; } .top h1 { margin: 4px 0 6px; } .top p { margin: 0; }
  .block { margin-bottom: 18px; }
  .status-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 12px; margin-bottom: 14px; }
  .status-item { display: flex; flex-direction: column; gap: 4px; }
  .status-item .label { font-size: 11px; font-weight: 700; letter-spacing: 0.04em; text-transform: uppercase; color: var(--text-3); }
  .meter { display: flex; height: 8px; border-radius: 999px; background: var(--ink-3); overflow: hidden; margin-bottom: 12px; }
  .meter .used { background: var(--sage); } .meter .held { background: var(--brass); }
  .banner { padding: 10px 14px; border-radius: var(--r-md); border: 1px solid var(--line); margin: 0 0 16px; }
  .banner.brass { background: var(--brass-wash); color: var(--brass-2); } .banner.clay { background: var(--clay-wash); color: var(--clay); }
  .key-form { display: grid; gap: 8px; max-width: 720px; }
  .key-form textarea { font-family: var(--mono, monospace); font-size: 12px; padding: 9px 11px; border: 1px solid var(--line); border-radius: var(--r-sm); background: var(--ink-0); color: var(--text); overflow-wrap: anywhere; }
  .inspection { margin-top: 14px; padding: 12px 14px; border-radius: var(--r-md); border: 1px solid rgb(var(--sage-rgb) / 0.35); background: var(--sage-wash); }
  .inspection.bad { border-color: rgb(var(--clay-rgb) / 0.35); background: var(--clay-wash); }
  .inspection p { margin: 0 0 8px; }
  .table-scroll { overflow-x: auto; } table { width: 100%; border-collapse: collapse; font-size: 13px; }
  th, td { text-align: left; padding: 9px 10px; border-bottom: 1px solid var(--line-soft); } th { font-size: 11px; text-transform: uppercase; letter-spacing: 0.04em; color: var(--text-3); }
</style>
