<script lang="ts">
  import { useT } from "$lib/i18n";
  const t = useT();
  /** ORG-09: the workspace's own message service (MSG91 or SMTP): sender, server and key or password (write-only). */
  import { MAIL_PROVIDERS, type IntegrationsView } from "@kuber/contracts/integrations";
  import { confirmWithPasskey } from "$lib/stepup";
  import { date } from "$lib/format";

  /**
   * `recovery`: the signed-in person's own recovery email state. A founding owner has none yet, and the
   * address can only be confirmed by mail, so after a test email works they can make that address theirs
   * here in one step (the confirmation link goes out through the service just checked).
   * `compact`: the new-business setup step (no removal).
   */
  let { view, onchange, recovery = null, compact = false }: { view: IntegrationsView; onchange: (v: IntegrationsView) => void;
    recovery?: { email: string | null; verifiedAt: string | null; pending: string | null } | null; compact?: boolean } = $props();
  let testedTo = $state<string | null>(null);
  let myRecovery = $state<{ email: string | null; verifiedAt: string | null; pending: string | null } | null>(null);
  const rec = $derived(myRecovery ?? recovery);

  const own = $derived(view.mail);
  let provider = $state<"msg91" | "smtp">("msg91");
  let from = $state(""), fromName = $state(""), templateId = $state("");
  let host = $state(""), port = $state(587), security = $state<"starttls" | "tls">("starttls"), username = $state("");
  let secret = $state(""), showSecret = $state(false), testTo = $state("");
  let busy = $state<string | null>(null);
  let msg = $state<{ text: string; ok: boolean } | null>(null);

  $effect(() => {
    provider = (own?.provider as "msg91" | "smtp" | undefined) ?? "msg91";
    from = own?.config.from ?? ""; fromName = own?.config.fromName ?? ""; templateId = own?.config.templateId ?? "";
    host = own?.config.host ?? ""; port = own?.config.port ?? 587; security = own?.config.security ?? "starttls"; username = own?.config.username ?? "";
  });
  const secretStored = $derived(own?.provider === provider && !!own?.hasSecret);
  const info = $derived(MAIL_PROVIDERS.find((p) => p.id === provider));

  async function post(body: Record<string, unknown>) {
    const res = await fetch("/settings/admin/integrations", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ kind: "mail", ...body }) });
    const out = await res.json().catch(() => null);
    if (!res.ok) throw new Error((out as { message?: string } | null)?.message ?? "That did not work.");
    return out;
  }

  async function save() {
    busy = "save"; msg = null;
    const refused = await confirmWithPasskey();
    if (refused) { busy = null; msg = { text: refused, ok: false }; return; }
    const settings = provider === "msg91"
      ? { provider, from: from.trim(), fromName: fromName.trim() || null, templateId: templateId.trim(), ...(secret.trim() ? { apiKey: secret.trim() } : {}) }
      : { provider, host: host.trim(), port: Number(port), security, username: username.trim() || null, from: from.trim(), fromName: fromName.trim() || null, ...(secret ? { password: secret } : {}) };
    try {
      onchange(await post({ action: "save", expectedVersion: own?.version ?? 0, settings }) as IntegrationsView);
      secret = ""; showSecret = false;
      msg = { text: rec?.verifiedAt ? "Saved. Send a test email to confirm it works." : "Saved. Enter your own address below and send a test email to confirm it works.", ok: true };
    } catch (e) { msg = { text: e instanceof Error ? e.message : String(e), ok: false }; }
    busy = null;
  }

  async function test() {
    busy = "test"; msg = null;
    try {
      const r = await post({ action: "test", ...(testTo.trim() ? { to: testTo.trim() } : {}) }) as { ok: boolean; detail: string };
      msg = { text: r.detail, ok: r.ok };
      testedTo = r.ok && testTo.trim() ? testTo.trim() : null;
      const res = await fetch("/settings/admin/integrations").catch(() => null);
      if (res?.ok) onchange(await res.json());
    } catch (e) { msg = { text: e instanceof Error ? e.message : String(e), ok: false }; }
    busy = null;
  }

  /** ORG-07 from here: the tested address becomes the caller's recovery email (confirmed by the link it receives). */
  async function useAsRecovery() {
    if (!testedTo) return;
    busy = "recovery"; msg = null;
    const refused = await confirmWithPasskey();
    if (refused) { busy = null; msg = { text: refused, ok: false }; return; }
    try {
      const res = await fetch("/settings/account/recovery-email", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: testedTo }) });
      const out = await res.json().catch(() => null) as { message?: string; email: string | null; verifiedAt: string | null; pending: string | null } | null;
      if (!res.ok) throw new Error(out?.message ?? "That did not work.");
      myRecovery = out;
      msg = { text: `A confirmation link is on its way to ${testedTo}. Open it and that address can reset your passkey if you lose your device.`, ok: true };
      testedTo = null;
    } catch (e) { msg = { text: e instanceof Error ? e.message : String(e), ok: false }; }
    busy = null;
  }

  async function remove() {
    busy = "remove"; msg = null;
    const refused = await confirmWithPasskey();
    if (refused) { busy = null; msg = { text: refused, ok: false }; return; }
    try {
      onchange(await post({ action: "remove", expectedVersion: own?.version }) as IntegrationsView);
      msg = { text: "Removed.", ok: true };
    } catch (e) { msg = { text: e instanceof Error ? e.message : String(e), ok: false }; }
    busy = null;
  }

  const effectiveText = $derived(view.effective.mail === "workspace" ? "This workspace's own service"
    : view.effective.mail === "platform" ? "The platform's mail service (no service of its own yet)" : "None: reset by email is unavailable");
</script>

<section class="panel block sc" id="mail" aria-labelledby="mail-h" data-req="ORG-09">
  <div class="sc-head"><h2 id="mail-h">{t("Message service")}</h2></div>
  <div class="sc-body">
    <p class="sc-lead">
      {t("Passkey reset links and account notices for this workspace go out through its own service, from its own sender and domain.")}
    </p>
    <dl class="sc-facts">
      <div><dt>{t("In use now")}</dt>
        <dd><span class="pill" class:sage={view.effective.mail === "workspace"} class:clay={view.effective.mail === "none"}>{effectiveText}</span></dd></div>
      {#if own}
        <div><dt>{own.provider === "msg91" ? "Auth key" : "Password"}</dt>
          <dd><span class="pill" class:sage={own.hasSecret}>{own.hasSecret ? "Stored" : "None"}</span>{#if own.hasSecret && own.secretHint}<span class="sc-detail mono">{own.secretHint}</span>{/if}</dd></div>
        <div><dt>{t("Last check")}</dt>
          <dd>{#if own.lastTest}<span class="pill" class:sage={own.lastTest.ok} class:clay={!own.lastTest.ok}>{own.lastTest.ok ? "Sent" : "Failed"}</span><span class="sc-detail">{date(own.lastTest.at)}</span>
          {:else}<span class="pill">{t("Not checked")}</span>{/if}</dd></div>
        <div><dt>{t("Last changed")}</dt><dd><span class="sc-detail" title={own.updatedBy}>{own.updatedBy}</span><span class="sc-detail faint">{date(own.updatedAt)}</span></dd></div>
      {/if}
    </dl>

    <div class="sc-form">
      <div class="field">
        <label for="mail-provider">{t("Service")}</label>
        <select id="mail-provider" bind:value={provider}>
          {#each MAIL_PROVIDERS as p (p.id)}<option value={p.id}>{p.label}</option>{/each}
        </select>
        {#if info}<span class="hint">{info.note}</span>{/if}
      </div>
      <div class="field">
        <label for="mail-from">{t("Sender address")}</label>
        <input id="mail-from" type="text" autocomplete="off" bind:value={from} placeholder={t("no-reply@yourcompany.in")} />
      </div>
      <div class="field">
        <label for="mail-from-name">{t("Sender name")}</label>
        <input id="mail-from-name" type="text" autocomplete="off" bind:value={fromName} placeholder={t("Your company (Q-Kuber)")} />
      </div>
      {#if provider === "msg91"}
        <div class="field">
          <label for="mail-template">{t("MSG91 email template id")}</label>
          <input id="mail-template" type="text" autocomplete="off" bind:value={templateId} placeholder={t("kuber_account")} />
          <span class="hint">{t("A template using ##subject## ##heading## ##message## ##link## ##link_label## ##note## ##app_name##.")}</span>
        </div>
      {:else}
        <div class="field">
          <label for="mail-host">{t("Mail server")}</label>
          <input id="mail-host" type="text" autocomplete="off" bind:value={host} placeholder={t("smtp.yourcompany.in")} />
        </div>
        <div class="field">
          <label for="mail-port">{t("Port")}</label>
          <input id="mail-port" type="number" min="1" max="65535" bind:value={port} />
        </div>
        <div class="field">
          <label for="mail-security">{t("Security")}</label>
          <select id="mail-security" bind:value={security}>
            <option value="starttls">{t("STARTTLS (usually port 587)")}</option>
            <option value="tls">{t("TLS (usually port 465)")}</option>
          </select>
        </div>
        <div class="field">
          <label for="mail-user">{t("Username")}</label>
          <input id="mail-user" type="text" autocomplete="off" bind:value={username} placeholder={t("leave blank if the server needs no login")} />
        </div>
      {/if}
      <div class="field">
        <label for="mail-secret">{provider === "msg91" ? "MSG91 auth key" : "Password"}</label>
        <div class="sc-key-row">
          <input id="mail-secret" type={showSecret ? "text" : "password"} autocomplete="off" bind:value={secret}
            placeholder={secretStored ? `Stored ${own?.secretHint ?? ""}. Leave blank to keep it` : provider === "msg91" ? "auth key" : "password"} />
          <button type="button" class="btn sm" onclick={() => (showSecret = !showSecret)}>{showSecret ? "Hide" : "Show"}</button>
        </div>
        <span class="hint">{t("Stored sealed; never shown again, never logged, never in the audit trail.")}</span>
      </div>
      {#if own}
        <div class="field">
          <label for="mail-test-to">{t("Send the test email to")}</label>
          <input id="mail-test-to" type="email" autocomplete="email" bind:value={testTo} placeholder={rec?.verifiedAt ? "your recovery email, if blank" : "you@yourcompany.in"} />
          {#if !rec?.verifiedAt}<span class="hint">{t("You have no confirmed recovery email yet, so enter the address to send the test to.")}</span>{/if}
        </div>
      {/if}
      {#if msg}<p class="sc-msg sc-full" class:error={!msg.ok} role={msg.ok ? "status" : "alert"}>{msg.text}</p>{/if}
      {#if testedTo && rec?.email !== testedTo && rec?.pending !== testedTo}
        <div class="sc-banner sc-full recovery" role="status">
          <span>The test reached {testedTo}? Make it your recovery email, so you can reset your passkey yourself if you lose your device.</span>
          <button type="button" class="btn sm primary" disabled={!!busy} onclick={useAsRecovery}>{busy === "recovery" ? "Waiting for your passkey…" : "Use as my recovery email"}</button>
        </div>
      {/if}
      <div class="sc-actions">
        {#if own}
          {#if !compact}<button type="button" class="btn quiet danger" disabled={!!busy} onclick={remove}>{busy === "remove" ? "Waiting for your passkey…" : "Remove"}</button>{/if}
          <button type="button" class="btn" disabled={!!busy || (!rec?.verifiedAt && !testTo.trim())} onclick={test}>{busy === "test" ? "Sending…" : "Send test email"}</button>
        {/if}
        <button type="button" class="btn primary" disabled={!!busy || !from.trim() || (provider === "msg91" ? !templateId.trim() || (!secretStored && !secret.trim()) : !host.trim())} onclick={save}>{busy === "save" ? "Waiting for your passkey…" : "Save service"}</button>
      </div>
    </div>
  </div>
</section>

<style>
  .recovery { display: flex; gap: 10px; align-items: center; flex-wrap: wrap; justify-content: space-between; }
  .recovery span { flex: 1 1 320px; }
</style>
