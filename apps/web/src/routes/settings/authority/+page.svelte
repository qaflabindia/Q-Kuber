<script lang="ts">
  import { forBook, inr } from "$lib/currency.svelte";
  import { useT } from "$lib/i18n";
  const t = useT();
  import { enhance } from "$app/forms";
  import type { SubmitFunction } from "@sveltejs/kit";
  import Icon from "$lib/components/Icon.svelte";
  import { confirmWithPasskey } from "$lib/stepup";
  import { date } from "$lib/format";

  let { data, form } = $props();

  const ACTION_LABEL: Record<string, string> = { "plan.approve": "Approving vouchers and payments", "plan.approve.period": "Approving period operations (close, reopen)" };
  const ROLE_LABEL: Record<string, string> = { superuser: "Superuser", controller: "Controller", treasurer: "Treasurer", approver: "Approver (legacy)" };
  const limit = (p: string | null | undefined) => (p === null ? "No limit" : p === undefined ? "None" : inr(p));
  const nameOf = (principal: string) => data.people.find((p) => p.principal === principal)?.displayName ?? principal.replace(/^[a-z_]+:/, "");
  const today = new Date().toISOString().slice(0, 10);

  let busy = $state<string | null>(null);
  let passkeyProblem = $state<{ form: string; text: string } | null>(null);
  /** Forms that change authority confirm with the passkey first; every form keeps its inputs on failure. */
  const submitFor = (name: string, passkey = false): SubmitFunction => async ({ cancel }) => {
    passkeyProblem = null;
    if (passkey) {
      const problem = await confirmWithPasskey();
      if (problem) { passkeyProblem = { form: name, text: problem }; cancel(); return; }
    }
    busy = name;
    return async ({ result, update }) => { busy = null; await update({ reset: result.type === "success" }); };
  };
  const note = (name: string) => (form?.form === name ? form : null);
  const roleBand = (action: string, role: string, book: string | null) => data.matrix?.bands.find((b) => b.action === action && b.role === role && b.book === book);
  /** Limits saved here do nothing while the switch is off: say so, instead of leaving a table that looks like it is working. */
  const savedWhileOff = $derived(!!data.matrix && !data.matrix.enabled && data.matrix.bands.length > 0);
  /** What binds a role at workspace level today: its saved limit, else the policy default; "—" when no rule names it. */
  const inForce = (action: string, role: string) => {
    const saved = roleBand(action, role, null);
    const v = saved ? saved.maxPaise : data.matrix?.defaults[action]?.[role];
    return v === undefined ? "—" : limit(v);
  };
</script>

<svelte:head><title>{t("Approval limits · Q-Kuber")}</title></svelte:head>

<header class="top">
  <p class="eyebrow">{t("Users & access")}</p>
  <h1>{t("Approval limits")}</h1>
  <p class="muted">{t("Who may approve, up to how much, and in which book. Limits, delegations and conflicts are checked again when an approved plan runs, so a change here also stops approvals already given that no longer hold.")}</p>
</header>

{#snippet status(name: string)}
  {@const n = note(name)}
  {#if n}<p class="small" class:error={!n.ok} role={n.ok ? "status" : "alert"}>{n.message}</p>{/if}
  {#if passkeyProblem?.form === name}<p class="small error" role="alert">{passkeyProblem.text}</p>{/if}
{/snippet}

{#if data.matrix}
  <section class="panel block" aria-labelledby="lim-h">
    <div class="panel-head"><h2 id="lim-h">{t("Approval limits")}</h2><span class="pill" class:clay={!data.matrix.enabled}>{data.matrix.enabled ? "On" : "Off"}</span></div>
    <div class="panel-body">
      <p class="muted small">{data.matrix.enabled ? "Each approval is measured against the approver's limit for that book. A book's own limit wins over the workspace limit, which wins over the policy default." : "Roles alone decide who approves; amounts are not checked, so anyone whose role may approve can approve any amount. Switch limits on for the limits below to apply."} Defaults come from {data.matrix.source}.</p>
      {#if savedWhileOff}
        <p class="small error" role="alert">{t("You have saved limits, but limits are off, so none of them is applied yet.")}{#if data.canManage} {t("Switch them on below.")}{/if}</p>
      {/if}
      {#if data.passkeyFromPaise}
        <p class="faint small">Separate from these limits: from {inr(data.passkeyFromPaise)} upwards an approver also confirms with their passkey. That threshold does not limit who may approve; it is set under <a href="/settings/members#sod-h">{t("Members & access")}</a>.</p>
      {/if}
      {@render status("matrix")}
      {#if data.canManage}
        <form method="POST" action="?/matrix" use:enhance={submitFor("matrix", true)} class="inline">
          <input type="hidden" name="enabled" value={data.matrix.enabled ? "false" : "true"} />
          <button class="btn" class:primary={!data.matrix.enabled} disabled={busy === "matrix"}><Icon name="shield" size={14} /> {data.matrix.enabled ? "Switch limits off" : "Switch limits on"}</button>
        </form>
      {/if}

      {#each data.actions as action (action)}
        <h3>{ACTION_LABEL[action] ?? action}</h3>
        <table class="table">
          <thead><tr><th>{t("Role")}</th><th class="r">{data.matrix.enabled ? "In force" : "Would apply"}</th><th class="r">{t("Policy default")}</th><th class="r">{t("Workspace limit")}</th>{#each data.books as b (b.book_id)}<th class="r">{b.book_id}</th>{/each}</tr></thead>
          <tbody>
            {#each data.bandRoles as role (role)}
              {@const d = data.matrix.defaults[action]?.[role]}
              <tr class:dim={!data.matrix.enabled}>
                <td>{ROLE_LABEL[role] ?? role}</td>
                <td class="r num"><strong>{inForce(action, role)}</strong></td>
                <td class="r num">{d === undefined ? "—" : limit(d)}</td>
                <td class="r num">{roleBand(action, role, null) ? limit(roleBand(action, role, null)!.maxPaise) : "—"}</td>
                {#each data.books as b (b.book_id)}<td class="r num">{roleBand(action, role, b.book_id) ? limit(roleBand(action, role, b.book_id)!.maxPaise) : "—"}</td>{/each}
              </tr>
            {/each}
          </tbody>
        </table>
      {/each}

      {#if data.canManage}
        <form method="POST" action="?/band" class="grid-form" use:enhance={submitFor("band", true)}>
          <div class="field"><label for="b-action">{t("Applies to")}</label>
            <select id="b-action" name="action">{#each data.actions as a (a)}<option value={a}>{ACTION_LABEL[a]}</option>{/each}</select></div>
          <div class="field"><label for="b-role">{t("Role")}</label>
            <select id="b-role" name="role">{#each data.bandRoles as r (r)}<option value={r}>{ROLE_LABEL[r]}</option>{/each}</select></div>
          <div class="field"><label for="b-book">{t("Book")}</label>
            <select id="b-book" name="book"><option value="">{t("Whole workspace")}</option>{#each data.books as b (b.book_id)}<option value={b.book_id}>{b.book_id}</option>{/each}</select></div>
          <div class="field"><label for="b-limit">{forBook(t("Limit (₹)"))}</label>
            <input id="b-limit" name="limit" inputmode="decimal" autocomplete="off" placeholder={t("2,00,000 · empty for no limit")} /></div>
          {#if !data.matrix.enabled}
            <label class="opt full"><input type="checkbox" name="enable" checked /><span>Switch limits on now<span class="faint small"> {t("(they are off, so this limit would not apply)")}</span></span></label>
          {/if}
          <button class="btn primary" disabled={busy === "band"}><Icon name="shield" size={14} /> {t("Save limit with passkey")}</button>
        </form>
        {@render status("band")}
      {/if}
    </div>
  </section>
{/if}

<section class="panel block" aria-labelledby="dlg-h">
  <div class="panel-head"><h2 id="dlg-h">{t("Delegations")}</h2><span class="faint small">{data.delegations.filter((d) => d.current).length} in force</span></div>
  <div class="panel-body">
    <p class="muted small">{t("Lend your approval authority for a set period, for example while you are on leave. Never more than your own limit, never to an auditor, and it ends on its own.")}</p>
    {@render status("revoke")}
    {#if data.delegations.length === 0}
      <p class="faint small">{t("No delegations.")}</p>
    {:else}
      <table class="table">
        <thead><tr><th>{t("From")}</th><th>{t("To")}</th><th>{t("What")}</th><th>{t("Books")}</th><th class="r">{t("Up to")}</th><th>{t("Period")}</th><th>{t("Status")}</th>{#if data.canDelegate || data.canManage}<th></th>{/if}</tr></thead>
        <tbody>
          {#each data.delegations as d (d.delegationId)}
            <tr>
              <td>{nameOf(d.grantor)}</td><td>{nameOf(d.grantee)}</td><td>{ACTION_LABEL[d.action] ?? d.action}</td>
              <td>{d.books ? d.books.join(", ") : "All"}</td><td class="r num">{inr(d.maxPaise)}</td>
              <td class="small">{date(d.validFrom.slice(0, 10))} to {date(d.validTo.slice(0, 10))}</td>
              <td>{#if d.current}<span class="pill">{t("In force")}</span>{:else}<span class="faint small">{d.status === "active" ? "Not in force" : d.status}</span>{/if}</td>
              {#if data.canDelegate || data.canManage}
                <td>{#if d.status === "active" && (d.grantor === data.principal || data.canManage)}
                  <form method="POST" action="?/revoke" class="revoke" use:enhance={submitFor(`revoke-${d.delegationId}`)}>
                    <input type="hidden" name="id" value={d.delegationId} />
                    <label class="sr-only" for={`rv-${d.delegationId}`}>{t("Reason to revoke")}</label>
                    <input id={`rv-${d.delegationId}`} name="reason" required minlength="3" maxlength="300" placeholder={t("Reason")} autocomplete="off" />
                    <button class="btn quiet" disabled={busy === `revoke-${d.delegationId}`}>{t("Revoke")}</button>
                  </form>
                {/if}</td>
              {/if}
            </tr>
          {/each}
        </tbody>
      </table>
    {/if}

    {#if data.canDelegate}
      <h3>{t("Delegate your authority")}</h3>
      <form method="POST" action="?/delegate" class="grid-form" use:enhance={submitFor("delegate", true)}>
        <div class="field"><label for="d-grantee">{t("To")}</label>
          {#if data.people.length}
            <select id="d-grantee" name="grantee" required><option value="">{t("Choose a person")}</option>{#each data.people.filter((p) => p.principal !== data.principal && p.role !== "auditor") as p (p.principal)}<option value={p.principal}>{p.displayName} ({p.role})</option>{/each}</select>
          {:else}
            <input id="d-grantee" name="grantee" required placeholder={t("controller:asha")} autocomplete="off" />
          {/if}</div>
        <div class="field"><label for="d-action">{t("What")}</label>
          <select id="d-action" name="action">{#each data.actions as a (a)}<option value={a}>{ACTION_LABEL[a]}</option>{/each}</select></div>
        <div class="field"><label for="d-book">{t("Book")}</label>
          <select id="d-book" name="book"><option value="">{t("All books")}</option>{#each data.books as b (b.book_id)}<option value={b.book_id}>{b.book_id}</option>{/each}</select></div>
        <div class="field"><label for="d-limit">{forBook(t("Up to (₹)"))}</label><input id="d-limit" name="limit" required inputmode="decimal" autocomplete="off" placeholder="50,000" /></div>
        <div class="field"><label for="d-from">From <span class="faint">{t("(optional)")}</span></label><input id="d-from" name="validFrom" type="date" min={today} /></div>
        <div class="field"><label for="d-to">{t("Last day")}</label><input id="d-to" name="validTo" type="date" required min={today} /></div>
        <button class="btn primary" disabled={busy === "delegate"}><Icon name="shield" size={14} /> {t("Delegate with passkey")}</button>
      </form>
      {@render status("delegate")}
    {/if}
  </div>
</section>

{#if data.matrix}
  <section class="panel block" aria-labelledby="cf-h">
    <div class="panel-head"><h2 id="cf-h">{t("Related-party conflicts")}</h2><span class="faint small">{data.conflicts.length}</span></div>
    <div class="panel-body">
      <p class="muted small">{t("A person flagged as related to a customer or supplier (family, own company, a side arrangement) cannot approve anything for that party. Notes are sealed at rest.")}</p>
      {@render status("clear")}
      {#if data.conflicts.length === 0}
        <p class="faint small">{t("No conflicts recorded.")}</p>
      {:else}
        <table class="table">
          <thead><tr><th>{t("Person")}</th><th>{t("Party")}</th><th>{t("How they are related")}</th><th>{t("Recorded")}</th>{#if data.canConflicts}<th></th>{/if}</tr></thead>
          <tbody>
            {#each data.conflicts as c (`${c.principal}|${c.partyId}`)}
              <tr>
                <td>{nameOf(c.principal)}</td><td class="mono">{c.partyId}</td><td>{c.note}</td>
                <td class="small">{date(c.flaggedAt.slice(0, 10))} by {nameOf(c.flaggedBy)}</td>
                {#if data.canConflicts}<td>
                  <form method="POST" action="?/clear" class="revoke" use:enhance={submitFor(`clear-${c.principal}|${c.partyId}`)}>
                    <input type="hidden" name="principal" value={c.principal} /><input type="hidden" name="partyId" value={c.partyId} />
                    <label class="sr-only" for={`cl-${c.principal}-${c.partyId}`}>{t("Why it no longer applies")}</label>
                    <input id={`cl-${c.principal}-${c.partyId}`} name="note" required minlength="3" maxlength="300" placeholder={t("Why it no longer applies")} autocomplete="off" />
                    <button class="btn quiet" disabled={busy === `clear-${c.principal}|${c.partyId}`}>{t("Clear")}</button>
                  </form>
                </td>{/if}
              </tr>
            {/each}
          </tbody>
        </table>
      {/if}

      {#if data.canConflicts}
        <h3>{t("Record a conflict")}</h3>
        <form method="POST" action="?/flag" class="grid-form" use:enhance={submitFor("flag")}>
          <div class="field"><label for="f-person">{t("Person")}</label>
            <select id="f-person" name="principal" required><option value="">{t("Choose a person")}</option>{#each data.people as p (p.principal)}<option value={p.principal}>{p.displayName} ({p.role})</option>{/each}</select></div>
          <div class="field"><label for="f-party">{t("Party")}</label>
            <select id="f-party" name="partyId" required><option value="">{t("Choose a party")}</option>{#each data.parties as p (p.partyId)}<option value={p.partyId}>{p.name} ({p.partyId})</option>{/each}</select></div>
          <div class="field wide"><label for="f-note">{t("How they are related")}</label><input id="f-note" name="note" required minlength="3" maxlength="500" autocomplete="off" placeholder={t("Director of the supplier is the controller's brother-in-law")} /></div>
          <button class="btn primary" disabled={busy === "flag"}>{t("Record conflict")}</button>
        </form>
        {@render status("flag")}
      {/if}
    </div>
  </section>
{/if}

<style>
  .top { margin-bottom: 24px; }
  .top h1 { margin: 8px 0; }
  .top p { margin: 0; max-width: 72ch; }
  .block { margin-bottom: 24px; }
  .panel-body h3 { font-size: 14px; margin: 20px 0 8px; }
  .small { font-size: 12.5px; }
  .error { color: var(--clay); }
  .inline { margin: 8px 0 4px; }
  .grid-form { display: grid; grid-template-columns: repeat(auto-fit, minmax(190px, 1fr)); gap: 14px; align-items: end; margin-top: 16px; }
  .grid-form .wide { grid-column: span 2; }
  .revoke { display: flex; gap: 8px; align-items: center; }
  .revoke input { min-width: 140px; }
  .r { text-align: right; }
  tr.dim td { color: var(--text-3); }
  tr.dim td strong { font-weight: 500; }
  .opt { display: flex; gap: 8px; align-items: flex-start; font-size: 13px; }
  .opt.full { grid-column: 1 / -1; }
  .mono { font-family: ui-monospace, "SF Mono", Menlo, Consolas, monospace; font-size: 12.5px; overflow-wrap: anywhere; }
  .table { display: block; overflow-x: auto; }
  .sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
  @media (max-width: 640px) { .grid-form .wide { grid-column: auto; } .revoke { flex-wrap: wrap; } }
</style>
