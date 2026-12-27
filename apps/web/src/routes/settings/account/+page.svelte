<script lang="ts">
  import { useT } from "$lib/i18n";
  const tx = useT();
  import { invalidateAll } from "$app/navigation";
  import { confirmWithPasskey } from "$lib/stepup";
  import { date } from "$lib/format";
  let { data } = $props();
  const r = $derived(data.recovery);
  let email = $state(""), busy = $state(false), msg = $state<{ text: string; ok: boolean } | null>(null);

  /** Confirm with a passkey, then ask the core to send a confirmation link (or remove the address). */
  async function change(action: "set" | "remove") {
    msg = null; busy = true;
    try {
      const problem = await confirmWithPasskey();
      if (problem) throw new Error(problem);
      const res = await fetch("/settings/account/recovery-email", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action, email }) });
      const j = await res.json().catch(() => null);
      if (!res.ok) throw new Error(j?.message ?? "That didn't work.");
      msg = action === "set"
        ? { text: `We sent a confirmation link to ${email.trim()}. Open it within 24 hours; until then resets go to your current address, if any.`, ok: true }
        : { text: "Recovery email removed. You can no longer reset your passkey by email.", ok: true };
      email = "";
      await invalidateAll();
    } catch (e) {
      msg = { text: e instanceof Error ? e.message : "That didn't work.", ok: false };
    } finally { busy = false; }
  }
</script>

<svelte:head><title>{tx("Your account · Q-Kuber")}</title></svelte:head>

<header class="top">
  <p class="eyebrow">{tx("Your account")}</p>
  <h1>{data.me.displayName}</h1>
  <p class="muted"><span class="mono">{data.me.principal}</span> in workspace <strong>{data.me.tenant}</strong> · {data.me.passkeys} {data.me.passkeys === 1 ? "passkey" : "passkeys"}</p>
  <form method="POST" action="/signin?/signout" class="signout-form"><button type="submit" class="btn">{tx("Sign out")}</button></form>
</header>

<section class="panel block" aria-labelledby="rec-h">
  <div class="panel-head"><h2 id="rec-h">{tx("Recovery email")}</h2>
    <span class="pill" class:clay={!r.email}>{r.email ? "Set" : "Not set"}</span></div>
  <div class="panel-body">
    <p class="small muted">If you lose the device that holds your passkey, choose <strong>{tx("Lost your passkey?")}</strong> on the sign-in page and Q-Kuber emails a one-time link to this address. The link lets you create a new passkey for this same account; your other passkeys and paired devices stop working when you use it.</p>
    {#if !r.emailRecovery}<p class="banner small clay" role="status">{tx("Your workspace has turned reset by email off. Ask a superuser if you need it, or ask your administrator to restore access if you lose your passkeys.")}</p>{/if}
    {#if !r.mailConfigured}<p class="banner small clay" role="status">Email isn't set up for this workspace yet, so a recovery email can't be confirmed or used. An administrator sets it up under <a href="/settings/admin#mail-h">{tx("Settings → Admin → Message service")}</a>, and can make their own address the recovery email there after a test email.</p>{/if}
    <dl class="facts">
      <dt>{tx("Current address")}</dt><dd>{r.email ?? "None"}{r.verifiedAt ? ` · confirmed ${date(r.verifiedAt)}` : ""}</dd>
      {#if r.pending}<dt>{tx("Waiting for confirmation")}</dt><dd>{r.pending} · link valid until {date(r.pendingExpiresAt!)}</dd>{/if}
    </dl>
    <form class="row" onsubmit={(e) => { e.preventDefault(); change("set"); }}>
      <label class="sr-only" for="rec-email">{tx("New recovery email")}</label>
      <input id="rec-email" type="email" bind:value={email} required autocomplete="email" placeholder={tx("you@example.com")} disabled={busy || !r.mailConfigured} />
      <button class="btn primary" disabled={busy || !r.mailConfigured}>{busy ? "Waiting for your passkey…" : r.email ? "Change" : "Set"}</button>
    </form>
    <p class="faint small">{tx("Q-Kuber asks you to confirm with your passkey first, then emails a link to the new address. It counts once you open that link. Use an address only you can read.")}</p>
    {#if r.email}<button class="btn quiet sm" type="button" onclick={() => change("remove")} disabled={busy}>{tx("Remove recovery email")}</button>{/if}
    {#if msg}<p class="small banner" class:clay={!msg.ok} role={msg.ok ? "status" : "alert"}>{msg.text}</p>{/if}
  </div>
</section>

<style>
  .signout-form { margin-top: 12px; }
  .facts { display: grid; grid-template-columns: max-content 1fr; gap: 6px 16px; margin: 16px 0; }
  .facts dt { color: var(--text-2); }
  .facts dd { margin: 0; }
  .row { display: flex; gap: 8px; flex-wrap: wrap; }
  .row input { flex: 1 1 240px; min-width: 0; }
  .sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); }
</style>
