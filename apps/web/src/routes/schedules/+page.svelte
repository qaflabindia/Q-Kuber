<script lang="ts">
  import { forBook, inr } from "$lib/currency.svelte";
  import { useT } from "$lib/i18n";
  const tx = useT();
  import { enhance } from "$app/forms";
  import { invalidateAll } from "$app/navigation";
  import type { SubmitFunction } from "@sveltejs/kit";
  import Icon from "$lib/components/Icon.svelte";
  import PlanCard from "$lib/components/PlanCard.svelte";
  import { date } from "$lib/format";

  let { data, form } = $props();

  let kind = $state<"recurring" | "recognition">("recurring");
  let recType = $state<"prepaid" | "accrual">("prepaid");
  let busy = $state<string | null>(null);
  let openPlanFor = $state<string | null>(null);

  const STATUS: Record<string, string> = { submitted: "Waiting for approval", approved: "Running", cancelled: "Cancelled" };
  const OCC: Record<string, string> = { due: "Due", scheduled: "Scheduled", posted: "Posted", exception: "Exception", dismissed: "Dismissed", cancelled: "Cancelled" };
  const accountName = (id: string) => data.accounts.find((a) => a.account_id === id)?.name ?? id;
  const v = (k: string) => (form?.form === "create" && !form?.ok ? ((form as { values?: Record<string, string> }).values?.[k] ?? "") : "");
  const describe = (s: (typeof data.schedules & {})[number]) => {
    const d = s.definition;
    if (d.recognition) return `${d.recognition.type === "prepaid" ? "Prepaid" : "Accrual"} ${inr(d.recognition.total)}: ${accountName(d.recognition.expenseAccount)} against ${accountName(d.recognition.balanceAccount)}`;
    const dr = d.lines?.find((l) => BigInt(l.amount) > 0n);
    const cr = d.lines?.find((l) => BigInt(l.amount) < 0n);
    return `${dr ? inr(dr.amount) : ""} a month: ${dr ? accountName(dr.accountId) : "?"} / ${cr ? accountName(cr.accountId) : "?"}${d.autoReverse ? ", reversed next month" : ""}`;
  };
  const progress = (s: (typeof data.schedules & {})[number]) => {
    const posts = s.occurrences.filter((o) => o.kind === "post");
    return { done: posts.filter((o) => o.status === "posted").length, total: posts.length, next: posts.find((o) => o.status === "due" || o.status === "scheduled")?.dueOn ?? null };
  };

  const submitFor = (name: string, reset = false): SubmitFunction => () => {
    busy = name;
    return async ({ result, update }) => { busy = null; await update({ reset: reset && result.type === "success" }); if (result.type === "success" && name.startsWith("plan-")) openPlanFor = name.slice(5); };
  };
</script>

<svelte:head><title>{tx("Recurring entries · Q-Kuber")}</title></svelte:head>

<header class="top">
  <div class="eyebrow">{tx("Books")}</div>
  <h1>{tx("Recurring entries")}</h1>
  <p class="muted">{tx("Monthly journals that repeat (rent, retainers, accrued salaries) and prepaid or accrued costs spread straight-line over the months they cover. Each schedule is approved once, by someone other than the person who set it up; Q-Kuber then posts each month's entry as the system, never above the approved amount, and shows here anything it could not post.")}</p>
</header>

{#if !data.book}
  <p class="muted">{tx("Choose a book first.")}</p>
{:else}
  {#if data.exceptions.length}
    <section class="panel block" aria-labelledby="ex-h">
      <div class="panel-head"><h2 id="ex-h">{tx("Could not post")}</h2><span class="pill clay">{data.exceptions.length}</span></div>
      <div class="panel-body">
        <p class="muted small">{tx("The entry's date never moves. Reopen the period or fix the account and run the schedules again, or dismiss the entry if it should not post.")}</p>
        {#if form?.form === "dismiss"}<p class="small" class:error={!form.ok} role={form.ok ? "status" : "alert"}>{form.message}</p>{/if}
        <table class="table">
          <thead><tr><th>{tx("Due")}</th><th>{tx("Schedule")}</th><th class="r">{tx("Amount")}</th><th>{tx("Why")}</th><th></th></tr></thead>
          <tbody>
            {#each data.exceptions as x (x.occurrence_id)}
              <tr>
                <td>{date(x.due_on)}</td>
                <td>{data.schedules?.find((s) => s.scheduleId === x.schedule_id)?.definition.name ?? x.schedule_id}</td>
                <td class="r num">{inr(x.amount)}</td>
                <td class="small">{x.reason ?? ""}</td>
                <td>{#if data.canPrepare}
                  <form method="POST" action="?/dismiss" class="inline" use:enhance={submitFor(`dismiss-${x.occurrence_id}`)}>
                    <input type="hidden" name="id" value={x.occurrence_id} />
                    <label class="sr-only" for={`dn-${x.occurrence_id}`}>{tx("Why it will not post")}</label>
                    <input id={`dn-${x.occurrence_id}`} name="note" required minlength="3" maxlength="500" placeholder={tx("Why it will not post")} autocomplete="off" />
                    <button class="btn quiet" disabled={busy === `dismiss-${x.occurrence_id}`}>{tx("Dismiss")}</button>
                  </form>
                {/if}</td>
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
    </section>
  {/if}

  <section class="panel block" aria-labelledby="list-h">
    <div class="panel-head"><h2 id="list-h">Schedules in {data.book}</h2>{#if data.schedules}<span class="faint small">{data.schedules.length}</span>{/if}</div>
    <div class="panel-body">
      {#if data.schedules === null}
        <p class="muted small">{tx("Q-Kuber's ledger service isn't reachable right now.")}</p>
      {:else if data.schedules.length === 0}
        <p class="muted small">{tx("No schedules yet.")}</p>
      {:else}
        {#each data.schedules as s (s.scheduleId)}
          {@const p = progress(s)}
          <article class="sched">
            <div class="sched-head">
              <h3>{s.definition.name}</h3>
              <span class="pill" class:clay={s.status === "submitted"}>{STATUS[s.status] ?? s.status}</span>
            </div>
            <p class="small">{describe(s)}</p>
            <p class="faint small">{date(s.definition.start)} to {date(s.definition.end)} · on the {s.definition.day === "last" ? "last day" : `${s.definition.day}th`} of each month · {p.done} of {p.total} posted{p.next ? ` · next ${date(p.next)}` : ""} · set up by {s.createdBy.replace(/^[a-z_]+:/, "")}{s.approvedBy ? ` · approved by ${s.approvedBy.replace(/^[a-z_]+:/, "")}, up to ${inr(s.approvedAmount ?? "0")} per entry` : ""}</p>

            {#if data.canPrepare && s.status !== "cancelled"}
              <div class="acts">
                {#if s.status === "submitted"}
                  <form method="POST" action="?/approve" use:enhance={submitFor(`plan-${s.scheduleId}`)}>
                    <input type="hidden" name="scheduleId" value={s.scheduleId} />
                    <button class="btn primary" disabled={busy === `plan-${s.scheduleId}`}>{s.createdBy === data.principal ? "Prepare approval for someone else" : "Prepare approval"}</button>
                  </form>
                {/if}
                <form method="POST" action="?/cancel" class="inline" use:enhance={submitFor(`plan-${s.scheduleId}`)}>
                  <input type="hidden" name="scheduleId" value={s.scheduleId} />
                  <label for={`ce-${s.scheduleId}`} class="small">{tx("Stop after")}</label>
                  <input id={`ce-${s.scheduleId}`} name="effective" type="date" required min={s.definition.start} max={s.definition.end} />
                  {#if s.definition.recognition?.type === "prepaid"}
                    <label for={`cr-${s.scheduleId}`} class="small">{tx("Release the rest to")}</label>
                    <select id={`cr-${s.scheduleId}`} name="releaseTo"><option value="">{tx("Keep it")}</option>{#each data.accounts as a (a.account_id)}<option value={a.account_id}>{a.name}</option>{/each}</select>
                  {/if}
                  <button class="btn quiet" disabled={busy === `plan-${s.scheduleId}`}>{tx("Prepare cancellation")}</button>
                </form>
              </div>
            {/if}
            {#if form?.form === "plan" && form.scheduleId === s.scheduleId}
              {#if form.plan && openPlanFor === s.scheduleId}
                <div class="plan"><PlanCard plan={form.plan} onsettled={() => invalidateAll()} /></div>
              {:else if form.message}
                <p class="small error" role="alert">{form.message}</p>
              {/if}
            {/if}
          </article>
        {/each}
      {/if}
    </div>
  </section>

  {#if data.canPrepare}
    <section class="panel block" aria-labelledby="new-h">
      <div class="panel-head"><h2 id="new-h">{tx("Set up a schedule")}</h2></div>
      <div class="panel-body">
        {#if form?.form === "create"}<p class="small" class:error={!form.ok} role={form.ok ? "status" : "alert"}>{form.message}</p>{/if}
        <form method="POST" action="?/create" class="grid-form" use:enhance={submitFor("create", true)}>
          <fieldset class="wide kinds">
            <legend class="small">{tx("What kind")}</legend>
            <label><input type="radio" name="kind" value="recurring" bind:group={kind} /> {tx("Recurring journal")}</label>
            <label><input type="radio" name="kind" value="recognition" bind:group={kind} /> {tx("Prepaid or accrued cost")}</label>
          </fieldset>
          <div class="field wide"><label for="s-name">{tx("Narration")}</label><input id="s-name" name="name" required minlength="2" maxlength="200" value={v("name")} placeholder={kind === "recurring" ? "Office rent, Koramangala" : "Annual insurance premium FY 2026-27"} autocomplete="off" /></div>
          <div class="field"><label for="s-start">{kind === "recurring" ? "First month" : "Coverage from"}</label><input id="s-start" name="start" type="date" required value={v("start")} /></div>
          <div class="field"><label for="s-end">{kind === "recurring" ? "Last month" : "Coverage to"}</label><input id="s-end" name="end" type="date" required value={v("end")} /></div>
          <div class="field"><label for="s-day">{tx("Post on")}</label>
            <select id="s-day" name="day"><option value="last">{tx("Last day of the month")}</option>{#each Array.from({ length: 28 }, (_, i) => i + 1) as d (d)}<option value={String(d)} selected={v("day") === String(d)}>Day {d}</option>{/each}</select></div>
          {#if kind === "recurring"}
            <div class="field"><label for="s-dr">{tx("Debit")}</label>
              <select id="s-dr" name="debitAccount" required><option value="">{tx("Choose an account")}</option>{#each data.accounts as a (a.account_id)}<option value={a.account_id} selected={v("debitAccount") === a.account_id}>{a.name}</option>{/each}</select></div>
            <div class="field"><label for="s-cr">{tx("Credit")}</label>
              <select id="s-cr" name="creditAccount" required><option value="">{tx("Choose an account")}</option>{#each data.accounts as a (a.account_id)}<option value={a.account_id} selected={v("creditAccount") === a.account_id}>{a.name}</option>{/each}</select></div>
            <div class="field"><label for="s-amt">{forBook(tx("Each month (₹)"))}</label><input id="s-amt" name="amount" required inputmode="decimal" value={v("amount")} placeholder="85,000" autocomplete="off" /></div>
            <label class="check"><input type="checkbox" name="autoReverse" /> {tx("Reverse on the first day of the next month (an accrual you will replace with the actual bill)")}</label>
          {:else}
            <div class="field"><label for="s-type">{tx("Type")}</label>
              <select id="s-type" name="recType" bind:value={recType}><option value="prepaid">{tx("Prepaid (paid in advance)")}</option><option value="accrual">{tx("Accrual (cost before the bill)")}</option></select></div>
            <div class="field"><label for="s-total">{forBook(tx("Total (₹)"))}</label><input id="s-total" name="total" required inputmode="decimal" value={v("total")} placeholder="1,20,000" autocomplete="off" /></div>
            <div class="field"><label for="s-exp">{tx("Expense account")}</label>
              <select id="s-exp" name="expenseAccount" required><option value="">{tx("Choose an account")}</option>{#each data.accounts.filter((a) => a.nature === "expense") as a (a.account_id)}<option value={a.account_id} selected={v("expenseAccount") === a.account_id}>{a.name}</option>{/each}</select></div>
            <div class="field"><label for="s-bal">{recType === "prepaid" ? "Prepaid asset account" : "Accrued liability account"}</label>
              <select id="s-bal" name="balanceAccount" required><option value="">{tx("Choose an account")}</option>{#each data.accounts.filter((a) => a.nature === (recType === "prepaid" ? "asset" : "liability")) as a (a.account_id)}<option value={a.account_id} selected={v("balanceAccount") === a.account_id}>{a.name}</option>{/each}</select></div>
          {/if}
          <div class="wide end"><button class="btn primary" disabled={busy === "create"}>{tx("Set up schedule")}</button></div>
        </form>
      </div>
    </section>
  {/if}
{/if}

<style>
  .top { margin-bottom: 24px; }
  .top h1 { margin: 8px 0; }
  .top p { margin: 0; max-width: 72ch; }
  .block { margin-bottom: 24px; }
  .small { font-size: 12.5px; }
  .error { color: var(--clay); }
  .r { text-align: right; }
  .table { display: block; overflow-x: auto; }
  .sched { border-top: 1px solid var(--line, rgba(0,0,0,.08)); padding: 14px 0; }
  .sched:first-of-type { border-top: 0; }
  .sched-head { display: flex; justify-content: space-between; gap: 12px; align-items: baseline; flex-wrap: wrap; }
  .sched-head h3 { margin: 0; font-size: 15px; }
  .sched p { margin: 6px 0 0; }
  .acts { display: flex; gap: 12px; flex-wrap: wrap; align-items: center; margin-top: 10px; }
  .inline { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
  .plan { margin-top: 12px; }
  .grid-form { display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 14px; align-items: end; }
  .grid-form .wide { grid-column: 1 / -1; }
  .kinds { border: 0; padding: 0; margin: 0; display: flex; gap: 18px; flex-wrap: wrap; }
  .check { grid-column: 1 / -1; display: flex; gap: 8px; align-items: center; font-size: 13px; }
  .end { display: flex; justify-content: flex-end; }
  .sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
</style>
