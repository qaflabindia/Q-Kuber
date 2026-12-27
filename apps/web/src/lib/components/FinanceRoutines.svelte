<script lang="ts">
  import { routineCases, routineGroups, financePipeline } from "$lib/finance-routines";
  import { useT } from "$lib/i18n";

  const t = useT();
  const primitives = [...new Set(routineCases.map((c) => c.primitive))];
  let group = $state("");
  let primitive = $state("");
  let priorityOnly = $state(false);
  let copied = $state("");
  const filtered = $derived(routineCases.filter((c) =>
    (!group || c.group === group) && (!primitive || c.primitive === primitive) && (!priorityOnly || c.priority > 0)));

  export function resetFilters() {
    group = "";
    primitive = "";
    priorityOnly = false;
  }

  async function copyPrompt(id: string, value: string) {
    copied = "";
    try {
      await navigator.clipboard.writeText(value);
      copied = id;
    } catch {
      const text = document.getElementById(id);
      if (text) window.getSelection()?.selectAllChildren(text);
      copied = id + "-manual";
    }
  }
</script>

{#snippet prompt(id: string, title: string, value: string)}
  <div class="prompt">
    <div class="heading">
      <strong>{title}</strong>
      <button class="btn quiet sm" type="button" aria-label={t("Copy prompt") + " " + id}
        onclick={() => copyPrompt(id, value)}>{t("Copy prompt")}</button>
      <span role="status">
        {#if copied === id}{t("Copied")}{:else if copied === id + "-manual"}{t("Select the text and copy it manually.")}{/if}
      </span>
    </div>
    <p {id}>{value}</p>
  </div>
{/snippet}

<p>{routineCases.length} {t("tasks across")} {routineGroups.length} {t("finance modules")} · {t("Acceptance pending")}</p>
<p>{t("Copy each prompt into a separate test chat. Use synthetic INR examples only. Compare both replies with the expected results and save the evidence. Copying does not run a task.")}</p>
<p><strong>{t("Acceptance stages")}</strong> · {financePipeline.join(" → ")}</p>
<div class="filters">
  <label>{t("Module")}
    <select bind:value={group}><option value="">{t("All modules")}</option>
      {#each routineGroups as name}<option value={name}>{name}</option>{/each}
    </select>
  </label>
  <label>{t("Computational primitive")}
    <select bind:value={primitive}><option value="">{t("All primitives")}</option>
      {#each primitives as name}<option value={name}>{name}</option>{/each}
    </select>
  </label>
  <label class="priority"><input type="checkbox" bind:checked={priorityOnly} />{t("Top ten only")}</label>
  <button type="button" class="btn quiet sm" onclick={resetFilters}>{t("Reset filters")}</button>
</div>
<p role="status">{filtered.length} {t("of")} {routineCases.length} {t("tasks")}</p>

{#each routineGroups as name, index}
  {@const cases = filtered.filter((c) => c.group === name)}
  {#if cases.length}
    <h3>{String(index + 1).padStart(2,"0")} · {name}</h3>
    {#each cases as c (c.id)}
      <details id={"routine-" + c.id}>
        <summary>
          <strong>{c.id} · {c.what}</strong>
          <span>{c.primitive}{#if c.priority > 0} · {t("Priority")} {c.priority}{/if}</span>
        </summary>
        <div class="body">
          {@render prompt(c.id + "-example", t("Example prompt"), c.question)}
          <p><strong>{t("Expected output")}</strong> · {c.output}</p>
          <p>{c.example}</p>
          {@render prompt(c.id + "-exception", t("Exception prompt"), c.boundary)}
          <p><strong>{t("Expected recovery")}</strong> · {c.recovery}</p>
          <p><strong>{t("Evidence to retain")}</strong> · {c.proof}</p>
          <dl>
            {#each [[t("Who"),c.who],[t("Why"),c.why],[t("Where"),c.where],[t("When"),c.when],[t("How"),c.how],[t("Input"),c.input.join(" · ")]] as pair}
              <dt>{pair[0]}</dt><dd>{pair[1]}</dd>
            {/each}
            <dt>{t("Process")}</dt><dd><ol>{#each c.process as step}<li>{step}</li>{/each}</ol></dd>
          </dl>
        </div>
      </details>
    {/each}
  {/if}
{/each}

<style>
  p, dl { font-size: 14px; line-height: 1.55; color: var(--text-2); margin: 8px 0; }
  strong, dt { color: var(--text); font-weight: 600; }
  .filters, .heading, .priority { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; }
  .filters { align-items: end; margin: 16px 0 8px; font-size: 13px; }
  .filters label { min-width: 0; max-width: 100%; }
  select { display: block; max-width: 100%; margin-top: 5px; }
  .priority { min-height: 36px; }
  h3 { margin: 24px 0 8px; font-size: 20px; }
  details { margin: 8px 0; border: 1px solid var(--line); border-radius: var(--r-md); background: var(--ink-1); scroll-margin-top: 24px; overflow-wrap: anywhere; }
  summary { cursor: pointer; padding: 14px; }
  summary span { display: block; color: var(--brass-2); font-size: 13px; margin: 4px 0 0 18px; }
  .body { padding: 0 14px 12px; }
  .prompt { padding: 12px; background: var(--ink-2); border-radius: var(--r-md); margin: 12px 0; }
  .heading { font-size: 13px; }
  .prompt p { white-space: pre-wrap; color: var(--text); user-select: all; }
  dl { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 6px 16px; border-top: 1px solid var(--line); padding-top: 12px; }
  dd, ol { margin: 0; }
  ol { padding-left: 18px; }
</style>
