<script lang="ts">
  import { useT } from "$lib/i18n";
  const t = useT();
  /** ORG-08: the workspace's own model provider: provider, models, endpoint and key (write-only). */
  import { LLM_PROVIDERS, llmProvider, providerKeyName, type IntegrationsView } from "@kuber/contracts/integrations";
  import { invalidateAll } from "$app/navigation";
  import { confirmWithPasskey } from "$lib/stepup";
  import { date } from "$lib/format";

  /** `compact`: the new-business setup step (no tiers, no removal; the same save, check and approval). */
  /** `storedKeys`: names in the workspace's key store (Settings → Admin → Keys); a provider's key there is used when this form holds none. */
  let { view, onchange, compact = false, storedKeys = [] }: { view: IntegrationsView; onchange: (v: IntegrationsView) => void; compact?: boolean; storedKeys?: string[] } = $props();
  let location = $state("in");

  const own = $derived(view.llm);
  const choices = $derived(LLM_PROVIDERS.filter((p) => !p.privateOnly || view.platform.privateEndpoints));
  let provider = $state("");
  let model = $state("");
  let customModel = $state(false);
  let smallModel = $state("");
  let largeModel = $state("");
  let baseUrl = $state("");
  let apiKey = $state("");
  let showKey = $state(false);
  let tiers = $state(false);
  let busy = $state<string | null>(null);
  let msg = $state<{ text: string; ok: boolean } | null>(null);

  function modelOptions(id: string) {
    const selected = llmProvider(id);
    return selected ? [...new Set([selected.defaultModel, ...selected.models].filter(Boolean))] : [];
  }

  function loadProvider(id: string, saved: IntegrationsView["llm"]) {
    const selectedModel = saved?.config.model ?? llmProvider(id)?.defaultModel ?? "";
    provider = id;
    model = selectedModel;
    customModel = !modelOptions(id).includes(selectedModel);
    smallModel = saved?.config.smallModel ?? "";
    largeModel = saved?.config.largeModel ?? "";
    baseUrl = saved?.config.baseUrl ?? "";
    tiers = !!(saved?.config.smallModel || saved?.config.largeModel);
    apiKey = "";
    showKey = false;
  }

  $effect(() => {
    const saved = own;
    loadProvider(saved?.provider ?? "anthropic", saved);
  });
  const info = $derived(llmProvider(provider));
  const available = $derived(choices.some((p) => p.id === provider));
  const models = $derived(modelOptions(provider));
  const sameProvider = $derived(own?.provider === provider);
  const keyStored = $derived(sameProvider && !!own?.hasSecret);
  const keyName = $derived(providerKeyName(provider));
  const keyInStore = $derived(!!keyName && storedKeys.includes(keyName));

  function pick(id: string) {
    loadProvider(id, own?.provider === id ? own : null);
    msg = null;
  }

  function pickModel(id: string) {
    customModel = id === "";
    model = id;
  }

  async function post(body: Record<string, unknown>) {
    const res = await fetch("/settings/admin/integrations", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ kind: "llm", ...body }) });
    const out = await res.json().catch(() => null);
    if (!res.ok) throw new Error((out as { message?: string } | null)?.message ?? "That did not work.");
    return out;
  }

  async function save() {
    busy = "save"; msg = null;
    const refused = await confirmWithPasskey();
    if (refused) { busy = null; msg = { text: refused, ok: false }; return; }
    try {
      const v = await post({ action: "save", expectedVersion: own?.version ?? 0, settings: {
        provider, model: model.trim(), smallModel: tiers && smallModel.trim() ? smallModel.trim() : null, largeModel: tiers && largeModel.trim() ? largeModel.trim() : null,
        baseUrl: info?.baseUrl === "required" ? baseUrl.trim() : null, ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}) } }) as IntegrationsView;
      apiKey = ""; showKey = false;
      onchange(v);
    } catch (e) { msg = { text: e instanceof Error ? e.message : String(e), ok: false }; busy = null; return; }
    // Saving alone proves nothing about the key: check it straight away.
    await test("Saved. ");
  }

  async function test(prefix = "") {
    busy = "test"; msg = null;
    try {
      const r = await post({ action: "test" }) as { ok: boolean; detail: string };
      msg = { text: prefix + r.detail, ok: r.ok };
      const res = await fetch("/settings/admin/integrations").catch(() => null);
      if (res?.ok) onchange(await res.json());
    } catch (e) { msg = { text: prefix + (e instanceof Error ? e.message : String(e)), ok: false }; }
    busy = null;
  }

  /** TAGOF Domain 12: the caller approves sending this workspace's book data to its provider, at a data location. */
  async function approve() {
    busy = "approve"; msg = null;
    try {
      const res = await fetch("/settings/admin/processing", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ location: location.trim() }) });
      const out = await res.json().catch(() => null) as { message?: string } | null;
      if (!res.ok) throw new Error(out?.message ?? "That did not work.");
      const v = await fetch("/settings/admin/integrations").catch(() => null);
      if (v?.ok) onchange(await v.json());
      await invalidateAll();
      msg = { text: "Processing approved. The agent now uses this provider.", ok: true };
    } catch (e) { msg = { text: e instanceof Error ? e.message : String(e), ok: false }; }
    busy = null;
  }
  const readiness = $derived(view.llmReadiness);

  async function remove() {
    busy = "remove"; msg = null;
    const refused = await confirmWithPasskey();
    if (refused) { busy = null; msg = { text: refused, ok: false }; return; }
    try {
      onchange(await post({ action: "remove", expectedVersion: own?.version }) as IntegrationsView);
      msg = { text: view.platform.llmFallback ? "Removed. This workspace now uses the platform's model." : "Removed. Q-Kuber answers with its built-in rules until a provider is saved.", ok: true };
    } catch (e) { msg = { text: e instanceof Error ? e.message : String(e), ok: false }; }
    busy = null;
  }

  const effectiveText = $derived(view.effective.llm === "workspace" ? "This workspace's own provider"
    : view.effective.llm === "platform" ? "The platform's model (no provider of its own yet)" : "None: Q-Kuber answers with built-in rules");
</script>

<section class="panel block sc" id="llm" aria-labelledby="llm-h" data-req="ORG-08">
  <div class="sc-head"><h2 id="llm-h">{t("Model provider")}</h2></div>
  <div class="sc-body">
    <p class="sc-lead">
      {t("The agent, statement-line classification and document scanning use this workspace's own provider and key. Each workspace enters its own: nothing is shared with other workspaces, and calls are billed to this key.")}
    </p>
    <dl class="sc-facts">
      <div><dt>{t("In use now")}</dt>
        <dd><span class="pill" class:sage={view.effective.llm === "workspace"} class:clay={view.effective.llm === "none"}>{effectiveText}</span></dd></div>
      {#if own}
        <div><dt>{t("Key")}</dt>
          <dd><span class="pill" class:sage={own.hasSecret}>{own.hasSecret ? "Stored" : "None"}</span>{#if own.hasSecret && own.secretHint}<span class="sc-detail mono">{own.secretHint}</span>{/if}</dd></div>
        <div><dt>{t("Last check")}</dt>
          <dd>{#if own.lastTest}<span class="pill" class:sage={own.lastTest.ok} class:clay={!own.lastTest.ok}>{own.lastTest.ok ? "Connected" : "Failed"}</span><span class="sc-detail">{date(own.lastTest.at)}</span>
          {:else}<span class="pill">{t("Not checked")}</span>{/if}</dd></div>
        <div><dt>{t("Last changed")}</dt><dd><span class="sc-detail" title={own.updatedBy}>{own.updatedBy}</span><span class="sc-detail faint">{date(own.updatedAt)}</span></dd></div>
      {/if}
    </dl>
    {#if view.platform.legacyAnthropicKey}
      <p class="sc-banner" role="status">{t("An Anthropic key saved earlier on this page is still in use. Save a provider here to replace it; the earlier key is then removed.")}</p>
    {/if}
    {#if readiness}
      <div class="sc-banner readiness" class:sage={readiness.ready} class:clay={!readiness.ready} role="status" data-code={readiness.code}>
        <p class="readiness-text"><strong>{readiness.ready ? "Working" : "Not working yet"}</strong> · {readiness.message}</p>
        {#if readiness.code === "needs_approval"}
          <div class="approve-row">
            <label for="llm-location">{t("Data location")}</label>
            <input id="llm-location" type="text" autocomplete="off" maxlength="24" bind:value={location} placeholder={t("in")} />
            <button type="button" class="btn sm primary" disabled={!!busy || !/^[a-z]{2}(-[a-z0-9]+){0,3}$/i.test(location.trim())} onclick={approve}>{busy === "approve" ? "Approving…" : "I approve sending book data to this provider"}</button>
          </div>
          <span class="hint">{t("You are recorded as the approver, with today's date and this data location (a country code, e.g. in, us, eu).")}</span>
        {/if}
      </div>
    {:else if !own && !view.platform.llmFallback}
      <p class="sc-banner clay" role="status">{t("Save a provider and approve processing in Admin to enable AI features.")}</p>
    {/if}

    <div class="sc-form">
      <div class="field">
        <label for="llm-provider">{t("Provider")}</label>
        <select id="llm-provider" bind:value={() => provider, pick}>
          {#if provider && !available}<option value={provider} disabled>{info?.label ?? provider} (unavailable)</option>{/if}
          {#each choices as p (p.id)}<option value={p.id}>{p.label}</option>{/each}
        </select>
        {#if info && !info.documents}<span class="hint">Document scanning runs on Anthropic today; with {info.label} the agent and classification work and scanned documents are kept but not read.</span>{/if}
      </div>
      <div class="field">
        <label for="llm-model">{t("Standard model")}</label>
        <select id="llm-model" bind:value={() => customModel ? "" : model, pickModel}>
          {#each models as id (id)}<option value={id}>{id}</option>{/each}
          <option value="">{t("Enter a custom model ID")}</option>
        </select>
      </div>
      {#if customModel}
        <div class="field">
          <label for="llm-custom-model">{t("Custom model ID")}</label>
          <input id="llm-custom-model" type="text" autocomplete="off" bind:value={model} placeholder={t("Model ID from your provider")} />
        </div>
      {/if}
      {#if info?.baseUrl === "required"}
        <div class="field">
          <label for="llm-base">{t("Base URL")}</label>
          <input id="llm-base" type="text" autocomplete="off" bind:value={baseUrl} placeholder={info.privateOnly ? "http://ollama:11434" : "https://llm.yourcompany.in/v1"} />
          <span class="hint">{info.privateOnly ? "Your own server on this deployment's network." : "A public https address. Private and local addresses are refused."}</span>
        </div>
      {/if}
      <div class="field">
        <label for="llm-key">API key{info && !info.needsKey ? " (if the service needs one)" : ""}</label>
        <div class="sc-key-row">
          <input id="llm-key" type={showKey ? "text" : "password"} autocomplete="off" bind:value={apiKey}
            placeholder={keyStored ? `Stored ${own?.secretHint ?? ""}. Leave blank to keep it` : keyInStore ? `Leave blank to use ${keyName} from Keys` : info?.keyHint || "API key"} />
          <button type="button" class="btn sm" onclick={() => (showKey = !showKey)}>{showKey ? "Hide" : "Show"}</button>
        </div>
        <span class="hint">{t("Stored sealed with this workspace's key. Q-Kuber never shows it again, never logs it and never puts it in the audit trail; only its last four characters are shown. Enter a new one to rotate it.")}</span>
      </div>
      {#if !compact}<label class="sc-opt small sc-full"><input type="checkbox" bind:checked={tiers} /> {t("Use a smaller and a larger model by task size")}</label>{/if}
      {#if tiers && !compact}
        <div class="field sc-indent">
          <label for="llm-small">{t("Small tasks (checks, short answers)")}</label>
          <input id="llm-small" type="text" autocomplete="off" bind:value={smallModel} placeholder={t("same as Model")} />
        </div>
        <div class="field">
          <label for="llm-large">{t("Large tasks (long jobs, retries)")}</label>
          <input id="llm-large" type="text" autocomplete="off" bind:value={largeModel} placeholder={t("same as Model")} />
        </div>
      {/if}
      {#if msg}<p class="sc-msg sc-full" class:error={!msg.ok} role={msg.ok ? "status" : "alert"}>{msg.text}</p>{/if}
      <div class="sc-actions">
        <p class="sc-note">{t("Saving asks you to confirm with your passkey, then Q-Kuber checks the key by listing the provider's models (no tokens, no book data). Every change and check is recorded in the audit trail, without the key.")}</p>
        {#if own}
          {#if !compact}<button type="button" class="btn quiet danger" disabled={!!busy} onclick={remove}>{busy === "remove" ? "Waiting for your passkey…" : "Remove"}</button>{/if}
          <button type="button" class="btn" disabled={!!busy} onclick={() => test()}>{busy === "test" ? "Checking…" : "Check connection"}</button>
        {/if}
        <button type="button" class="btn primary" disabled={!!busy || !available || !model.trim() || (info?.needsKey && !keyStored && !keyInStore && !apiKey.trim())} onclick={save}>{busy === "save" ? "Waiting for your passkey…" : busy === "test" ? "Checking the key…" : "Save and check"}</button>
      </div>
    </div>
  </div>
</section>

<style>
  .readiness { display: grid; gap: 8px; }
  .readiness-text { margin: 0; }
  .approve-row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; color: var(--text); }
  .approve-row label { font-size: 12.5px; font-weight: 600; }
  .approve-row input { width: 90px; min-height: 32px; padding: 6px 9px; }
</style>
