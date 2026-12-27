<script lang="ts">
  import { useT } from "$lib/i18n";
  const t = useT();
  /** ORG-12: new-business setup, step 2 — the model provider, message service and OTP service (all optional). */
  import LlmProvider from "$lib/components/LlmProvider.svelte";
  import MailService from "../../settings/admin/MailService.svelte";
  import OtpService from "../../settings/admin/OtpService.svelte";

  let { data } = $props();
  let changed = $state<typeof data.integrations | null>(null);
  const view = $derived(changed ?? data.integrations);
  const onchange = (v: typeof data.integrations) => (changed = v);

  const done = $derived([view.llmReadiness?.ready, !!view.mail, !!view.otp].filter(Boolean).length);
</script>

<svelte:head><title>{t("Connect your services · Q-Kuber")}</title></svelte:head>

<div class="wrap">
  <div class="intro">
    <div class="eyebrow">{t("Step 2 of 2 · Your books are open")}</div>
    <h1>{t("Connect your services.")}</h1>
    <p class="muted">
      {t("Each business uses its own accounts: its own AI model key, its own mail service and its own SMS service for one-time codes. Keys are sealed with this workspace's own key, never shown again, and every change is confirmed with your passkey and recorded. Everything here is optional, and you can change it later under Settings → Admin.")}
    </p>
  </div>

  <ol class="steps">
    <li>
      <h2 class="step-h">AI model <span class="opt">{t("Optional")}</span></h2>
      <p class="faint small">{t("Without one, Q-Kuber's agent answers with its built-in finance rules and scanned documents are kept but not read.")}</p>
      <LlmProvider {view} {onchange} compact />
    </li>
    <li>
      <h2 class="step-h">Email <span class="opt">{t("Optional")}</span></h2>
      <p class="faint small">
        {view.platform.mailFallback && view.platform.mailAvailable
          ? "Without one, passkey reset links go out through the platform's mail service."
          : "Without one, reset by email is unavailable: if you lose your passkey, only the platform operator can restore your access."}
      </p>
      <MailService {view} {onchange} recovery={data.recovery} compact />
    </li>
    <li>
      <h2 class="step-h">SMS one-time codes <span class="opt">{t("Optional")}</span></h2>
      <p class="faint small">{t("For confirming mobile numbers by OTP. The same MSG91 auth key as email works.")}</p>
      <OtpService {view} {onchange} compact />
    </li>
  </ol>

  <div class="actions">
    <span class="faint small">{done} of 3 connected</span>
    <a class="btn quiet" href="/">{done ? "Finish later" : "Skip for now"}</a>
    <a class="btn primary" href="/">{t("Go to my books")}</a>
  </div>
</div>

<style>
  .wrap { max-width: 880px; margin: 0 auto; padding: 72px 24px; }
  .intro { margin-bottom: 28px; }
  .intro h1 { margin: 8px 0 12px; font-size: 48px; }
  .steps { list-style: none; margin: 0; padding: 0; display: grid; gap: 28px; }
  .step-h { font-family: var(--serif); font-size: 24px; margin: 0 0 4px; }
  .opt { font-family: var(--sans, inherit); font-size: 12.5px; font-weight: 500; color: var(--text-3); margin-left: 6px; }
  .small { font-size: 12.5px; margin: 0 0 10px; }
  .actions { display: flex; justify-content: flex-end; align-items: center; gap: 12px; margin-top: 28px; flex-wrap: wrap; }
  @media (max-width: 700px) { .wrap { padding: 40px 16px; } .intro h1 { font-size: 36px; } }
</style>
