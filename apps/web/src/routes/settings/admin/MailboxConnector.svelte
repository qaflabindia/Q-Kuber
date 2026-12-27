<script lang="ts">
  import { useT } from "$lib/i18n";
  const t = useT();
  /**
   * The approved mailbox connector: one IMAP mailbox and the senders Q-Kuber may read (the bank and UPI
   * alert addresses). Q-Kuber opens the folder read-only, reads only those senders' new mail, and turns
   * each completed debit or credit alert into a provisional capture that a bank statement confirms.
   */
  import { MAILBOX_LIMITS, type IntegrationsView } from "@kuber/contracts/integrations";
  import { confirmWithPasskey } from "$lib/stepup";
  import { date } from "$lib/format";

  let { view, defaultBook, onchange }: { view: IntegrationsView; defaultBook: string | null; onchange: (v: IntegrationsView) => void } = $props();

  const own = $derived(view.mailbox ?? null);
  let host = $state(""), port = $state(993), security = $state<"tls" | "starttls">("tls"), username = $state(""), folder = $state("INBOX");
  let bookId = $state(""), sendersText = $state(""), enabled = $state(true);
  let secret = $state(""), showSecret = $state(false);
  let busy = $state<string | null>(null);
  let msg = $state<{ text: string; ok: boolean } | null>(null);

  $effect(() => {
    host = own?.config.host ?? ""; port = own?.config.port ?? 993; security = own?.config.security ?? "tls"; username = own?.config.username ?? "";
    folder = own?.config.folder ?? "INBOX"; bookId = own?.config.bookId ?? defaultBook ?? ""; sendersText = (own?.config.senders ?? []).join("\n");
    enabled = own?.config.enabled ?? true;
  });
  const senders = $derived(sendersText.split(/[\n,]/).map((s) => s.trim().toLowerCase()).filter(Boolean));
  const sameMailbox = $derived(!!own && own.config.host === host.trim().toLowerCase() && own.config.username === username.trim() && own.config.port === Number(port));
  const secretStored = $derived(sameMailbox && !!own?.hasSecret);

  async function post(body: Record<string, unknown>) {
    const res = await fetch("/settings/admin/integrations", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ kind: "mailbox", ...body }) });
    const out = await res.json().catch(() => null);
    if (!res.ok) throw new Error((out as { message?: string } | null)?.message ?? "That did not work.");
    return out;
  }
  async function reload() {
    const res = await fetch("/settings/admin/integrations").catch(() => null);
    if (res?.ok) onchange(await res.json());
  }

  async function save() {
    busy = "save"; msg = null;
    const refused = await confirmWithPasskey();
    if (refused) { busy = null; msg = { text: refused, ok: false }; return; }
    const settings = { provider: "imap", host: host.trim(), port: Number(port), security, username: username.trim(), folder: folder.trim(), bookId: bookId.trim(),
      senders, enabled, ...(secret ? { password: secret } : {}) };
    try {
      onchange(await post({ action: "save", expectedVersion: own?.version ?? 0, settings }) as IntegrationsView);
      secret = ""; showSecret = false;
      msg = { text: enabled ? "Approved. Check the connection, then read now or let Q-Kuber read on its schedule." : "Saved, paused. Q-Kuber reads nothing until you switch it on.", ok: true };
    } catch (e) { msg = { text: e instanceof Error ? e.message : String(e), ok: false }; }
    busy = null;
  }

  async function act(action: "test" | "run") {
    busy = action; msg = null;
    try {
      const r = await post({ action }) as { ok: boolean; detail: string };
      msg = { text: r.detail, ok: r.ok };
      await reload();
    } catch (e) { msg = { text: e instanceof Error ? e.message : String(e), ok: false }; }
    busy = null;
  }

  async function remove() {
    busy = "remove"; msg = null;
    const refused = await confirmWithPasskey();
    if (refused) { busy = null; msg = { text: refused, ok: false }; return; }
    try {
      onchange(await post({ action: "remove", expectedVersion: own?.version }) as IntegrationsView);
      msg = { text: "Removed. Q-Kuber no longer reads this mailbox, and its password is erased.", ok: true };
    } catch (e) { msg = { text: e instanceof Error ? e.message : String(e), ok: false }; }
    busy = null;
  }
</script>

<section class="panel block sc" id="mailbox" aria-labelledby="mailbox-h">
  <div class="sc-head"><h2 id="mailbox-h">{t("Mailbox for bank alerts")}</h2><span class="sc-tag">{t("Approved connector")}</span></div>
  <div class="sc-body">
    <p class="sc-lead">
      Q-Kuber reads debit and credit alerts from the senders you name here, and nothing else in the mailbox. It opens the folder read-only, so nothing is marked read,
      moved or deleted, and it reads only mail from the last {MAILBOX_LIMITS.lookbackDays} days that it has not read before. Each alert becomes a provisional entry that your
      bank statement confirms. Use a dedicated alerts mailbox, or the finance inbox with an app password. Captures are recorded as the person who approves the mailbox.
    </p>
    {#if own}
      <dl class="sc-facts">
        <div><dt>{t("State")}</dt>
          <dd><span class="pill" class:sage={own.config.enabled && own.status.ok !== false} class:clay={own.status.ok === false}>
            {!own.config.enabled ? "Paused" : own.status.ok === false ? "Needs attention" : "Reading"}</span></dd></div>
        <div><dt>{t("Approved by")}</dt><dd><span class="sc-detail" title={own.updatedBy}>{own.updatedBy}</span><span class="sc-detail faint">{date(own.updatedAt)}</span></dd></div>
        <div><dt>{t("Last read")}</dt>
          <dd><span class="sc-detail">{own.status.lastRunAt ? `${date(own.status.lastRunAt)} · ${own.status.captured} captured` : "Not yet"}</span></dd></div>
        <div><dt>{t("Captured in total")}</dt><dd><span class="sc-detail">{own.status.totalCaptured}</span></dd></div>
      </dl>
      {#if own.status.detail}<p class="sc-msg" class:error={own.status.ok === false}>{own.status.detail}</p>{/if}
    {/if}

    <div class="sc-form">
      <div class="field">
        <label for="mb-host">{t("IMAP server")}</label>
        <input id="mb-host" type="text" autocomplete="off" bind:value={host} placeholder={t("imap.gmail.com, outlook.office365.com, imap.zoho.in")} />
      </div>
      <div class="pair">
        <div class="field">
          <label for="mb-port">{t("Port")}</label>
          <input id="mb-port" type="number" min="1" max="65535" bind:value={port} />
        </div>
        <div class="field">
          <label for="mb-security">{t("Security")}</label>
          <select id="mb-security" bind:value={security}>
            <option value="tls">{t("TLS (usually port 993)")}</option>
            <option value="starttls">{t("STARTTLS (usually port 143)")}</option>
          </select>
        </div>
      </div>
      <div class="field">
        <label for="mb-user">{t("Account")}</label>
        <input id="mb-user" type="text" autocomplete="off" bind:value={username} placeholder={t("alerts@yourcompany.in")} />
      </div>
      <div class="field">
        <label for="mb-secret">{t("App password")}</label>
        <div class="sc-key-row">
          <input id="mb-secret" type={showSecret ? "text" : "password"} autocomplete="off" bind:value={secret}
            placeholder={secretStored ? `Stored ${own?.secretHint ?? ""}. Leave blank to keep it` : "an app password for this mailbox"} />
          <button type="button" class="btn sm" onclick={() => (showSecret = !showSecret)}>{showSecret ? "Hide" : "Show"}</button>
        </div>
        <span class="hint">{t("Stored sealed; never shown again, never logged, never in the audit trail. Changing the server or account needs it again.")}</span>
      </div>
      <div class="field">
        <label for="mb-folder">{t("Folder")}</label>
        <input id="mb-folder" type="text" autocomplete="off" bind:value={folder} placeholder={t("INBOX")} />
      </div>
      <div class="field">
        <label for="mb-book">{t("Book the captures go to")}</label>
        <input id="mb-book" type="text" autocomplete="off" bind:value={bookId} placeholder={t("main")} />
      </div>
      <div class="field sc-full">
        <label for="mb-senders">{t("Approved senders")}</label>
        <textarea id="mb-senders" rows="4" bind:value={sendersText} placeholder={"alerts@hdfcbank.net\n@icicibank.com"}></textarea>
        <span class="hint">One per line: an address, or @domain for anyone at that domain. Up to {MAILBOX_LIMITS.senders}. Mail from anyone else is never opened.</span>
      </div>
      <label class="sc-opt sc-full"><input type="checkbox" bind:checked={enabled} /> {t("Read this mailbox (untick to pause)")}</label>
      {#if msg}<p class="sc-msg sc-full" class:error={!msg.ok} role={msg.ok ? "status" : "alert"}>{msg.text}</p>{/if}
      <div class="sc-actions">
        {#if own}
          <button type="button" class="btn quiet danger" disabled={!!busy} onclick={remove}>{busy === "remove" ? "Waiting for your passkey…" : "Remove"}</button>
          <button type="button" class="btn" disabled={!!busy} onclick={() => act("test")}>{busy === "test" ? "Checking…" : "Check connection"}</button>
          <button type="button" class="btn" disabled={!!busy || !own.config.enabled} onclick={() => act("run")}>{busy === "run" ? "Reading…" : "Read now"}</button>
        {/if}
        <button type="button" class="btn primary" disabled={!!busy || !host.trim() || !username.trim() || !bookId.trim() || !senders.length || (!secretStored && !secret)} onclick={save}>
          {busy === "save" ? "Waiting for your passkey…" : own ? "Save mailbox" : "Approve mailbox"}</button>
      </div>
    </div>
  </div>
</section>

<style>
  .pair { display: grid; grid-template-columns: minmax(0, 0.7fr) minmax(0, 1.3fr); gap: 12px; }
  textarea { resize: vertical; }
  @media (max-width: 560px) { .pair { grid-template-columns: minmax(0, 1fr); } }
</style>
