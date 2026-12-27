<script lang="ts">
  import { useT } from "$lib/i18n";
  const t = useT();
  import Icon from "$lib/components/Icon.svelte";
  import { ICON_PACKS } from "$lib/icons";
  import { iconTheme, chooseIconTheme } from "$lib/icons.svelte";
  const preview = ["home", "bank", "ledger", "calendar", "members", "search"];
</script>

<svelte:head><title>{t("Icon themes · Q-Kuber")}</title></svelte:head>
<section class="appearance">
  <a href="/help">{t("← Help centre")}</a>
  <h1>{t("Icon themes")}</h1>
  <p>{t("Choose how icons look throughout Q-Kuber. Your choice is saved in this browser.")}</p>
  <fieldset>
    <legend>{t("Choose an icon theme")}</legend>
    <div class="packs">
      {#each ICON_PACKS as pack}
        <label class:selected={iconTheme.id === pack.id}>
          <div class="heading"><input type="radio" name="icon-theme" value={pack.id} checked={iconTheme.id === pack.id} onchange={() => chooseIconTheme(pack.id)} /><strong>{pack.name}</strong></div>
          <span class="preview" aria-hidden="true">{#each preview as name}<Icon {name} size={28} pack={pack.id} />{/each}</span>
          <span>{pack.description}</span>
        </label>
      {/each}
    </div>
  </fieldset>
  <p role="status">{iconTheme.saved ? "Applies automatically to navigation and action icons." : "Applied for this visit. Your browser could not save this choice."}</p>
</section>

<style>
  .appearance { max-width: 850px; margin: 0 auto; padding: 32px 24px; }
  h1 { margin: 24px 0 12px; }
  p { color: var(--text-2); line-height: 1.6; }
  fieldset { border: 0; padding: 0; margin: 28px 0; min-width: 0; }
  legend { font-weight: 600; margin-bottom: 16px; }
  .packs { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 290px), 1fr)); gap: 16px; }
  label { display: grid; gap: 20px; padding: 24px; border: 2px solid var(--line); border-radius: 16px; background: var(--ink-1); cursor: pointer; color: var(--text-2); }
  label.selected { border-color: var(--brass-2); background: var(--brass-wash); }
  label:focus-within { outline: 2px solid var(--text); outline-offset: 4px; }
  .heading { display: flex; align-items: center; gap: 12px; color: var(--text); }
  input { width: 18px; height: 18px; margin: 0; accent-color: var(--brass-2); }
  .preview { display: flex; flex-wrap: wrap; gap: 16px; color: var(--text); }
</style>
