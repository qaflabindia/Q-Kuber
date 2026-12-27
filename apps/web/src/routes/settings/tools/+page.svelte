<script lang="ts">
  import { useT } from "$lib/i18n";
  const tx = useT();
  import { enhance } from "$app/forms";
  import { date } from "$lib/format";

  let { data, form } = $props();
  let filter = $state(""), show = $state<"all" | "off" | "writes">("all");
  const f = $derived(form as { tool?: string; ok?: boolean; message?: string } | null | undefined);
  const REVERSIBILITY: Record<string, string> = { none: "Reads only", simulation: "Prepares a plan for a person to approve", sandbox: "Development sandbox", reversible: "Changes state (reversible)", irreversible: "Changes state (irreversible)" };
  const shown = $derived(data.tools.filter((t) =>
    `${t.name} ${t.owner} ${t.permission} ${t.dataClasses.join(" ")}`.toLowerCase().includes(filter.toLowerCase())
    && (show === "all" || (show === "off" ? t.workspaceDisabled || !t.enabled : t.reversibility !== "none"))));
  const off = $derived(data.tools.filter((t) => t.workspaceDisabled).length);
</script>

<svelte:head><title>{tx("Agent tools · Q-Kuber")}</title></svelte:head>

<header class="top">
  <p class="eyebrow">{tx("Administration · System Owner")}</p>
  <h1>{tx("Agent tools")}</h1>
  <nav aria-label={tx("Workspace settings")}><a href="/settings">{tx("Administration overview")}</a> · <a href="/settings/skills">{tx("Agent skills")}</a> · <a href="/settings/admin">{tx("Admin settings")}</a></nav>
  <p class="muted">{tx("The tools Q-Kuber's agent may call, from the approved tool register. Each call is still checked against the person's own role and book access. Switching a tool off here removes it from this workspace only; it cannot switch on a tool the register keeps off.")}</p>
</header>

{#if f?.message}<p class="small banner" class:clay={!f.ok} class:sage={f.ok} role={f.ok ? "status" : "alert"}>{f.message}</p>{/if}

<section class="panel block">
  <div class="panel-head">
    <h2>{data.tools.length} registered tools · {off} switched off here</h2>
    <div class="filters">
      <input type="search" placeholder={tx("Filter tools")} aria-label={tx("Filter tools")} bind:value={filter} />
      <select bind:value={show} aria-label={tx("Show")}><option value="all">{tx("All")}</option><option value="off">{tx("Switched off")}</option><option value="writes">{tx("Plans and changes")}</option></select>
    </div>
  </div>
  <div class="panel-body table-scroll">
    <table>
      <thead><tr><th>{tx("Tool")}</th><th>{tx("What it does")}</th><th>{tx("Needs")}</th><th>{tx("Data")}</th><th>{tx("Here")}</th></tr></thead>
      <tbody>
        {#each shown as t (t.name)}
          <tr class:dim={t.workspaceDisabled || !t.enabled}>
            <td><code>{t.name}</code><br /><span class="faint small">{t.owner}</span></td>
            <td class="small">{REVERSIBILITY[t.reversibility] ?? t.reversibility}{t.untrustedOutput ? " · output treated as untrusted" : ""}</td>
            <td class="small"><code>{t.permission}</code></td>
            <td class="small">{t.dataClasses.join(", ")}</td>
            <td>
              {#if !t.enabled}<span class="pill">{tx("Off in the register")}</span>
              {:else if t.essential}<span class="pill sage">{tx("Always on")}</span>
              {:else if t.workspaceDisabled}
                <span class="pill clay">{tx("Switched off")}</span>
                <p class="faint small">{t.reason}{t.updatedBy ? ` · ${t.updatedBy}` : ""}{t.updatedAt ? `, ${date(t.updatedAt)}` : ""}</p>
                <form method="POST" action="?/toggle" use:enhance><input type="hidden" name="tool" value={t.name} /><input type="hidden" name="disabled" value="false" /><button class="btn sm">{tx("Switch on")}</button></form>
              {:else}
                <form method="POST" action="?/toggle" class="off" use:enhance>
                  <input type="hidden" name="tool" value={t.name} /><input type="hidden" name="disabled" value="true" />
                  <input name="reason" placeholder={tx("Reason")} aria-label="Reason for switching {t.name} off" maxlength="500" required />
                  <button class="btn sm">{tx("Switch off")}</button>
                </form>
              {/if}
            </td>
          </tr>
        {/each}
      </tbody>
    </table>
  </div>
</section>

<style>
  .top { margin-bottom: 18px; } .top h1 { margin: 4px 0 6px; } .top p { margin: 0; }
  .banner { padding: 10px 14px; border-radius: var(--r-md); border: 1px solid var(--line); margin: 0 0 16px; }
  .banner.clay { background: var(--clay-wash); color: var(--clay); } .banner.sage { background: var(--sage-wash); color: var(--sage); }
  .filters { display: flex; gap: 8px; flex-wrap: wrap; }
  .filters input, .filters select, .off input { padding: 6px 10px; border: 1px solid var(--line); border-radius: var(--r-sm); background: var(--ink-0); color: var(--text); font: inherit; font-size: 12.5px; }
  .table-scroll { overflow-x: auto; } table { width: 100%; border-collapse: collapse; font-size: 13px; min-width: 720px; }
  th, td { text-align: left; padding: 10px; border-bottom: 1px solid var(--line-soft); vertical-align: top; } th { font-size: 11px; text-transform: uppercase; letter-spacing: 0.04em; color: var(--text-3); }
  tr.dim td:not(:last-child) { opacity: 0.6; }
  .off { display: flex; gap: 6px; flex-wrap: wrap; } .off input { width: 140px; }
  p.small { margin: 4px 0; }
</style>
