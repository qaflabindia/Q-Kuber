<script lang="ts">
  import { useT } from "$lib/i18n";
  const tx = useT();
  import { enhance } from "$app/forms";
  import { invalidateAll } from "$app/navigation";
  import { date } from "$lib/format";
  import Icon from "$lib/components/Icon.svelte";
  import LlmProvider from "$lib/components/LlmProvider.svelte";
  import MailService from "./MailService.svelte";
  import MailboxConnector from "./MailboxConnector.svelte";
  import OtpService from "./OtpService.svelte";
  import KeyStore from "./KeyStore.svelte";
  import Backups from "./Backups.svelte";

  let { data, form } = $props();

  let busy = $state<string | null>(null);
  const act = (key: string) => () => {
    busy = key;
    return async ({ result, update }: { result: { type: string }; update: (o?: { reset?: boolean }) => Promise<void> }) => {
      busy = null;
      await update({ reset: result.type === "success" });
    };
  };
  type Result = { action?: string; deviceId?: string; message?: string; ok?: boolean };
  const msgFor = (action: string) => { const f = form as Result | null | undefined; return f?.action === action && f.message ? { text: f.message, ok: !!f.ok } : null; };

  const admin = $derived((form as { admin?: typeof data.admin } | undefined)?.admin ?? data.admin);
  let approveProcessing = $state(false);
  let changed = $state<typeof data.integrations | null>(null);
  const integrations = $derived(changed ?? data.integrations);
  $effect(() => { approveProcessing = !!admin.processingApproval; });

  const active = $derived(data.devices.filter((d) => !d.revokedAt));
  const revoked = $derived(data.devices.filter((d) => d.revokedAt));
  const canRevoke = (principal: string) => data.canManageMembers || principal === data.me.principal;

  const ROLE: Record<string, string> = { superuser: "Superuser", admin: "Admin", system_owner: "System Owner", controller: "Controller" };
  const roleName = $derived.by(() => { const r = data.me.principal.split(":")[0]; return ROLE[r] ?? r.charAt(0).toUpperCase() + r.slice(1).replace(/_/g, " "); });

  /** On this page: every card, in page order; the one in view is marked as current. */
  const sections = $derived([
    { id: "keys", label: "Keys" },
    { id: "backups", label: "Backups" },
    { id: "llm", label: "Model provider" },
    { id: "agent", label: "Agent limits" },
    { id: "ai", label: "AI and documents" },
    { id: "mail", label: "Message service" },
    { id: "otp", label: "OTP service" },
    { id: "mailbox", label: "Bank alert mailbox" },
    ...(data.canSeeDevices ? [{ id: "devices", label: "Paired devices" }] : []),
  ]);
  let current = $state("keys");
  $effect(() => {
    const els = sections.map((s) => document.getElementById(s.id)).filter((e): e is HTMLElement => !!e);
    if (!els.length || typeof IntersectionObserver === "undefined") return;
    const seen = new Map<string, boolean>();
    const io = new IntersectionObserver((entries) => {
      for (const e of entries) seen.set(e.target.id, e.isIntersecting);
      const first = sections.find((s) => seen.get(s.id));
      if (first) current = first.id;
    }, { rootMargin: "-120px 0px -55% 0px" });
    els.forEach((e) => io.observe(e));
    return () => io.disconnect();
  });
</script>

<svelte:head><title>{tx("Admin settings · Q-Kuber")}</title></svelte:head>

<header class="top">
  <div class="eyebrow">Workspace · {roleName}</div>
  <h1>{tx("Admin settings")}</h1>
  <p class="muted lead">This workspace's own model provider, message and OTP services, which features use the model, and every device paired to this workspace. Who approves what, and up to which amount, stays under <a href="/settings/members">{tx("Members and access")}</a>. Agent skills have <a href="/settings/skills">{tx("their own page")}</a>.</p>
</header>

<nav class="sc-toc" aria-label={tx("On this page")}>
  <ul>
    {#each sections as s (s.id)}<li><a href="#{s.id}" aria-current={current === s.id ? "true" : undefined} onclick={() => (current = s.id)}>{s.label}</a></li>{/each}
  </ul>
</nav>

<KeyStore view={data.keyStore} />

<Backups view={data.snapshots} />

<LlmProvider view={integrations} onchange={(v) => (changed = v)} storedKeys={data.keyStore.keys.map((k) => k.name)} />

<section class="panel block sc" id="agent" aria-labelledby="agent-h" data-req="AGT-37">
  <div class="sc-head"><h2 id="agent-h">{tx("Agent limits")}</h2></div>
  <div class="sc-body">
    <p class="sc-lead">
      {tx("The agent keeps working on a task until its goal is met, changing approach after each failed attempt. It stops early only when it needs a person: a key, billing, an approval or an answer. These two brakes are the only other things that pause it, and when one does, the task says so and waits for you.")}
    </p>
    <form method="POST" action="?/updateAgentLimits" class="sc-form" use:enhance={act("updateAgentLimits")}>
      <div class="field">
        <label for="agentTokensPerDay">{tx("Daily model token allowance")}</label>
        <input id="agentTokensPerDay" name="agentTokensPerDay" type="text" inputmode="numeric" autocomplete="off" placeholder={tx("No limit")} value={admin.agentTokensPerDay ?? ""} />
        <span class="hint">{tx("Tokens this workspace may send to its model provider each day (resets 00:00 UTC). From 10,000 to 1,000,000,000. Empty means no limit.")}</span>
      </div>
      <div class="field">
        <label for="agentStallRounds">{tx("Rounds without progress before asking you")}</label>
        <input id="agentStallRounds" name="agentStallRounds" type="text" inputmode="numeric" autocomplete="off" placeholder="3" value={admin.agentStallRounds ?? ""} />
        <span class="hint">{tx("A round is one stretch of work. If this many in a row produce no new result and finish no step, even after changing approach, the task pauses and tells you what it tried. From 1 to 20. Empty uses 3.")}</span>
      </div>
      <fieldset class="sc-group">
        <legend>{tx("Development mode")}</legend>
        <label class="sc-opt"><input type="checkbox" name="developmentUsesProvider" checked={admin.developmentUsesProvider} /> {tx("Development mode uses the model provider above")}</label>
        <span class="hint">{tx("Off: Development mode reasons with the small model inside this Docker instance, so source code never leaves it, but that model is too weak for most development work. On: it uses the model provider above, so source code and command output are sent to that provider (under the same processing approval).")}</span>
      </fieldset>
      {#if msgFor("updateAgentLimits")}<p class="sc-msg sc-full" class:error={!msgFor("updateAgentLimits")?.ok} role={msgFor("updateAgentLimits")?.ok ? "status" : "alert"}>{msgFor("updateAgentLimits")?.text}</p>{/if}
      <div class="sc-actions">
        <button class="btn primary" disabled={busy === "updateAgentLimits"}>{busy === "updateAgentLimits" ? "Saving…" : "Save agent limits"}</button>
      </div>
    </form>
  </div>
</section>

<section class="panel block sc" id="ai" aria-labelledby="ai-h">
  <div class="sc-head"><h2 id="ai-h">{tx("AI and document understanding")}</h2></div>
  <div class="sc-body">
    <p class="sc-lead">
      Scanning a bill, classifying an unrecognised statement line and the agent all use the model provider above. Nothing is
      sent until a provider is saved <strong>{tx("and")}</strong> processing is approved below: the toggles alone do nothing without
      that approval, and the approval alone does nothing without a provider.
    </p>

    <dl class="sc-facts">
      <div>
        <dt>{tx("Processing approval")}</dt>
        <dd>
          {#if admin.processingApproval}
            <span class="pill sage">{tx("Approved")}</span>
            <span class="sc-detail">by <span title={admin.processingApproval.by}>{admin.processingApproval.by}</span> · data location {admin.processingApproval.location.toUpperCase().replaceAll(",", ", ")} · {date(admin.processingApproval.at)}</span>
          {:else}
            <span class="pill clay">{tx("Not approved")}</span>
          {/if}
        </dd>
      </div>
      <div><dt>{tx("Document scan (OCR)")}</dt><dd><span class="pill" class:sage={admin.llmDocumentsEnabled}>{admin.llmDocumentsEnabled ? "On" : "Off"}</span></dd></div>
      <div><dt>{tx("Statement-line classification")}</dt><dd><span class="pill" class:sage={admin.llmClassifyEnabled}>{admin.llmClassifyEnabled ? "On" : "Off"}</span></dd></div>
      <div><dt>{tx("Posted transaction edits")}</dt><dd><span class="pill" class:sage={admin.allowPostedTransactionEdits} class:clay={!admin.allowPostedTransactionEdits}>{admin.allowPostedTransactionEdits ? "Allowed" : "Locked"}</span></dd></div>
    </dl>

    <form method="POST" action="?/updateAi" class="sc-form" use:enhance={act("updateAi")}>
      <fieldset class="sc-group">
        <legend>{tx("Features")}</legend>
        <label class="sc-opt"><input type="checkbox" name="llmDocumentsEnabled" checked={admin.llmDocumentsEnabled} /> {tx("Scan bills, invoices and GRNs")}</label>
        <label class="sc-opt"><input type="checkbox" name="llmClassifyEnabled" checked={admin.llmClassifyEnabled} /> {tx("Classify statement lines rules and history can't place")}</label>
        <label class="sc-opt"><input type="checkbox" name="allowPostedTransactionEdits" checked={admin.allowPostedTransactionEdits} /> {tx("Allow controlled edits to posted transactions")}</label>
        <span class="hint">{tx("Edits never overwrite history: Q-Kuber records a reversal, replacement and reason. Only Controllers and Superusers can perform them.")}</span>
      </fieldset>

      <fieldset class="sc-group" data-req="TAGOF-D12">
        <legend>{tx("Processing approval")}</legend>
        <label class="sc-opt"><input type="checkbox" name="approveProcessing" bind:checked={approveProcessing} disabled={!!admin.processingApproval} /> {tx("I approve sending book data to a model")}</label>
        {#if approveProcessing && !admin.processingApproval}
          <div class="field sc-indent">
            <label for="location">{tx("Data location")}</label>
            <input id="location" name="location" type="text" autocomplete="off" placeholder={tx("in")} maxlength="80" required />
            <span class="hint">{tx("A country code, optionally with a region: in, us, eu, ap-south-1. Several, separated by commas: us, in (voice in English goes to the US, Indian languages to India).")}</span>
          </div>
        {/if}
        {#if admin.processingApproval}
          <label class="sc-opt small"><input type="checkbox" name="withdrawApproval" /> {tx("Withdraw this approval")}</label>
        {/if}
        <span class="hint">{tx("You are recorded as the approver, with the date and the data location.")}</span>
      </fieldset>

      {#if msgFor("updateAi")}<p class="sc-msg sc-full" class:error={!msgFor("updateAi")?.ok} role={msgFor("updateAi")?.ok ? "status" : "alert"}>{msgFor("updateAi")?.text}</p>{/if}
      <div class="sc-actions">
        <button class="btn primary" disabled={busy === "updateAi"}>{busy === "updateAi" ? "Saving…" : "Save AI settings"}</button>
      </div>
    </form>
  </div>
</section>

<MailService view={integrations} recovery={data.recovery} onchange={(v) => (changed = v)} />

<OtpService view={integrations} onchange={(v) => (changed = v)} />

<MailboxConnector view={integrations} defaultBook={data.defaultBook} onchange={(v) => (changed = v)} />

{#if data.canSeeDevices}
<section class="block sc-section" id="devices" aria-labelledby="devices-h">
  <div class="section-head"><h2 id="devices-h">{active.length} paired {active.length === 1 ? "device" : "devices"}</h2><span class="faint small">{tx("Phones running the Q-Kuber app")}</span></div>
  {#if !data.devices.length}
    <div class="panel empty"><p class="small muted">{tx("No device has been paired yet. Pair one from Members & access.")}</p></div>
  {:else}
    <ul class="list">
      {#each active as d (d.deviceId)}
        <li class="panel device">
          <div class="d-id">
            <h3>{d.name}</h3>
            <div class="mono faint small">{d.principal}</div>
          </div>
          <div class="pills">
            <span class="pill sage"><span class="dot"></span>Active</span>
            <span class="pill">Paired {date(d.createdAt)}</span>
          </div>
          {#if canRevoke(d.principal)}
            <form method="POST" action="?/revokeDevice" class="revoke-form" use:enhance={act(`revoke-${d.deviceId}`)}>
              <input type="hidden" name="deviceId" value={d.deviceId} />
              <button class="btn quiet danger" disabled={busy === `revoke-${d.deviceId}`}>{busy === `revoke-${d.deviceId}` ? "Revoking…" : "Revoke"}</button>
            </form>
          {/if}
          {#if msgFor("revokeDevice") && (form as Result)?.deviceId === d.deviceId}<p class="small error" role="alert">{msgFor("revokeDevice")?.text}</p>{/if}
        </li>
      {/each}
      {#each revoked as d (d.deviceId)}
        <li class="panel device revoked">
          <div class="d-id">
            <h3>{d.name}</h3>
            <div class="mono faint small">{d.principal}</div>
          </div>
          <span class="pill clay">Revoked {date(d.revokedAt ?? "")}</span>
        </li>
      {/each}
    </ul>
  {/if}
</section>
{/if}

<style>
  .top { margin-bottom: 20px; }
  .top h1 { margin: 4px 0 8px; }
  .top p { margin: 0; }
  .lead { max-width: 78ch; line-height: 1.55; }
  .lead a { color: var(--brass-2); text-decoration: underline; text-underline-offset: 2px; }
  .sc-section { scroll-margin-top: 72px; }
  .section-head { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: baseline; gap: 4px 16px; margin: 28px 0 12px; }
  .list { list-style: none; margin: 0; padding: 0; display: grid; gap: 10px; }
  .device { padding: 14px 20px; display: flex; align-items: center; gap: 10px 16px; flex-wrap: wrap; }
  .device.revoked { opacity: 0.6; }
  .d-id { flex: 1 1 220px; min-width: 0; }
  .d-id h3 { margin: 0 0 2px; font-size: 15px; overflow-wrap: anywhere; }
  .mono { font-family: ui-monospace, "SF Mono", Menlo, Consolas, monospace; overflow-wrap: anywhere; }
  .pills { display: flex; gap: 6px; flex-wrap: wrap; }
  .pills .dot { margin-right: 2px; }
  .btn.danger { color: var(--clay); }
  .empty { padding: 20px; }
  .error { color: var(--clay); }
  @media (max-width: 900px) { .sc-section { scroll-margin-top: 120px; } }
</style>
