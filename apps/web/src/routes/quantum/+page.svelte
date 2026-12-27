<script lang="ts">
  import { enhance } from "$app/forms";
  import PlanCard from "$lib/components/PlanCard.svelte";
  import { forBook, inr } from "$lib/currency.svelte";
  import { date } from "$lib/format";
  import { useT } from "$lib/i18n";
  import type { Plan } from "$lib/server/api";
  const t = useT();
  let { data, form }: { data: import("./$types").PageData; form: { plan?: Plan; message?: string } | null } = $props();

  const run = $derived(data.run);
  const chosen = $derived(run.bills.filter((b) => b.best));
  const gain = $derived(BigInt(run.best.total) - BigInt(run.usual.total));
  const rows = $derived([["MSME bills", run.usual.msme, run.best.msme], ["Input credit at risk", run.usual.itc, run.best.itc], ["Other due bills", run.usual.other, run.best.other], ["Total paid", run.usual.total, run.best.total]]);
  const same = $derived(run.bills.every((b) => b.usual === b.best));
  let busy = $state(false);
  const submit = () => { busy = true; return async ({ update }: { update: (o?: { reset?: boolean }) => Promise<void> }) => { busy = false; await update({ reset: false }); }; };
</script>

<svelte:head><title>{t("Quantum payment run · Q-Kuber")}</title></svelte:head>

<header class="top">
  <div class="eyebrow">{t("Quantum · Premium")}</div>
  <h1>{t("Payment run")}</h1>
  <p class="muted">{t("Which of your due bills should this cash pay? The usual order is set beside the best set of bills. MSME bills come first, then bills whose input credit is at risk.")}</p>
  <p class="faint small">{t("This search is exact and runs on ordinary computers. No quantum hardware or outside provider is used.")} <a href="/help/quantum">{t("How it works")}</a> · <a href="/features/quantum" data-sveltekit-reload>{t("See it in 3D")}</a></p>
</header>

<form method="GET" class="filters panel pad">
  <div class="field"><label for="q-bank">{t("Pay from")}</label>
    <select id="q-bank" name="bankAccount">{#each data.banks as b (b.id)}<option value={b.id} selected={b.id === run.bankAccount}>{b.name}</option>{/each}</select></div>
  <div class="field"><label for="q-date">{t("Payment date")}</label><input id="q-date" type="date" name="payOn" value={run.payOn} /></div>
  <div class="field"><label for="q-limit">{forBook(t("Spend at most (₹, optional)"))}</label><input id="q-limit" name="limit" inputmode="decimal" value={data.limit} /></div>
  <button class="btn quiet">{t("Show")}</button>
</form>

{#if data.badLimit}<p class="error" role="alert">{t("Enter the most to pay in rupees, or leave it empty.")}</p>{/if}
{#if form?.message}<p class="error" role="alert">{form.message}</p>{/if}
{#if form?.plan}<div class="plan"><PlanCard plan={form.plan} /></div>{/if}
{#each run.problems as p (p)}<p class="error" role="alert">{p}</p>{/each}

<section class="panel pad" aria-labelledby="q-compare">
  <h2 id="q-compare">{t("Comparison")}</h2>
  <p>{t("Cash to spend")}: <strong class="num">{inr(run.budget)}</strong> · {t("Bills ready to pay")}: <strong class="num">{inr(run.due)}</strong></p>
  <div class="scroll"><table class="table">
    <thead><tr><th scope="col">{t("Paid by this run")}</th><th scope="col" class="r">{t("Usual order")}</th><th scope="col" class="r">{t("Best set")}</th></tr></thead>
    <tbody>{#each rows as r (r[0])}<tr><th scope="row">{t(r[0]!)}</th><td class="r num">{inr(r[1]!)}</td><td class="r num">{inr(r[2]!)}</td></tr>{/each}</tbody>
  </table></div>
  <p class="muted">
    {#if !run.bills.length}{t("No bill is ready to pay on this date.")}
    {:else if same}{t("The usual order is already the best for this cash.")}
    {:else if gain > 0n}{t("The best set pays more with the same cash")}: <span class="num">{inr(gain)}</span>.
    {:else}{t("The best set pays more of the urgent bills, and less in total.")}{/if}
    {#if !run.proven}{t("The search stopped early, so a better set may exist.")}{/if}
  </p>
</section>

<section class="panel pad" aria-labelledby="q-bills">
  <h2 id="q-bills">{t("Bills")}</h2>
  <div class="scroll"><table class="table">
    <thead><tr><th scope="col">{t("Supplier")}</th><th scope="col">{t("Document")}</th><th scope="col">{t("Due")}</th><th scope="col">{t("Why now")}</th><th scope="col" class="r">{t("Amount")}</th><th scope="col">{t("Usual order")}</th><th scope="col">{t("Best set")}</th></tr></thead>
    <tbody>
      {#each run.bills as b (b.itemId)}
        <tr><td>{b.supplier}</td><td>{b.docNo ?? ""}</td><td class="num">{date(b.due)}</td>
          <td>{[b.msme ? "MSME" : "", b.itc ? t("input credit at risk") : ""].filter(Boolean).join(", ")}</td>
          <td class="r num">{inr(b.amount)}</td><td>{b.usual ? t("Pay") : t("Waits")}</td><td>{b.best ? t("Pay") : t("Waits")}</td></tr>
      {:else}<tr><td colspan="7" class="muted">{t("No bill is ready to pay on this date.")}</td></tr>{/each}
    </tbody>
  </table></div>
  {#if chosen.length}
    <form method="POST" action="?/propose" use:enhance={submit}>
      <input type="hidden" name="bankAccount" value={run.bankAccount} />
      <input type="hidden" name="payOn" value={run.payOn} />
      <input type="hidden" name="limit" value={run.budget} />
      {#each chosen as b (b.itemId)}<input type="hidden" name="itemId" value={b.itemId} />{/each}
      <button class="btn" disabled={busy}>{t("Prepare payment batch for the best set")}</button>
      <p class="faint small">{t("Another person approves it before anything is paid.")}</p>
    </form>
  {/if}
</section>

{#if run.excluded.length}
  <section class="panel pad" aria-labelledby="q-out">
    <h2 id="q-out">{t("Left out")}</h2>
    <div class="scroll"><table class="table">
      <thead><tr><th scope="col">{t("Supplier")}</th><th scope="col">{t("Document")}</th><th scope="col" class="r">{t("Amount")}</th><th scope="col">{t("Why")}</th></tr></thead>
      <tbody>{#each run.excluded as x (x.itemId)}<tr><td>{x.supplier}</td><td>{x.docNo}</td><td class="r num">{inr(x.amount)}</td><td>{x.why}</td></tr>{/each}</tbody>
    </table></div>
  </section>
{/if}

<style>
  section, .filters, .plan { margin-top: 16px; }
  .scroll { overflow-x: auto; }
</style>
