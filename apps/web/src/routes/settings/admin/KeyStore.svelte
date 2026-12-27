<script lang="ts">
  import { useT } from "$lib/i18n";
  const t = useT();
  /** The workspace's key store: every service key in one place, as name and value. Values are write-only. */
  import { parseKeyFile, type TenantKeyView } from "@kuber/contracts/integrations";
  type KeyStoreView = { keys: TenantKeyView[]; known: { name: string; label: string; usedBy: string }[] };
  import { invalidateAll } from "$app/navigation";
  import { confirmWithPasskey } from "$lib/stepup";
  import { date } from "$lib/format";

  let { view }: { view: KeyStoreView } = $props();
  let current = $state<KeyStoreView>({ keys: [], known: [] });
  $effect(() => { current = view; });

  let name = $state(""), value = $state(""), showValue = $state(false);
  let busy = $state<string | null>(null);
  let msg = $state<{ text: string; ok: boolean } | null>(null);
  const NAME = /^[A-Z][A-Z0-9_]{1,63}$/;

  const stored = $derived(new Map(current.keys.map((k) => [k.name, k])));
  const missing = $derived(current.known.filter((k) => !stored.has(k.name)));
  const existing = $derived(stored.get(name.trim().toUpperCase()));
  const usedBy = (n: string) => current.known.find((k) => k.name === n)?.usedBy ?? "Development use";

  async function post(body: Record<string, unknown>) {
    const res = await fetch("/settings/admin/keys", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const out = await res.json().catch(() => null);
    if (!res.ok) throw new Error((out as { message?: string } | null)?.message ?? "That did not work.");
    return out as KeyStoreView;
  }

  async function save() {
    const n = name.trim().toUpperCase();
    busy = "save"; msg = null;
    const refused = await confirmWithPasskey();
    if (refused) { busy = null; msg = { text: refused, ok: false }; return; }
    try {
      current = await post({ action: "save", name: n, value: value.trim(), expectedVersion: existing?.version ?? 0 });
      msg = { text: `${n} ${existing ? "replaced" : "added"}.`, ok: true };
      name = ""; value = ""; showValue = false;
      await invalidateAll();
    } catch (e) { msg = { text: e instanceof Error ? e.message : String(e), ok: false }; }
    busy = null;
  }

  /** Import: the file is read here in the browser; only the names are shown before saving. */
  let pending = $state<{ name: string; value: string; hint: string }[]>([]);
  let fileInput = $state<HTMLInputElement | null>(null);
  async function pick(e: Event) {
    const file = (e.currentTarget as HTMLInputElement).files?.[0];
    msg = null; pending = [];
    if (!file) return;
    if (file.size > 256 * 1024) { msg = { text: "That file is too large for a key list.", ok: false }; return; }
    const found = parseKeyFile(await file.text());
    if (!found.length) { msg = { text: "No keys found. Use a heading per key with the value on the next line, or NAME=value lines.", ok: false }; return; }
    pending = found.map((k) => ({ ...k, hint: k.value.length >= 12 ? `…${k.value.slice(-4)}` : "…" }));
    if (fileInput) fileInput.value = "";
  }
  async function importAll() {
    busy = "import"; msg = null;
    const refused = await confirmWithPasskey();
    if (refused) { busy = null; msg = { text: refused, ok: false }; return; }
    const done: string[] = [], failed: string[] = [];
    for (const k of pending) {
      try { current = await post({ action: "save", name: k.name, value: k.value }); done.push(k.name); }
      catch (e) { failed.push(`${k.name} (${e instanceof Error ? e.message : String(e)})`); }
    }
    pending = [];
    msg = { text: `Imported ${done.length} key${done.length === 1 ? "" : "s"}.${failed.length ? ` Not imported: ${failed.join("; ")}.` : ""}`, ok: !failed.length };
    busy = null;
    await invalidateAll();
  }

  async function remove(n: string, version: number) {
    if (!confirm(`Remove ${n}? Features that use it stop working until it is added again.`)) return;
    busy = `remove:${n}`; msg = null;
    const refused = await confirmWithPasskey();
    if (refused) { busy = null; msg = { text: refused, ok: false }; return; }
    try { current = await post({ action: "remove", name: n, expectedVersion: version }); msg = { text: `${n} removed.`, ok: true }; await invalidateAll(); }
    catch (e) { msg = { text: e instanceof Error ? e.message : String(e), ok: false }; }
    busy = null;
  }
</script>

<section class="panel block sc" id="keys" aria-labelledby="keys-h">
  <div class="sc-head"><h2 id="keys-h">{t("Keys")}</h2><span class="sc-tag">{t("One place for every service key")}</span></div>
  <div class="sc-body">
    <p class="sc-lead">
      {t("Every service key this workspace uses, as a name and a value. Q-Kuber's features look up the names they need: the model provider, voice in Indian languages (Sarvam) and in others (OpenAI). Any other name can be kept here for development. Each value is sealed with this workspace's key and never shown again; only its last four characters are.")}
    </p>

    {#if current.keys.length}
      <ul class="keys" aria-label={t("Stored keys")}>
        {#each current.keys as k (k.name)}
          <li>
            <div class="k-main">
              <span class="mono k-name">{k.name}</span>
              <span class="sc-detail mono">{k.hint}</span>
            </div>
            <div class="k-meta">
              <span class="sc-detail">{usedBy(k.name)}</span>
              <span class="sc-detail faint" title={k.updatedBy}>{date(k.updatedAt)}</span>
            </div>
            <div class="k-actions">
              <button type="button" class="btn sm" disabled={!!busy} onclick={() => { name = k.name; value = ""; msg = null; document.getElementById("key-value")?.focus(); }}>{t("Replace")}</button>
              <button type="button" class="btn sm quiet danger" disabled={!!busy} onclick={() => remove(k.name, k.version)}>{busy === `remove:${k.name}` ? "Waiting…" : "Remove"}</button>
            </div>
          </li>
        {/each}
      </ul>
    {:else}
      <p class="sc-detail">{t("No keys stored yet.")}</p>
    {/if}

    {#if missing.length}
      <p class="sc-detail">{t("Not stored yet:")}
        {#each missing as k, i (k.name)}<button type="button" class="linkish mono" onclick={() => { name = k.name; value = ""; }}>{k.name}</button>{i < missing.length - 1 ? ", " : ""}{/each}
      </p>
    {/if}

    <div class="import">
      <input bind:this={fileInput} id="key-file" type="file" accept=".md,.txt,.env,text/plain,text/markdown" class="visually-hidden" onchange={pick} />
      <label for="key-file" class="btn sm">{t("Import from file…")}</label>
      <span class="sc-detail">{t("A Markdown list (a heading per key, value on the next line) or NAME=value lines. Read in this browser; nothing is saved until you confirm.")}</span>
    </div>
    {#if pending.length}
      <div class="preview" role="region" aria-label={t("Keys to import")}>
        <p class="sc-detail">{pending.length} key{pending.length === 1 ? "" : "s"} found. Existing keys with the same name are replaced.</p>
        <ul>
          {#each pending as k (k.name)}
            <li><span class="mono">{k.name}</span> <span class="sc-detail mono">{k.hint}</span>{#if stored.has(k.name)} <span class="pill">Replaces {stored.get(k.name)?.hint}</span>{/if}</li>
          {/each}
        </ul>
        <div class="sc-actions">
          <button type="button" class="btn quiet" disabled={!!busy} onclick={() => (pending = [])}>{t("Cancel")}</button>
          <button type="button" class="btn primary" disabled={!!busy} onclick={importAll}>{busy === "import" ? "Saving…" : `Import ${pending.length} key${pending.length === 1 ? "" : "s"}`}</button>
        </div>
      </div>
    {/if}

    <div class="sc-form">
      <div class="field">
        <label for="key-name">{t("Name")}</label>
        <input id="key-name" type="text" autocomplete="off" spellcheck="false" maxlength="64" bind:value={name} placeholder={t("SARVAM_API_KEY")}
          oninput={() => (name = name.toUpperCase().replace(/[^A-Z0-9_]/g, "_"))} />
        <span class="hint">{existing ? `Stored ${existing.hint}. Saving replaces it.` : "Capital letters, digits and underscores."}</span>
      </div>
      <div class="field">
        <label for="key-value">{t("Value")}</label>
        <div class="sc-key-row">
          <input id="key-value" type={showValue ? "text" : "password"} autocomplete="off" spellcheck="false" bind:value={value} placeholder={t("Paste the key")} />
          <button type="button" class="btn sm" onclick={() => (showValue = !showValue)}>{showValue ? "Hide" : "Show"}</button>
        </div>
      </div>
      <div class="sc-actions">
        <button type="button" class="btn primary" disabled={!!busy || !NAME.test(name.trim()) || !value.trim()} onclick={save}>
          {busy === "save" ? "Waiting for your passkey…" : existing ? "Replace key" : "Add key"}</button>
      </div>
      {#if msg}<p class="sc-msg sc-full" class:error={!msg.ok} role={msg.ok ? "status" : "alert"}>{msg.text}</p>{/if}
    </div>
  </div>
</section>

<style>
  .keys { list-style: none; margin: 0 0 12px; padding: 0; display: grid; gap: 8px; }
  .keys li { display: grid; grid-template-columns: minmax(0, 1.2fr) minmax(0, 1.4fr) auto; gap: 12px; align-items: center;
    padding: 10px 12px; border: 1px solid var(--line, rgba(0,0,0,.08)); border-radius: 10px; }
  .k-main, .k-meta { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
  .k-name { font-weight: 600; overflow-wrap: anywhere; }
  .k-actions { display: flex; gap: 6px; }
  .import { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; margin: 0 0 12px; }
  .preview { border: 1px dashed var(--line, rgba(0,0,0,.15)); border-radius: 10px; padding: 10px 12px; margin: 0 0 12px; }
  .preview ul { list-style: none; margin: 6px 0 10px; padding: 0; display: grid; gap: 4px; }
  .visually-hidden { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
  .linkish { background: none; border: 0; padding: 0; color: inherit; text-decoration: underline; cursor: pointer; font: inherit; }
  @media (max-width: 640px) { .keys li { grid-template-columns: minmax(0, 1fr); } }
</style>
