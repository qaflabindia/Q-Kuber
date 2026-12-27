<script lang="ts">
  import { enhance } from "$app/forms";
  import { computeOrder, type BillingPeriod } from "@kuber/contracts/edition";

  let { data, form } = $props();
  const s = $derived(data.status);
  type F = { sent?: boolean; message?: string; values?: { feature: string; name: string; email: string; message: string } };
  const f = $derived(form as F | null | undefined);
  let period = $state<BillingPeriod>("ANNUAL");
  let picked = $state<number | null>(null);
  const users = $derived(Math.max(1, picked ?? s.seatsInUse));
  const price = $derived(computeOrder(users, period, s.usdToInr));
  const rupees = (paise: number) => new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", maximumFractionDigits: 0 }).format(paise / 100);
  let busy = $state(false);
</script>

<svelte:head><title>Subscribe to Premium · Q-Kuber</title></svelte:head>

<header class="top">
  <p class="eyebrow">Q-Kuber Premium</p>
  <h1>{data.asked && s.edition === "community" ? `${data.asked} is a Premium feature` : "Subscribe to Premium"}</h1>
  <p class="muted">Community covers your own books free: record transactions, accounts, ledger, journals, the main statements, loans and investments. Premium adds the work a business does.</p>
</header>

{#if s.edition === "premium"}
  <p class="banner" role="status">This workspace has Premium{s.validUntil ? ` until ${s.validUntil}` : ""}. To buy the whole Premium product for your organisation, send us your details below.</p>
{:else if !s.enforced}
  <p class="banner" role="status">This server does not restrict Premium features.</p>
{/if}

<section class="panel block" aria-labelledby="price-h">
  <div class="panel-head"><h2 id="price-h">Price</h2></div>
  <div class="panel-body">
    <div class="choose">
      <label class="field">People
        <input type="number" min={Math.max(1, s.seatsInUse)} max="100000" value={users} oninput={(e) => (picked = Number(e.currentTarget.value) || null)} />
      </label>
      <label class="field">Billing
        <select bind:value={period}><option value="ANNUAL">A year (billed as 10 months)</option><option value="MONTHLY">Monthly</option></select>
      </label>
    </div>
    <p class="total"><strong>{rupees(price.totalPaise)}</strong> <span class="muted">· ${(price.centsPerUser / 100).toFixed(0)} a person a month · {period === "ANNUAL" ? "one year" : "one month"}</span></p>
    {#if data.canPay && s.checkout}
      <a class="btn primary" href="/subscribe/pay?users={users}&period={period}" data-sveltekit-reload>Continue to payment</a>
    {:else if !s.checkout}
      <p class="small muted">Online payment is not set up on this server. Send us your details and we will arrange it.</p>
    {:else}
      <p class="small muted">Ask an administrator of this workspace to subscribe.</p>
    {/if}
    <p class="small faint">Already have a licence key? <a href="/settings/licence">Apply it</a>.</p>
  </div>
</section>

<section class="panel block" aria-labelledby="what-h">
  <div class="panel-head"><h2 id="what-h">What Premium adds</h2></div>
  <div class="panel-body"><ul class="features">{#each data.features as name (name)}<li class:asked={name === data.asked}>{name}</li>{/each}</ul></div>
</section>

<section class="panel block" aria-labelledby="ask-h">
  <div class="panel-head"><h2 id="ask-h">Ask us to contact you</h2></div>
  <div class="panel-body">
    {#if f?.sent}<p class="banner" role="status">{f.message}</p>
    {:else}
      <form method="POST" action="?/enquire" class="enquiry" use:enhance={() => { busy = true; return async ({ update }) => { busy = false; await update({ reset: false }); }; }}>
        <label class="field">About
          <select name="feature">{#each data.enquiryFeatures as name (name)}<option selected={name === (f?.values?.feature ?? data.asked ?? data.enquiryFeatures[0])}>{name}</option>{/each}</select>
        </label>
        <label class="field">Your name<input name="name" required minlength="2" maxlength="80" value={f?.values?.name ?? ""} autocomplete="name" /></label>
        <label class="field">Email<input name="email" type="email" required maxlength="254" value={f?.values?.email ?? ""} autocomplete="email" /></label>
        <label class="field">Anything we should know (optional)<textarea name="message" rows="3" maxlength="1000">{f?.values?.message ?? ""}</textarea></label>
        <label class="consent"><input type="checkbox" name="consent" required /> Q-Kuber may use these details to contact me about Premium.</label>
        {#if f?.message}<p class="banner small clay" role="alert">{f.message}</p>{/if}
        <div><button class="btn" disabled={busy}>Send</button></div>
      </form>
    {/if}
    <p class="small faint">Or write to <a href="mailto:crew@qkuber.com">crew@qkuber.com</a>.</p>
  </div>
</section>

<style>
  .choose { display: flex; flex-wrap: wrap; gap: 14px; }
  .field { display: grid; gap: 6px; min-width: 12rem; }
  .total strong { font-size: 26px; }
  .features { columns: 16rem; margin: 0; padding-left: 18px; }
  .features .asked { font-weight: 700; }
  .enquiry { display: grid; gap: 12px; max-width: 34rem; }
  .consent { display: flex; gap: 8px; align-items: flex-start; }
</style>
