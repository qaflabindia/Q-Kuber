<script lang="ts">
  import BrandImg from "$lib/components/BrandImg.svelte";
  import { onMount } from "svelte";
  import { enhance } from "$app/forms";
  import { goto } from "$app/navigation";
  import { page } from "$app/state";
  import { LANGS, useT } from "$lib/i18n";
  import { startAuthentication, startRegistration, browserSupportsWebAuthn } from "@simplewebauthn/browser";
  let { form, data } = $props();
  const t = useT();
  let busy = $state(false);
  let mode = $state<"signin" | "register" | "join" | "recover">("signin");
  let message = $state(""), notice = $state("");
  let workspace = $state(""), name = $state(""), code = $state(""), email = $state("");
  /** Opened from an invitation link: the workspace and code are filled in, so they are not shown. */
  let invited = $state(false);
  /** Passkeys made before ORG-14 do not say which workspace they are for: ask, and remember it on this device. */
  let askWorkspace = $state(false);
  const REMEMBER = "kuber-workspace";

  onMount(() => {
    const f = new URLSearchParams(location.hash.slice(1));
    if (f.get("workspace") && f.get("code")) {
      workspace = f.get("workspace")!; code = f.get("code")!;
      invited = true; mode = "join";
      history.replaceState(history.state, "", location.pathname + location.search);   // keep the code out of the address bar
      return;
    }
    if (page.url.searchParams.has("new")) mode = "register";          // "Create your workspace" on the home page links here
    try { const w = localStorage.getItem(REMEMBER); if (w) { workspace = w; askWorkspace = true; } } catch { /* storage is off */ }
  });
  const TITLES = {
    signin: ["Sign in", "Welcome back"], register: ["Create your account", "Welcome"],
    join: ["Join your team", "You're invited"], recover: ["Lost your passkey?", "Reset by email"],
  } as const;

  /** ORG-07: "Lost your passkey?" — ask for a reset link. The answer is the same whether or not the address matched. */
  async function recover(e: SubmitEvent) {
    e.preventDefault();
    message = ""; notice = "";
    busy = true;
    try {
      const r = await fetch("/signin/recover/request", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ workspace, email }) });
      const j = await r.json().catch(() => null);
      if (!r.ok) { message = j?.message ?? "Could not ask for a reset link."; return; }
      notice = j?.message ?? "If that address is your recovery email, a reset link is on its way.";
    } catch { message = "Q-Kuber isn't reachable right now."; }
    finally { busy = false; }
  }
  const switchTo = (m: typeof mode) => { mode = m; message = ""; notice = ""; };

  /** ORG-14 email first: ask for a sign-up link. The answer is the same whether or not the address has a workspace. */
  async function requestLink(e: SubmitEvent) {
    e.preventDefault();
    message = ""; notice = "";
    busy = true;
    try {
      const r = await fetch("/signin/signup/request", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name, email }) });
      const j = await r.json().catch(() => null);
      if (!r.ok) { message = j?.message ?? "Could not send the link."; return; }
      notice = j?.message ?? "Check your email.";
    } catch { message = "Q-Kuber isn't reachable right now."; }
    finally { busy = false; }
  }

  /** Passkey ceremony: options from the core (via the BFF), the browser's authenticator, then verification by the core. */
  async function passkey(e: SubmitEvent) {
    e.preventDefault();
    message = "";
    if (!browserSupportsWebAuthn()) { message = "This browser does not support passkeys."; return; }
    busy = true;
    const creating = mode === "register" || mode === "join";
    const named = mode === "join" || (mode === "signin" && askWorkspace) ? workspace.trim() : "";
    try {
      const next = page.url.searchParams.get("next");
      const q = next ? `?next=${encodeURIComponent(next)}` : "";
      const r = await fetch(`/signin/passkey/options`, { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify(mode === "register" ? { mode, name, email } : mode === "join" ? { mode: "register", workspace: named, name, code } : { mode, workspace: named }) });
      if (!r.ok) { message = (await r.json().catch(() => null))?.message ?? "Could not start sign-in."; return; }
      const { options } = await r.json();
      const response = creating ? await startRegistration({ optionsJSON: options }) : await startAuthentication({ optionsJSON: options });
      const v = await fetch(`/signin/passkey/verify${q}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ response }) });
      if (v.status === 409 && mode === "signin") askWorkspace = true;
      if (!v.ok) { message = (await v.json().catch(() => null))?.message ?? "That passkey was not accepted."; return; }
      try { if (mode === "signin" && named) localStorage.setItem(REMEMBER, named); else localStorage.removeItem(REMEMBER); } catch { /* storage is off */ }
      await goto((await v.json()).redirect, { invalidateAll: true });
    } catch (err) {
      message = err instanceof Error && err.name === "NotAllowedError" ? "Passkey request was cancelled." : err instanceof Error ? err.message : "Sign-in failed.";
    } finally { busy = false; }
  }
</script>

<svelte:head><title>{t("Sign in · Q-Kuber")}</title></svelte:head>

<div class="wrap">
  <section class="story">
    <form class="lang" method="POST" action="/lang">
      <input type="hidden" name="back" value={page.url.pathname + page.url.search} />
      <label>{t("Language")}
        <select name="lang" value={page.data.lang ?? "en"} onchange={(e) => e.currentTarget.form?.requestSubmit()}>
          {#each LANGS as l}<option value={l.code}>{l.name}</option>{/each}
        </select>
      </label>
      <noscript><button type="submit">{t("OK")}</button></noscript>
    </form>
    <div class="brand">
      <BrandImg size={92} />
      <div class="brand-text">
        <span class="brand-name">{t("Kuber")}</span>
        <span class="brand-tag">{t("The quantum accountant")}</span>
      </div>
    </div>
    <h1>Your money,<br /><em>{t("kept in good order.")}</em></h1>
    <p class="muted lead">{t("Q-Kuber reads your statements, drafts every entry, and asks only when it should. Every figure is double-entry, exact to the paisa, and sealed in a ledger nobody can quietly edit.")}</p>
    <ul class="points">
      <li><span class="tick">✓</span> Books that balance, always</li>
      <li><span class="tick">✓</span> An agent that follows your policies</li>
      <li><span class="tick">✓</span> Tamper-evident history</li>
    </ul>
  </section>

  <section class="card panel">
    <div class="eyebrow">{TITLES[mode][0]}</div>
    <h2>{TITLES[mode][1]}</h2>
    {#if mode === "recover"}
    <form class="pk" onsubmit={recover}>
      <div class="field">
        <label for="rc-workspace">{t("Workspace")}</label>
        <input id="rc-workspace" bind:value={workspace} required placeholder={t("your-workspace")} autocomplete="organization" />
      </div>
      <div class="field">
        <label for="rc-email">{t("Recovery email")}</label>
        <input id="rc-email" type="email" bind:value={email} required autocomplete="email" placeholder={t("you@example.com")} />
        <span class="hint faint">{t("The address you confirmed under Your account. We'll email a one-time link to create a new passkey; your old passkeys stop working when you use it.")}</span>
      </div>
      {#if message}<p class="error" role="alert">{message}</p>{/if}
      {#if notice}<p class="notice" role="status">{notice}</p>{/if}
      <button class="btn primary full" disabled={busy}>{busy ? "Sending…" : "Email me a reset link"}</button>
      <span class="hint faint">{t("No recovery email set? Ask your workspace administrator to restore your access.")}</span>
    </form>
    <button class="btn quiet full switch" type="button" onclick={() => switchTo("signin")}>{t("Back to sign in")}</button>
    {:else}
    {#if mode === "register" && data.emailFirst}
    <form class="pk" onsubmit={requestLink}>
      <div class="field">
        <label for="su-email">{t("Email")}</label>
        <input id="su-email" type="email" bind:value={email} required maxlength="254" autocomplete="email" placeholder={t("you@gmail.com or you@company.com")} />
      </div>
      <div class="field">
        <label for="su-name">{t("Your name")}</label>
        <input id="su-name" bind:value={name} required minlength="2" maxlength="80" autocomplete="name" />
      </div>
      {#if message}<p class="error" role="alert">{message}</p>{/if}
      {#if notice}<p class="notice" role="status">{notice}</p>{/if}
      <button class="btn primary full" disabled={busy}>{busy ? "Sending…" : "Email me a link"}</button>
      <span class="hint faint">{t("We'll email a link to create your passkey. It works once, for 30 minutes.")}</span>
    </form>
    {:else}
    <form class="pk" onsubmit={passkey}>
      {#if mode === "register"}
        <div class="field">
          <label for="pk-email">{t("Email")}</label>
          <input id="pk-email" type="email" bind:value={email} required maxlength="254" autocomplete="email" placeholder={t("you@gmail.com or you@company.com")} />
        </div>
      {/if}
      {#if (mode === "join" && !invited) || (mode === "signin" && askWorkspace)}
        <div class="field">
          <label for="pk-workspace">{t("Workspace")}</label>
          <input id="pk-workspace" bind:value={workspace} required={mode === "join"} autocomplete="organization" />
        </div>
      {/if}
      {#if mode === "register" || mode === "join"}
        <div class="field">
          <label for="pk-name">{t("Your name")}</label>
          <input id="pk-name" bind:value={name} required minlength="2" autocomplete="name" />
        </div>
      {/if}
      {#if mode === "join" && !invited}
        <div class="field">
          <label for="pk-code">{t("Invitation code")}</label>
          <input id="pk-code" bind:value={code} required minlength="16" autocomplete="off" />
          <span class="hint faint">{t("The person who invited you can send a link that fills this in.")}</span>
        </div>
      {/if}
      {#if message}<p class="error" role="alert">{message}</p>{/if}
      <button class="btn primary full" disabled={busy}>{busy ? "Waiting for your passkey…" : mode === "signin" ? "Sign in with a passkey" : mode === "join" ? "Join" : "Create account"}</button>
      {#if mode !== "signin"}<span class="hint faint">{t("No password: your device asks for your fingerprint, face or screen lock.")}</span>{/if}
    </form>
    {/if}
    <button class="btn quiet full switch" type="button" onclick={() => switchTo(mode === "signin" ? "register" : "signin")}>
      {mode === "signin" ? "New here? Create an account" : "Already have an account? Sign in"}
    </button>
    {#if mode === "register"}
      <button class="btn quiet full lost" type="button" onclick={() => switchTo("join")}>{t("Joining a team? Use an invitation")}</button>
    {/if}
    {#if mode === "signin" && !askWorkspace}
      <button class="btn quiet full lost" type="button" onclick={() => (askWorkspace = true)}>{t("Sign in to a workspace by name")}</button>
    {/if}
    {#if mode === "signin"}
      <button class="btn quiet full lost" type="button" onclick={() => switchTo("recover")}>{t("Lost your passkey? Reset by email")}</button>
    {/if}
    {/if}

    {#if data.guests.length && mode === "signin"}
      {@const chosen = data.guests.find((g) => g.tenant === (form && "demo" in form ? form.demo : page.url.searchParams.get("demo")))}
      <div class="guest" id="demo">
        <div class="eyebrow">{t("Explore a demo organisation")}</div>
        <p class="hint faint">{t("No account needed. You enter as the shared Guest with full Superuser access to sample books. Other visitors use the same account and see what you change.")}</p>
        {#if !data.demoContact}
          {#each data.guests as g (g.tenant)}
            <form method="POST" action="?/guest" use:enhance={() => { busy = true; return async ({ update }) => { busy = false; await update(); }; }}>
              <input type="hidden" name="workspace" value={g.tenant} />
              <button class="btn full" disabled={busy}>Explore {g.label} as a guest</button>
            </form>
          {/each}
        {:else if !chosen}
          {#each data.guests as g (g.tenant)}
            <a class="btn full" href="?demo={encodeURIComponent(g.tenant)}#demo">Explore {g.label} as a guest</a>
          {/each}
        {:else if form && "contact" in form && form.contact}
          <form class="demo" method="POST" action="?/guest" use:enhance={() => { busy = true; return async ({ update }) => { busy = false; await update({ reset: false }); }; }}>
            <p class="hint">{#if form.byEmail && form.byWhatsapp}{t("We sent a six-digit code to")} <strong>{form.email}</strong> {t("and to WhatsApp on")} <strong>{form.phone}</strong>.{:else if form.byWhatsapp}{t("We sent a six-digit code to WhatsApp on")} <strong>{form.phone}</strong>.{:else}{t("We emailed a six-digit code to")} <strong>{form.email}</strong>.{/if} {t("It works for ten minutes.")}</p>
            <input type="hidden" name="phone" value={form.phone} />
            <input type="hidden" name="by_email" value={form.byEmail ? "1" : "0"} />
            <input type="hidden" name="by_whatsapp" value={form.byWhatsapp ? "1" : "0"} />
            <input type="hidden" name="workspace" value={chosen.tenant} />
            <input type="hidden" name="contact" value={form.contact} />
            <input type="hidden" name="email" value={form.email} />
            <label class="field" for="demo-code">{t("Code we sent you")}
              <input id="demo-code" name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9 ]+" maxlength="7" required /></label>
            <button class="btn primary full" disabled={busy}>Open {chosen.label}</button>
            <a class="hint again" href="?demo={encodeURIComponent(chosen.tenant)}" data-sveltekit-reload>{t("Change my details or send a new code")}</a>
          </form>
        {:else}
          {@const kept = form && "details" in form ? form.details : undefined}
          <form class="demo" method="POST" action="?/demoCode" use:enhance={() => { busy = true; return async ({ update }) => { busy = false; await update({ reset: false }); }; }}>
            <p class="hint">{t("Tell us who you are to open")} <strong>{chosen.label}</strong>. {t("We will send you a code to confirm it is you.")}</p>
            <input type="hidden" name="workspace" value={chosen.tenant} />
            <label class="field" for="demo-name">{t("Your name")}
              <input id="demo-name" name="name" autocomplete="name" minlength="2" maxlength="80" required value={kept?.name ?? ""} /></label>
            <label class="field" for="demo-email">{t("Email")}
              <input id="demo-email" name="email" type="email" autocomplete="email" maxlength="254" required value={kept?.email ?? ""} /></label>
            <label class="field" for="demo-phone">{t("Mobile number, with country code")}
              <input id="demo-phone" name="phone" type="tel" autocomplete="tel" placeholder="+91 98765 43210" maxlength="24" required value={kept?.phone ?? ""} /></label>
            <label class="field" for="demo-org">{t("Organisation (optional)")}
              <input id="demo-org" name="organisation" autocomplete="organization" maxlength="120" value={kept?.organisation ?? ""} /></label>
            <label class="consent hint" for="demo-consent"><input id="demo-consent" type="checkbox" name="consent" value="yes" required />
              <span>{t("Q-Kuber may keep these details and contact me about the product, as described in the")} <a href="/privacy" target="_blank">{t("privacy notice")}</a>.</span></label>
            <button class="btn primary full" disabled={busy}>{t("Send me the code")}</button>
            <a class="hint again" href="/signin">{t("Back")}</a>
          </form>
        {/if}
        {#if form && "demoError" in form && form.demoError}<p class="error" role="alert">{form.demoError}</p>{/if}
        {#if form && "guestMessage" in form && form.guestMessage}<p class="error" role="alert">{form.guestMessage}</p>{/if}
      </div>
    {/if}

    {#if data.devSignIn}
      <form method="POST" action="?/dev" class="dev-form" use:enhance={() => { busy = true; return async ({ update }) => { busy = false; await update(); }; }}>
        <div class="eyebrow dev-label">{t("Development sign-in · KUBER_DEV_SIGNIN=true · not secure")}</div>
        <div class="field">
          <label for="name">{t("Your name")}</label>
          <input id="name" name="name" autocomplete="name" value={form?.name ?? ""} required minlength="2" placeholder={t("Laksh")} />
        </div>
        <div class="field">
          <label for="workspace">{t("Workspace")}</label>
          <input id="workspace" name="workspace" value={form?.workspace ?? ""} placeholder={t("laksh-personal")} />
        </div>
        {#if form?.message}<p class="error" role="alert">{form.message}</p>{/if}
        <button class="btn primary full" disabled={busy}>{t("Continue without a passkey")}</button>
      </form>
    {/if}

    <p class="contact hint faint">Questions? Email <a href="mailto:crew@qkuber.com">{t("crew@qkuber.com")}</a> · <a href="/privacy">{t("Privacy")}</a></p>
  </section>
</div>

<style>
  .wrap { min-height: 100vh; display: grid; grid-template-columns: 1.15fr 1fr; gap: 64px; align-items: center;
    padding: 48px clamp(24px, 6vw, 96px);
    background: radial-gradient(1200px 600px at 10% 10%, rgb(var(--brass-rgb) / 0.08), transparent 60%), var(--ink-0); }
  .brand { display: flex; align-items: center; gap: 18px; font-family: var(--serif); margin-bottom: 56px; }
  /* The name is live text beside the Q emblem, not part of the image, so it can follow the interface language. */
  .lang { display: flex; justify-content: flex-end; margin: 0 0 18px; font-size: 13px; color: var(--text-2); }
  .lang select { margin-left: 8px; background: transparent; color: inherit; border: 1px solid var(--line, currentColor); border-radius: 6px; padding: 4px 8px; font: inherit; }
  .brand-text { display: flex; flex-direction: column; gap: 6px; }
  .brand-name { font-size: clamp(44px, 7vw, 68px); line-height: 1; font-weight: 700; color: var(--brass-2); }
  .brand-tag { font-size: 13px; letter-spacing: .16em; text-transform: uppercase; color: var(--text-2); }
  h1 { font-size: clamp(44px, 5vw, 64px); line-height: 1.02; }
  h1 em { color: var(--brass-2); font-style: italic; }
  .lead { max-width: 52ch; font-size: 17px; margin: 24px 0 28px; }
  .points { list-style: none; padding: 0; margin: 0; display: grid; gap: 10px; color: var(--text-2); }
  .tick { color: var(--brass); margin-right: 8px; }
  .card { padding: 36px; max-width: 440px; width: 100%; justify-self: center; }
  .card h2 { font-size: 32px; margin: 6px 0 24px; }
  form { display: grid; gap: 18px; }
  .hint { font-size: 12px; }
  .contact { margin: 24px 0 0; text-align: center; }
  .contact a { color: var(--brass-2); text-decoration: underline; text-underline-offset: 3px; }
  .full { width: 100%; height: 44px; margin-top: 4px; }
  .error { color: var(--clay); margin: 0; font-size: 14px; }
  .switch { margin-top: 12px; }
  .lost { margin-top: 4px; font-size: 13px; }
  .notice { color: var(--sage, var(--brass-2)); margin: 0; font-size: 14px; }
  .guest { display: grid; gap: 10px; margin-top: 28px; padding-top: 20px; border-top: 1px solid var(--line, rgb(var(--brass-rgb) / 0.25)); }
  .guest form { gap: 0; }
  .guest form.demo { gap: 12px; }
  .demo .field { display: grid; gap: 6px; }
  .demo input:not([type]), .demo input[type="email"], .demo input[type="tel"] { width: 100%; }
  .consent { display: flex; align-items: flex-start; gap: 8px; color: var(--text-2); }
  .consent input { flex: none; width: auto; min-height: 0; margin-top: 2px; }
  .consent a, .again { text-decoration: underline; text-underline-offset: 3px; }
  .again { text-align: center; color: var(--brass-2); }
  .guest a.btn { display: flex; align-items: center; justify-content: center; }
  .guest .hint { margin: 0 0 4px; }
  .dev-form { display: grid; gap: 14px; margin-top: 28px; padding-top: 20px; border-top: 1px dashed var(--clay); }
  .dev-label { color: var(--clay); }
  @media (max-width: 900px) { .wrap { grid-template-columns: minmax(0, 1fr); gap: 32px; } .brand { margin-bottom: 24px; } }
</style>
