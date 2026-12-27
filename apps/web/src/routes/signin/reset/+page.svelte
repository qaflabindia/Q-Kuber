<script lang="ts">
  import { useT } from "$lib/i18n";
  const tx = useT();
  import BrandImg from "$lib/components/BrandImg.svelte";
  /**
   * ORG-07: the page a reset link opens. The one-time code is in the link's fragment (#workspace=…&code=…),
   * which browsers never send to a server; it is read here and used once to register a new passkey for
   * the same account. Using it revokes the person's other passkeys and paired devices.
   */
  import { onMount } from "svelte";
  import { goto } from "$app/navigation";
  import { startRegistration, browserSupportsWebAuthn } from "@simplewebauthn/browser";
  let workspace = $state(""), code = $state(""), message = $state(""), busy = $state(false), ready = $state(false);

  onMount(() => {
    const f = new URLSearchParams(location.hash.slice(1));
    workspace = f.get("workspace") ?? ""; code = f.get("code") ?? "";
    // Keep the code out of history and of anything that reads the address bar later.
    history.replaceState(null, "", location.pathname);
    ready = true;
  });

  async function reset() {
    message = "";
    if (!browserSupportsWebAuthn()) { message = "This browser does not support passkeys. Open the link on a phone or computer that does."; return; }
    busy = true;
    try {
      const r = await fetch("/signin/passkey/options", { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ mode: "register", workspace, name: "", code }) });
      if (!r.ok) { message = (await r.json().catch(() => null))?.message ?? "This reset link can't be used."; return; }
      const { options } = await r.json();
      const response = await startRegistration({ optionsJSON: options });
      const v = await fetch("/signin/passkey/verify", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ response }) });
      if (!v.ok) { message = (await v.json().catch(() => null))?.message ?? "That passkey was not accepted."; return; }
      await goto((await v.json()).redirect, { invalidateAll: true });
    } catch (err) {
      message = err instanceof Error && err.name === "NotAllowedError" ? "Passkey creation was cancelled. The link still works until it expires." : err instanceof Error ? err.message : "Reset failed.";
    } finally { busy = false; }
  }
</script>

<svelte:head><title>{tx("Reset your passkey · Q-Kuber")}</title></svelte:head>

<main class="wrap">
  <section class="card panel">
    <div class="brand"><BrandImg size={36} /><span>{tx("Q-Kuber")}</span></div>
    <div class="eyebrow">{tx("Account reset")}</div>
    <h1>{tx("Create a new passkey")}</h1>
    {#if !ready}
      <p class="muted">{tx("Reading your link…")}</p>
    {:else if !workspace || code.length < 16}
      <p class="error" role="alert">{tx("This link is incomplete. Open it again from the email, or ask for a new one on the sign-in page.")}</p>
      <a class="btn full" href="/signin">{tx("Go to sign-in")}</a>
    {:else}
      <p class="muted">You're resetting your account in workspace <strong>{workspace}</strong>. Your device will ask you to create a passkey; you'll be signed in straight after.</p>
      <p class="hint faint">{tx("Your earlier passkeys and paired devices stop working once you do. Your role, books and history stay as they are.")}</p>
      {#if message}<p class="error" role="alert">{message}</p>{/if}
      <button class="btn primary full" onclick={reset} disabled={busy}>{busy ? "Waiting for your passkey…" : "Create a new passkey"}</button>
      <a class="btn quiet full" href="/signin">{tx("Cancel")}</a>
    {/if}
  </section>
</main>

<style>
  .wrap { min-height: 100vh; display: grid; place-items: center; padding: 32px 16px; background: var(--ink-0); }
  .card { padding: 36px; max-width: 460px; width: 100%; display: grid; gap: 14px; }
  .brand { display: flex; align-items: center; gap: 10px; font-family: var(--serif); font-size: 24px; margin-bottom: 12px; }
  h1 { font-size: 30px; margin: 0; }
  p { margin: 0; }
  .hint { font-size: 13px; }
  .full { width: 100%; height: 44px; }
  .error { color: var(--clay); font-size: 14px; }
</style>
