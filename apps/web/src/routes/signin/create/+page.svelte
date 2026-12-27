<script lang="ts">
  /**
   * ORG-14 email first: the page a sign-up link opens. The one-time code is in the link's fragment
   * (#code=…), which browsers never send to a server; it is read here and used once to create the
   * passkey and the workspace. Nothing is created until the button is pressed.
   */
  import { onMount } from "svelte";
  import { goto } from "$app/navigation";
  import { startRegistration, browserSupportsWebAuthn } from "@simplewebauthn/browser";
  import BrandImg from "$lib/components/BrandImg.svelte";
  import { useT } from "$lib/i18n";
  const t = useT();
  let code = $state(""), message = $state(""), busy = $state(false), ready = $state(false);
  let who = $state<{ name: string; email: string } | null>(null);

  async function post(path: string, body: unknown) {
    return fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  }

  onMount(async () => {
    code = new URLSearchParams(location.hash.slice(1)).get("code") ?? "";
    // Keep the code out of history and of anything that reads the address bar later.
    history.replaceState(history.state, "", location.pathname);
    if (code.length >= 16) {
      try {
        const r = await post("/signin/signup/inspect", { code });
        if (r.ok) who = await r.json();
        else message = (await r.json().catch(() => null))?.message ?? "This link can't be used.";
      } catch { message = "Q-Kuber isn't reachable right now."; }
    }
    ready = true;
  });

  async function create() {
    message = "";
    if (!browserSupportsWebAuthn()) { message = "This browser does not support passkeys. Open the link on a phone or computer that does."; return; }
    busy = true;
    try {
      const r = await post("/signin/passkey/options", { mode: "register", signup: code });
      if (!r.ok) { message = (await r.json().catch(() => null))?.message ?? "This link can't be used."; return; }
      const { options } = await r.json();
      const response = await startRegistration({ optionsJSON: options });
      const v = await post("/signin/passkey/verify", { response });
      if (!v.ok) { message = (await v.json().catch(() => null))?.message ?? "That passkey was not accepted."; return; }
      await goto((await v.json()).redirect, { invalidateAll: true });
    } catch (err) {
      message = err instanceof Error && err.name === "NotAllowedError" ? "Passkey creation was cancelled. The link still works until it expires." : err instanceof Error ? err.message : "Could not create the workspace.";
    } finally { busy = false; }
  }
</script>

<svelte:head><title>{t("Create your workspace · Q-Kuber")}</title></svelte:head>

<main class="wrap">
  <section class="card panel">
    <div class="brand"><BrandImg size={36} /><span>{t("Q-Kuber")}</span></div>
    <div class="eyebrow">{t("New workspace")}</div>
    <h1>{t("Create your workspace")}</h1>
    {#if !ready}
      <p class="muted">{t("Reading your link…")}</p>
    {:else if !who}
      <p class="error" role="alert">{message || "This link is incomplete. Open it again from the email, or ask for a new one on the sign-in page."}</p>
      <a class="btn full" href="/signin?new">{t("Ask for a new link")}</a>
    {:else}
      <p class="muted">{who.name} · <strong>{who.email}</strong></p>
      <p class="hint faint">{t("Your device will ask you to create a passkey. This address becomes your recovery email.")}</p>
      {#if message}<p class="error" role="alert">{message}</p>{/if}
      <button class="btn primary full" onclick={create} disabled={busy}>{busy ? "Waiting for your passkey…" : "Create my workspace"}</button>
      <a class="btn quiet full" href="/signin">{t("Cancel")}</a>
    {/if}
  </section>
</main>

<style>
  .wrap { min-height: 100vh; display: grid; place-items: center; padding: 32px 16px; background: var(--ink-0); }
  .card { padding: 36px; max-width: 460px; width: 100%; display: grid; gap: 14px; }
  .brand { display: flex; align-items: center; gap: 10px; font-family: var(--serif); font-size: 24px; margin-bottom: 12px; }
  h1 { font-size: 30px; margin: 0; }
  p { margin: 0; overflow-wrap: anywhere; }
  .hint { font-size: 13px; }
  .full { width: 100%; height: 44px; }
  .error { color: var(--clay); font-size: 14px; }
</style>
