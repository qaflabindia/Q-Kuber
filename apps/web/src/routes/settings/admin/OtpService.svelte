<script lang="ts">
  import { useT } from "$lib/i18n";
  const t = useT();
  /** The workspace's OTP service: one-time codes by SMS through MSG91 (template, code rules, auth key write-only). */
  import { OTP_PROVIDERS, type IntegrationsView } from "@kuber/contracts/integrations";
  import { confirmWithPasskey } from "$lib/stepup";
  import { date } from "$lib/format";

  let { view, onchange, compact = false }: { view: IntegrationsView; onchange: (v: IntegrationsView) => void; compact?: boolean } = $props();

  const own = $derived(view.otp ?? null);
  let templateId = $state(""), codeLength = $state(6), expiryMinutes = $state(10);
  let apiKey = $state(""), showKey = $state(false);
  let mobile = $state(""), code = $state(""), codeSent = $state(false);
  let busy = $state<string | null>(null);
  let msg = $state<{ text: string; ok: boolean } | null>(null);

  $effect(() => {
    templateId = own?.config.templateId ?? ""; codeLength = own?.config.codeLength ?? 6; expiryMinutes = own?.config.expiryMinutes ?? 10;
  });
  const info = OTP_PROVIDERS[0]!;
  const keyStored = $derived(!!own?.hasSecret);

  async function post(body: Record<string, unknown>) {
    const res = await fetch("/settings/admin/integrations", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ kind: "otp", ...body }) });
    const out = await res.json().catch(() => null);
    if (!res.ok) throw new Error((out as { message?: string } | null)?.message ?? "That did not work.");
    return out;
  }
  const refresh = async () => { const r = await fetch("/settings/admin/integrations").catch(() => null); if (r?.ok) onchange(await r.json()); };

  async function save() {
    busy = "save"; msg = null;
    const refused = await confirmWithPasskey();
    if (refused) { busy = null; msg = { text: refused, ok: false }; return; }
    try {
      onchange(await post({ action: "save", expectedVersion: own?.version ?? 0, settings: {
        provider: "msg91", templateId: templateId.trim(), codeLength: Number(codeLength), expiryMinutes: Number(expiryMinutes), ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}) } }) as IntegrationsView);
      apiKey = ""; showKey = false;
      msg = { text: "Saved. Send a test code to your own mobile to confirm it works.", ok: true };
    } catch (e) { msg = { text: e instanceof Error ? e.message : String(e), ok: false }; }
    busy = null;
  }

  async function send() {
    busy = "send"; msg = null;
    try {
      const r = await post({ action: "test", mobile: mobile.trim() }) as { ok: boolean; detail: string };
      codeSent = r.ok; msg = { text: r.detail, ok: r.ok };
      if (!r.ok) await refresh();
    } catch (e) { msg = { text: e instanceof Error ? e.message : String(e), ok: false }; }
    busy = null;
  }

  async function verify() {
    busy = "verify"; msg = null;
    try {
      const r = await post({ action: "verify", mobile: mobile.trim(), code: code.trim() }) as { ok: boolean; detail: string };
      msg = { text: r.detail, ok: r.ok };
      if (r.ok) { codeSent = false; code = ""; }
      await refresh();
    } catch (e) { msg = { text: e instanceof Error ? e.message : String(e), ok: false }; }
    busy = null;
  }

  async function remove() {
    busy = "remove"; msg = null;
    const refused = await confirmWithPasskey();
    if (refused) { busy = null; msg = { text: refused, ok: false }; return; }
    try { onchange(await post({ action: "remove", expectedVersion: own?.version }) as IntegrationsView); msg = { text: "Removed.", ok: true }; }
    catch (e) { msg = { text: e instanceof Error ? e.message : String(e), ok: false }; }
    busy = null;
  }
</script>

<section class="panel block sc" id="otp" aria-labelledby="otp-h" data-req="ORG-11">
  <div class="sc-head"><h2 id="otp-h">{t("OTP service")}</h2><span class="sc-tag">{t("SMS one-time codes")}</span></div>
  <div class="sc-body">
    <p class="sc-lead">
      {t("One-time codes by SMS, through this workspace's own MSG91 account. Q-Kuber makes each code, keeps only its hash until it expires, and uses it to confirm a mobile number belongs to someone. Signing in stays with passkeys, which cannot be phished or SIM-swapped.")}
    </p>
    <dl class="sc-facts">
      <div><dt>{t("In use now")}</dt>
        <dd><span class="pill" class:sage={!!own && own.hasSecret} class:clay={!own}>{own ? "This workspace's own MSG91" : "None"}</span></dd></div>
      {#if own}
        <div><dt>{t("Auth key")}</dt><dd><span class="pill" class:sage={own.hasSecret}>{own.hasSecret ? "Stored" : "None"}</span>{#if own.hasSecret && own.secretHint}<span class="sc-detail mono">{own.secretHint}</span>{/if}</dd></div>
        <div><dt>{t("Last check")}</dt>
          <dd>{#if own.lastTest}<span class="pill" class:sage={own.lastTest.ok} class:clay={!own.lastTest.ok}>{own.lastTest.ok ? "Code confirmed" : "Failed"}</span><span class="sc-detail">{date(own.lastTest.at)}</span>
          {:else}<span class="pill">{t("Not checked")}</span>{/if}</dd></div>
        {#if !compact}<div><dt>{t("Last changed")}</dt><dd><span class="sc-detail" title={own.updatedBy}>{own.updatedBy}</span><span class="sc-detail faint">{date(own.updatedAt)}</span></dd></div>{/if}
      {/if}
    </dl>

    <div class="sc-form">
      <div class="field">
        <label for="otp-template">{t("MSG91 OTP template id")}</label>
        <input id="otp-template" type="text" autocomplete="off" bind:value={templateId} placeholder={t("64f0c1…")} />
        <span class="hint">{info.note}</span>
      </div>
      <div class="pair">
        <div class="field"><label for="otp-length">{t("Code length")}</label><input id="otp-length" type="number" min="4" max="8" bind:value={codeLength} /></div>
        <div class="field"><label for="otp-expiry">{t("Expires after (minutes)")}</label><input id="otp-expiry" type="number" min="1" max="30" bind:value={expiryMinutes} /></div>
      </div>
      <div class="field">
        <label for="otp-key">{t("MSG91 auth key")}</label>
        <div class="sc-key-row">
          <input id="otp-key" type={showKey ? "text" : "password"} autocomplete="off" bind:value={apiKey} placeholder={keyStored ? `Stored ${own?.secretHint ?? ""}. Leave blank to keep it` : "MSG91 auth key"} />
          <button type="button" class="btn sm" onclick={() => (showKey = !showKey)}>{showKey ? "Hide" : "Show"}</button>
        </div>
        <span class="hint">{t("Sealed with this workspace's key, never shown again or logged; only its last four characters are shown.")}</span>
      </div>
      <div class="sc-actions">
        {#if own && !compact}<button type="button" class="btn quiet danger" disabled={!!busy} onclick={remove}>{busy === "remove" ? "Waiting for your passkey…" : "Remove"}</button>{/if}
        <button type="button" class="btn primary" disabled={!!busy || !templateId.trim() || (!keyStored && !apiKey.trim())} onclick={save}>{busy === "save" ? "Waiting for your passkey…" : "Save OTP service"}</button>
      </div>

      {#if own}
        <div class="field sc-full test">
          <label for="otp-mobile">{t("Test it: your mobile number")}</label>
          <div class="sc-key-row test-row">
            <input id="otp-mobile" type="tel" autocomplete="tel" bind:value={mobile} placeholder="+91 98765 43210" />
            <button type="button" class="btn" disabled={!!busy || mobile.trim().length < 10} onclick={send}>{busy === "send" ? "Sending…" : codeSent ? "Send again" : "Send a test code"}</button>
          </div>
          {#if codeSent}
            <div class="sc-key-row test-row">
              <input type="text" inputmode="numeric" autocomplete="one-time-code" maxlength="8" bind:value={code} placeholder={t("Code from the SMS")} aria-label={t("Code from the SMS")} />
              <button type="button" class="btn primary" disabled={!!busy || !/^\d{4,8}$/.test(code.trim())} onclick={verify}>{busy === "verify" ? "Checking…" : "Confirm code"}</button>
            </div>
          {/if}
        </div>
      {/if}
      {#if msg}<p class="sc-msg sc-full" class:error={!msg.ok} role={msg.ok ? "status" : "alert"}>{msg.text}</p>{/if}
    </div>
  </div>
</section>

<style>
  .pair { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 12px; }
  .test { gap: 8px; }
  .test-row { max-width: 520px; }
  @media (max-width: 560px) { .pair { grid-template-columns: minmax(0, 1fr); } }
</style>
