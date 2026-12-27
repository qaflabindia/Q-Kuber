<script lang="ts">
  import { useT } from "$lib/i18n";
  const tx = useT();
  import { enhance } from "$app/forms";
  import Icon from "$lib/components/Icon.svelte";
  import { confirmWithPasskey } from "$lib/stepup";
  import { date } from "$lib/format";
  import type { SubmitFunction } from "@sveltejs/kit";

  let { data, form } = $props();

  const KIND_LABEL: Record<string, string> = { customer: "Customer", vendor: "Vendor", both: "Both" };
  let busy = $state(false);
  let partyId = $state(""), name = $state(""), kind = $state<"customer" | "vendor" | "both">("customer");

  const METHOD_LABEL: Record<string, string> = { call_back: "Call-back on a number already on file", penny_drop: "Penny drop (₹1 test credit)", name_match: "Bank name match", document: "Cancelled cheque or bank letter" };
  const STATUS_LABEL: Record<string, string> = { pending: "Waiting for verification", verified: "Verified, waiting for release" };
  /** The person a principal names, without the role prefix ("treasurer:asha" → "asha"). */
  const person = (p: string | undefined) => (p ?? "").replace(/^[a-z_]+:/, "");

  let changeBusy = $state<string | null>(null);
  let passkeyProblem = $state<{ changeId: string; text: string } | null>(null);
  /** Every bank-change form: one at a time, keep inputs on failure. Release asks for the passkey first. */
  const changeSubmit = (changeId: string, passkey = false): SubmitFunction => async ({ cancel }) => {
    passkeyProblem = null;
    if (passkey) {
      const problem = await confirmWithPasskey();
      if (problem) { passkeyProblem = { changeId, text: problem }; cancel(); return; }
    }
    changeBusy = changeId;
    return async ({ update }) => { changeBusy = null; await update({ reset: false }); };
  };

  const submit = () => {
    busy = true;
    return async ({ result, update }: { result: { type: string }; update: (o?: { reset?: boolean }) => Promise<void> }) => {
      busy = false;
      if (result.type === "success") { partyId = ""; name = ""; kind = "customer"; }
      await update({ reset: false });
    };
  };
</script>

<svelte:head><title>{tx("Parties · Q-Kuber")}</title></svelte:head>

<header class="top">
  <div class="eyebrow">{tx("Master data")}</div>
  <h1>{tx("Parties")}</h1>
  <p class="muted">{tx("Customers and suppliers: the names Q-Kuber requires on every Trade receivables or Trade payables line, in Record, Sales, Purchase and returns.")}</p>
  {#if !data.canManage}<p class="pill note"><Icon name="shield" size={13} /> {tx("Read-only: your role does not include adding or changing parties.")}</p>{/if}
</header>

{#if data.canManage}
  <section class="panel block" aria-labelledby="add-h">
    <div class="panel-head"><h2 id="add-h">{tx("Add a party")}</h2></div>
    <div class="panel-body">
      {#if form?.message}<p class="small" class:error={!form?.ok} role={form?.ok ? "status" : "alert"}>{form.message}</p>{/if}
      <form method="POST" action="?/create" class="invite" use:enhance={submit}>
        <div class="field">
          <label for="p-id">{tx("Party id")}</label>
          <input id="p-id" name="partyId" bind:value={partyId} required maxlength="200" autocomplete="off" placeholder={tx("C-ACME")} aria-describedby="p-id-hint" />
          <span id="p-id-hint" class="hint faint">{tx("Letters, numbers and . : @ + - _ only — this is what lines refer to.")}</span>
        </div>
        <div class="field">
          <label for="p-name">{tx("Name")}</label>
          <input id="p-name" name="name" bind:value={name} required maxlength="200" autocomplete="off" placeholder={tx("Acme Traders")} />
        </div>
        <div class="field">
          <label for="p-kind">{tx("Kind")}</label>
          <select id="p-kind" name="kind" bind:value={kind}>
            <option value="customer">{tx("Customer")}</option>
            <option value="vendor">{tx("Vendor")}</option>
            <option value="both">{tx("Both")}</option>
          </select>
        </div>
        <button class="btn primary" disabled={busy}>{busy ? "Adding…" : "Add party"}</button>
      </form>
    </div>
  </section>
{/if}

{#if data.changes.length || (form?.changeId && form?.ok)}
  <section class="panel block" aria-labelledby="bank-h">
    <div class="panel-head"><h2 id="bank-h">{tx("Bank-detail changes")}</h2><span class="pill clay">{data.changes.length} held</span></div>
    <div class="panel-body">
      <p class="muted small">{tx("Payments to these parties are held until the new account is confirmed and released. Confirm it yourself, out of band: call the supplier on a number you already had on file, never one from the request or an email. The person who requested a change cannot verify or release it, and Q-Kuber's agent can do neither.")}</p>
      {#if form?.changeId && form?.ok}<p class="small" role="status">{form.message}</p>{/if}
      {#each data.changes as c (c.detail.openChange!.changeId)}
        {@const ch = c.detail.openChange!}
        {@const mine = ch.requestedBy === data.principal}
        <article class="change" aria-labelledby={`ch-${ch.changeId}`}>
          <div class="change-head">
            <h3 id={`ch-${ch.changeId}`}>{c.name} <span class="mono faint">{c.partyId}</span></h3>
            <span class="pill" class:clay={ch.status === "pending"}>{STATUS_LABEL[ch.status] ?? ch.status}</span>
          </div>
          <dl class="facts">
            <div><dt>{tx("On file")}</dt><dd>{#if c.detail.bank}<span class="mono">{c.detail.bank.accountNumber}</span> · {c.detail.bank.ifsc} · {c.detail.bank.holderName}{:else}<span class="faint">{tx("None")}</span>{/if}</dd></div>
            <div><dt>{tx("Proposed")}</dt><dd><span class="mono">{ch.proposed.accountNumber}</span> · {ch.proposed.ifsc} · {ch.proposed.holderName}</dd></div>
            <div><dt>{tx("From")}</dt><dd>{date(ch.effectiveFrom)}</dd></div>
            <div><dt>{tx("Requested by")}</dt><dd>{person(ch.requestedBy)}{mine ? " (you)" : ""}</dd></div>
            {#if ch.verifiedBy}<div><dt>{tx("Verified by")}</dt><dd>{person(ch.verifiedBy)}</dd></div>{/if}
          </dl>
          {#if form?.changeId === ch.changeId && !form?.ok}<p class="small error" role="alert">{form.message}</p>{/if}
          {#if passkeyProblem?.changeId === ch.changeId}<p class="small error" role="alert">{passkeyProblem.text}</p>{/if}
          {#if mine}
            <p class="faint small">{tx("You requested this change, so someone else has to verify and release it.")}</p>
          {:else}
            <div class="change-actions">
              {#if ch.status === "pending" && data.canVerify}
                <form method="POST" action="?/verifyBank" class="verify" use:enhance={changeSubmit(ch.changeId)}>
                  <input type="hidden" name="partyId" value={c.partyId} /><input type="hidden" name="changeId" value={ch.changeId} />
                  <div class="field"><label for={`m-${ch.changeId}`}>{tx("How you confirmed it")}</label>
                    <select id={`m-${ch.changeId}`} name="method" required>{#each Object.entries(METHOD_LABEL) as [v, l] (v)}<option value={v}>{l}</option>{/each}</select></div>
                  <div class="field"><label for={`r-${ch.changeId}`}>{tx("Reference")}</label>
                    <input id={`r-${ch.changeId}`} name="reference" required minlength="3" maxlength="200" autocomplete="off" placeholder={tx("Called Ravi on the number on file, 15 Nov 11:20")} /></div>
                  <button class="btn primary" disabled={changeBusy === ch.changeId}>{tx("Record verification")}</button>
                </form>
              {/if}
              {#if ch.status === "verified" && data.canRelease}
                <form method="POST" action="?/releaseBank" use:enhance={changeSubmit(ch.changeId, true)}>
                  <input type="hidden" name="partyId" value={c.partyId} /><input type="hidden" name="changeId" value={ch.changeId} />
                  <button class="btn primary" disabled={changeBusy === ch.changeId}><Icon name="shield" size={14} /> {tx("Release with passkey")}</button>
                </form>
              {:else if ch.status === "verified" && !data.canRelease}
                <p class="faint small">{tx("A controller or superuser releases it.")}</p>
              {/if}
              {#if data.canVerify}
                <form method="POST" action="?/rejectBank" class="reject" use:enhance={changeSubmit(ch.changeId)}>
                  <input type="hidden" name="partyId" value={c.partyId} /><input type="hidden" name="changeId" value={ch.changeId} />
                  <div class="field"><label for={`x-${ch.changeId}`}>{tx("Reason to reject")}</label>
                    <input id={`x-${ch.changeId}`} name="reason" required minlength="3" maxlength="500" autocomplete="off" placeholder={tx("Supplier says they did not ask for this")} /></div>
                  <button class="btn quiet" disabled={changeBusy === ch.changeId}>{tx("Reject")}</button>
                </form>
              {:else if !data.canRelease}
                <p class="faint small">{tx("A treasurer, controller or superuser verifies it.")}</p>
              {/if}
            </div>
          {/if}
        </article>
      {/each}
    </div>
  </section>
{/if}

<section class="panel block" aria-labelledby="list-h">
  <div class="panel-head"><h2 id="list-h">{tx("All parties")}</h2>{#if data.parties}<span class="faint small">{data.parties.length}</span>{/if}</div>
  <div class="panel-body">
    {#if data.parties === null}
      <p class="muted small">{tx("Q-Kuber's ledger service isn't reachable right now.")}</p>
    {:else if data.parties.length === 0}
      <p class="muted small">No parties yet. {data.canManage ? "Add one above" : "Ask someone with party.manage to add one"} before naming a customer or supplier on a control-account line.</p>
    {:else}
      <table class="table">
        <thead><tr><th>{tx("Party id")}</th><th>{tx("Name")}</th><th>{tx("Kind")}</th><th>{tx("Status")}</th></tr></thead>
        <tbody>
          {#each data.parties as p (p.partyId)}
            <tr>
              <td class="mono">{p.partyId}</td>
              <td>{p.name}</td>
              <td>{KIND_LABEL[p.kind] ?? p.kind}</td>
              <td>{#if p.hold}<span class="pill clay">{tx("Payment hold")}</span>{:else}<span class="faint small">{tx("Active")}</span>{/if}</td>
            </tr>
          {/each}
        </tbody>
      </table>
    {/if}
  </div>
</section>

<style>
  .top { margin-bottom: 28px; }
  .top h1 { margin: 8px 0; }
  .top p { margin: 0; max-width: 64ch; }
  .note { margin-top: 12px !important; height: auto; padding: 4px 10px; }
  .block { margin-bottom: 28px; }
  .small { font-size: 12.5px; }
  .hint { font-size: 12px; }
  .mono { font-family: ui-monospace, "SF Mono", Menlo, Consolas, monospace; font-size: 12.5px; overflow-wrap: anywhere; }
  .error { color: var(--clay); margin: 0; }
  p[role="status"] { margin: 0 0 4px; color: var(--text-2); }
  p.error[role="status"] { color: var(--clay); }
  .invite { display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 16px; align-items: end; }

  .change { border-top: 1px solid var(--line, rgba(0,0,0,.08)); padding: 14px 0; }
  .change:first-of-type { border-top: 0; }
  .change-head { display: flex; justify-content: space-between; gap: 12px; align-items: baseline; flex-wrap: wrap; }
  .change-head h3 { margin: 0; font-size: 15px; }
  .facts { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 6px 18px; margin: 10px 0; }
  .facts dt { font-size: 12px; color: var(--text-2); }
  .facts dd { margin: 0; overflow-wrap: anywhere; }
  .change-actions { display: grid; gap: 12px; }
  .verify, .reject { display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 12px; align-items: end; }

  @media (max-width: 640px) {
    .panel-head { flex-direction: column; align-items: flex-start; gap: 4px; padding: 16px 16px 10px; }
    .panel-body { padding: 0 16px 16px; }
  }
</style>
