<script lang="ts">
  import { useT } from "$lib/i18n";
  const t = useT();
  import Icon from "./Icon.svelte";
  import { ATTACH_ACCEPT, attachProblem, isStatementFile } from "$lib/attach";

  /**
   * The composer's attach control: a paperclip that opens the file picker, and (once a file is chosen) a chip with
   * its name, the statement's account for a CSV, and a remove button. The page renders it twice (mode "button" in
   * the composer row, mode "chip" above it) and binds the same state to both. Sending is the composer's job.
   */
  let { file = $bindable(null), instrument = $bindable("BANK"), problem = $bindable(""), disabled = false, mode = "button" }:
    { file?: File | null; instrument?: string; problem?: string; disabled?: boolean; mode?: "button" | "chip" } = $props();
  let picker = $state<HTMLInputElement>();

  function chosen(e: Event) {
    const f = (e.currentTarget as HTMLInputElement).files?.[0] ?? null;
    (e.currentTarget as HTMLInputElement).value = "";
    if (!f) return;
    problem = attachProblem(f) ?? "";
    file = problem ? null : f;
    if (file && isStatementFile(file)) instrument = "BANK";
  }
  const kb = (n: number) => (n < 1024 * 1024 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);
</script>

{#if mode === "button"}
  <input bind:this={picker} type="file" accept={ATTACH_ACCEPT} class="sr-only" tabindex="-1" aria-hidden="true" onchange={chosen} />
  <button type="button" class="clip" onclick={() => picker?.click()} {disabled}
    aria-label={t("Attach a bill, receipt or bank statement")} title={t("Attach a bill, receipt (photo or PDF) or bank statement (CSV)")}>
    <Icon name="paperclip" size={16} />
  </button>
{:else if file || problem}
  <div class="attached" role="status">
    {#if file}
      <span class="file"><Icon name={isStatementFile(file) ? "import" : "upload"} size={13} /> {file.name} <span class="faint">· {kb(file.size)}</span></span>
      {#if isStatementFile(file)}
        <label class="faint">{t("Statement for")}
          <select bind:value={instrument} {disabled}><option value="BANK">{t("Bank account")}</option><option value="CARD">{t("Credit card")}</option><option value="CASH">{t("Cash book")}</option></select>
        </label>
      {:else}
        <span class="faint">{t("Q-Kuber reads it into a draft for Review.")}</span>
      {/if}
      <button type="button" class="remove" onclick={() => (file = null)} {disabled} aria-label="Remove {file.name}"><Icon name="x" size={13} /></button>
    {:else}
      <span class="err"><Icon name="alert" size={13} /> {problem}</span>
      <button type="button" class="remove" onclick={() => (problem = "")} aria-label={t("Dismiss")}><Icon name="x" size={13} /></button>
    {/if}
  </div>
{/if}

<style>
  .sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; border: 0; }
  .clip { display: grid; place-items: center; width: 38px; height: 38px; flex: none; border: 1px solid var(--line); border-radius: 10px; background: none; color: var(--text-2); cursor: pointer; }
  .clip:hover:not(:disabled) { border-color: var(--brass); color: var(--text); }
  .clip:disabled { opacity: .45; cursor: not-allowed; }
  .attached { display: flex; flex-wrap: wrap; gap: 8px 12px; align-items: center; margin: 0 0 8px; font-size: 13px; }
  .file { display: inline-flex; gap: 6px; align-items: center; border: 1px solid var(--line); background: var(--ink-1); border-radius: 999px; padding: 5px 12px; color: var(--text); max-width: 100%; overflow-wrap: anywhere; }
  .attached select { font: inherit; font-size: 13px; padding: 3px 6px; margin-left: 4px; }
  .remove { display: grid; place-items: center; width: 26px; height: 26px; border: 1px solid var(--line); border-radius: 999px; background: none; color: var(--text-2); cursor: pointer; }
  .remove:hover:not(:disabled) { border-color: var(--brass); color: var(--text); }
  .err { display: inline-flex; gap: 6px; align-items: center; color: var(--clay); }
</style>
