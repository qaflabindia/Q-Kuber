<script lang="ts">
  import { useT } from "$lib/i18n";
  const t = useT();
  import { enhance } from "$app/forms";
  import { goto } from "$app/navigation";
  import type { SkillEdition, SkillEntry } from "$lib/server/api";

  let { data, form } = $props();
  const library = $derived(data.catalogue);
  const view = $derived(data.view);
  const f = $derived(form as { message?: string; ok?: boolean } | null | undefined);
  const MODE_LABEL: Record<string, string> = { auto: "Auto", approve: "Approve", deny: "Deny", mixed: "Mixed" };
  const SORTS = [["group", "By subject"], ["name", "Name A–Z"], ["name_desc", "Name Z–A"], ["enabled", "Enabled first"], ["relevance", "Best match"]] as const;

  /** A link to this view with some filters changed; changing any filter returns to the first page. */
  function href(change: Partial<Record<"q" | "group" | "collection" | "mode" | "sort" | "offset", string | number>>) {
    const next = new URLSearchParams();
    const merged: Record<string, string | number> = { ...view, offset: 0, ...change };
    for (const [k, v] of Object.entries(merged)) if (v !== "" && v !== 0 && v !== undefined) next.set(k, String(v));
    const s = next.toString();
    return s ? `?${s}` : "?";
  }
  const go = (change: Parameters<typeof href>[0], focus = false) => goto(href(change), { keepFocus: focus, noScroll: true, replaceState: focus });

  let search = $state("");
  $effect.pre(() => { search = data.q; });
  let timer: ReturnType<typeof setTimeout> | undefined;
  function typed() { clearTimeout(timer); timer = setTimeout(() => go({ q: search.trim() }, true), 250); }

  /** Section headings: the subject group when sorted by subject, the first letter when sorted by name. */
  const sectionOf = (e: SkillEntry) => library.sort === "group" ? e.groupLabel
    : library.sort === "name" || library.sort === "name_desc" ? (/^[a-z]/i.test(e.title) ? e.title[0]!.toUpperCase() : "#") : "";
  const blurb = (label: string) => library.groups.find((g) => g.label === label)?.blurb ?? "";
  const activeGroup = $derived(library.groups.find((g) => g.id === view.group));
  const allCount = $derived(library.groups.reduce((n, g) => n + g.count, 0));
  const filtered = $derived(Boolean(view.q || view.group || view.collection || view.mode));
  const pages = $derived(Math.max(1, Math.ceil(library.total / library.limit)));
  const page = $derived(Math.floor(library.offset / library.limit) + 1);
  const editionLabel = (e: SkillEdition) => e.edition ?? e.collection;
  const autosave = (event: Event) => (event.currentTarget as HTMLSelectElement).form?.requestSubmit();
</script>

<svelte:head><title>{t("Agent skills · Q-Kuber")}</title></svelte:head>

<header class="top">
  <p class="eyebrow">{t("Administration")}</p>
  <h1>{t("Agent skills")}</h1>
  <nav aria-label={t("Workspace settings")}><a href="/settings">{t("Administration overview")}</a> · <a href="/settings/tools">{t("Agent tools")}</a> · <a href="/settings/admin">{t("Admin settings")}</a></nav>
  <p class="muted">{library.entryCount.toLocaleString()} skills grouped by subject, from {library.definitionCount.toLocaleString()} imported definitions. A skill imported for several agent hosts appears once with its editions; each edition keeps its own setting.</p>
</header>

{#if f?.message}<p class="banner small" class:clay={!f.ok} class:sage={f.ok} role={f.ok ? "status" : "alert"}>{f.message}</p>{/if}

{#if library.pending.length}
  <section class="panel block pending" aria-labelledby="pending-h">
    <div class="panel-head"><h2 id="pending-h">Awaiting your decision · {library.pending.length}</h2></div>
    <div class="panel-body">
      {#each library.pending as request (request.request_id)}
        <div class="request">
          <p><strong>{request.skill_name}</strong><br /><span class="faint small">{request.requested_by} · Book {request.book_id} · Task {request.task_id}</span></p>
          <form method="POST" action="?/decide" use:enhance>
            <input type="hidden" name="id" value={request.request_id} />
            <button class="btn sm primary" name="decision" value="approve">{t("Approve once")}</button>
            <button class="btn sm" name="decision" value="deny">{t("Deny")}</button>
          </form>
        </div>
      {/each}
    </div>
  </section>
{/if}

<div class="layout">
  <aside class="rail" aria-label={t("Subject groups")}>
    <p class="rail-title">{t("Subjects")}</p>
    <ul>
      <li><a href={href({ group: "" })} class:on={!view.group} aria-current={!view.group ? "page" : undefined}><span>{t("All skills")}</span><span class="n">{allCount}</span></a></li>
      {#each library.groups as g (g.id)}
        <li><a href={href({ group: g.id })} class:on={view.group === g.id} aria-current={view.group === g.id ? "page" : undefined} title={g.blurb}><span>{g.label}</span><span class="n">{g.count}</span></a></li>
      {/each}
    </ul>
    <label class="rail-title" for="skill-source">{t("Source")}</label>
    <select id="skill-source" value={view.collection} onchange={(e) => go({ collection: e.currentTarget.value })}>
      <option value="">{t("All sources")}</option>
      {#each library.collections as c (c.label)}<option value={c.label}>{c.label} ({c.count})</option>{/each}
    </select>
    <p class="faint small legend"><strong>{t("Auto")}</strong> lets the agent use a skill within existing access and approvals. <strong>{t("Approve")}</strong> asks an administrator each time. <strong>{t("Deny")}</strong> blocks it. New imports start in Deny.</p>
  </aside>

  <section class="main">
    <form method="GET" class="toolbar" role="search" onsubmit={(e) => { e.preventDefault(); clearTimeout(timer); go({ q: search.trim() }, true); }}>
      {#each ["group", "collection", "mode", "sort"] as k}{#if view[k as keyof typeof view]}<input type="hidden" name={k} value={view[k as keyof typeof view]} />{/if}{/each}
      <label class="sr-only" for="skill-search">{t("Find a skill")}</label>
      <input id="skill-search" type="search" name="q" bind:value={search} oninput={typed} placeholder={t("Search by name, purpose or source, e.g. reconciliation")} autocomplete="off" />
      <label class="sr-only" for="skill-sort">{t("Sort")}</label>
      <select id="skill-sort" name="sort" value={library.sort} onchange={(e) => go({ sort: e.currentTarget.value })}>
        {#each SORTS as [value, label]}{#if value !== "relevance" || view.q}<option {value}>{label}</option>{/if}{/each}
      </select>
      <noscript><button class="btn sm">{t("Search")}</button></noscript>
    </form>

    <div class="modes" role="group" aria-label={t("Filter by setting")}>
      <a href={href({ mode: "" })} class="chip" class:on={!view.mode}>{t("Any setting")}</a>
      {#each ["auto", "approve", "deny"] as m}
        <a href={href({ mode: m })} class="chip {m}" class:on={view.mode === m}>{MODE_LABEL[m]} <span class="n">{library.modes[m as "auto"]}</span></a>
      {/each}
    </div>

    <p class="summary small" aria-live="polite">
      {#if library.total}Showing {library.offset + 1}–{library.offset + library.items.length} of {library.total.toLocaleString()} skills{:else}{t("No skills match")}{/if}{activeGroup ? ` in ${activeGroup.label}` : ""}{view.q ? ` for “${view.q}”` : ""}{view.collection ? ` from ${view.collection}` : ""}{view.mode ? `, set to ${MODE_LABEL[view.mode]}` : ""}.
      {#if filtered}<a href="?">{t("Clear filters")}</a>{/if}
    </p>

    {#if !library.items.length}
      <div class="panel empty"><p>Nothing matches. Try a shorter word, another subject, or <a href="?">{t("clear the filters")}</a>.</p></div>
    {/if}

    <div class="list">
      {#each library.items as entry, i (entry.key)}
        {@const section = sectionOf(entry)}
        {#if section && (i === 0 || sectionOf(library.items[i - 1]!) !== section)}
          <h2 class="section" id={`s-${i}`}>{section}{#if library.sort === "group" && blurb(section)}<span class="faint">{blurb(section)}</span>{/if}</h2>
        {/if}
        <article class="skill">
          <div class="body">
            <h3>{entry.title}</h3>
            <p class="desc">{entry.description}</p>
            <p class="meta small">
              {#if !view.group || library.sort !== "group"}<a class="tag" href={href({ group: entry.group })}>{entry.groupLabel}</a>{/if}
              {#each entry.collections as c}<a class="tag soft" href={href({ collection: c })}>{c}</a>{/each}
              {#if entry.editions.length > 1}<span class="faint">{entry.editions.length} editions</span>{/if}
              {#if entry.editions.some((e) => e.status !== "imported")}<span class="pill clay">{t("Needs content review")}</span>{/if}
            </p>
          </div>

          {#if entry.editions.length === 1}
            {@const e = entry.editions[0]!}
            <form method="POST" action="?/mode" class="mode" use:enhance>
              <input type="hidden" name="id" value={e.id} /><input type="hidden" name="digest" value={e.digest} /><input type="hidden" name="revision" value={e.revision} /><input type="hidden" name="title" value={entry.title} />
              <label class="sr-only" for={`mode-${e.id}`}>Setting for {entry.title}</label>
              <select id={`mode-${e.id}`} name="mode" value={e.mode} class={e.mode} onchange={autosave}>
                <option value="auto" disabled={e.status !== "imported"}>{t("Auto")}</option>
                <option value="approve" disabled={e.status !== "imported"}>{t("Approve")}</option>
                <option value="deny">{t("Deny")}</option>
              </select>
              <noscript><button class="btn sm">{t("Save")}</button></noscript>
            </form>
          {:else}
            <span class="pill mode-pill {entry.mode}">{MODE_LABEL[entry.mode]}</span>
          {/if}

          <details class="more">
            <summary>{entry.editions.length > 1 ? `Editions and sources (${entry.editions.length})` : "Source and version"}</summary>
            {#if entry.editions.length > 1}
              <ul class="editions">
                {#each entry.editions as e (e.id)}
                  <li>
                    <div><strong>{editionLabel(e)}</strong><br /><span class="mono faint">{e.digest.slice(0, 12)} · {e.sources[0]}</span></div>
                    <form method="POST" action="?/mode" class="mode" use:enhance>
                      <input type="hidden" name="id" value={e.id} /><input type="hidden" name="digest" value={e.digest} /><input type="hidden" name="revision" value={e.revision} /><input type="hidden" name="title" value={`${entry.title} (${editionLabel(e)})`} />
                      <label class="sr-only" for={`mode-${e.id}`}>Setting for {entry.title}, {editionLabel(e)}</label>
                      <select id={`mode-${e.id}`} name="mode" value={e.mode} class={e.mode} onchange={autosave}>
                        <option value="auto" disabled={e.status !== "imported"}>{t("Auto")}</option>
                        <option value="approve" disabled={e.status !== "imported"}>{t("Approve")}</option>
                        <option value="deny">{t("Deny")}</option>
                      </select>
                      <noscript><button class="btn sm">{t("Save")}</button></noscript>
                    </form>
                  </li>
                {/each}
              </ul>
            {:else}
              <p class="mono faint">Skill id {entry.name} · version {entry.editions[0]!.digest.slice(0, 16)}</p>
              {#each entry.editions[0]!.sources as source}<p class="mono faint">{source}</p>{/each}
            {/if}
          </details>
        </article>
      {/each}
    </div>

    {#if pages > 1}
      <nav aria-label={t("Skill pages")} class="pages">
        {#if page > 1}<a class="btn sm" href={href({ offset: library.offset - library.limit })}>{t("Previous")}</a>{:else}<span></span>{/if}
        <span class="small">Page {page} of {pages}</span>
        {#if page < pages}<a class="btn sm" href={href({ offset: library.offset + library.limit })}>{t("Next")}</a>{:else}<span></span>{/if}
      </nav>
    {/if}
  </section>
</div>

<style>
  .top { margin-bottom: 18px; } .top h1 { margin: 4px 0 6px; } .top p { margin: 0; } .top nav { margin-bottom: 8px; }
  .banner { padding: 10px 14px; border-radius: var(--r-md); border: 1px solid var(--line); margin: 0 0 16px; }
  .banner.clay { background: var(--clay-wash); color: var(--clay); } .banner.sage { background: var(--sage-wash); color: var(--sage); }
  .pending { margin-bottom: 18px; }
  .request { display: flex; justify-content: space-between; align-items: center; gap: 16px; padding: 10px 0; border-bottom: 1px solid var(--line-soft); }
  .request:last-child { border-bottom: 0; } .request p { margin: 0; } .request form { display: flex; gap: 8px; }

  .layout { display: grid; grid-template-columns: 250px minmax(0, 1fr); gap: 24px; align-items: start; }
  .rail { position: sticky; top: 16px; max-height: calc(100vh - 32px); overflow-y: auto; padding-right: 4px; }
  .rail-title { display: block; font-size: 11px; letter-spacing: 0.1em; text-transform: uppercase; color: var(--text-3); font-weight: 600; margin: 0 0 8px; }
  .rail ul { list-style: none; margin: 0 0 18px; padding: 0; display: grid; gap: 1px; }
  .rail li a { display: flex; justify-content: space-between; gap: 8px; padding: 7px 10px; border-radius: var(--r-sm); color: var(--text-2); text-decoration: none; font-size: 13.5px; }
  .rail li a:hover { background: var(--ink-2); color: var(--text); }
  .rail li a.on { background: var(--brass-wash); color: var(--text); font-weight: 600; }
  .n { color: var(--text-3); font-variant-numeric: tabular-nums; font-weight: 400; }
  .rail select, .toolbar select { border-radius: var(--r-sm); font-size: 13.5px; }
  .rail select { width: 100%; margin-bottom: 14px; }
  .legend { line-height: 1.5; }

  .toolbar { display: flex; flex-wrap: wrap; gap: 10px; margin-bottom: 10px; }
  .toolbar input { flex: 3 1 18rem; font-size: 14.5px; }
  .toolbar select { flex: 1 1 11rem; }
  .modes { display: flex; gap: 6px; flex-wrap: wrap; margin-bottom: 8px; }
  .chip { display: inline-flex; align-items: center; gap: 6px; height: 28px; padding: 0 12px; border: 1px solid var(--line); border-radius: 999px; font-size: 12.5px; color: var(--text-2); text-decoration: none; background: var(--ink-1); }
  .chip:hover { border-color: var(--line-strong); color: var(--text); }
  .chip.on { border-color: var(--brass); background: var(--brass-wash); color: var(--text); font-weight: 600; }
  .summary { color: var(--text-2); margin: 8px 0 12px; } .summary a { margin-left: 6px; }
  .empty { padding: 20px; }

  .list { display: grid; }
  .section { position: sticky; top: 0; z-index: 1; display: flex; align-items: baseline; gap: 12px; flex-wrap: wrap; margin: 18px 0 0; padding: 10px 2px 8px; font-size: 15px; background: var(--ink-0); border-bottom: 1px solid var(--line); }
  .section:first-child { margin-top: 0; } .section span { font-size: 12.5px; font-weight: 400; }
  .skill { display: grid; grid-template-columns: minmax(0, 1fr) 132px; gap: 4px 20px; padding: 14px 2px; border-bottom: 1px solid var(--line-soft); }
  .skill h3 { font-size: 15px; margin: 0 0 4px; }
  .desc { margin: 0; color: var(--text-2); font-size: 13.5px; line-height: 1.45; display: -webkit-box; -webkit-line-clamp: 2; line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; overflow-wrap: anywhere; }
  .meta { display: flex; gap: 6px; flex-wrap: wrap; align-items: center; margin: 8px 0 0; }
  .tag { padding: 1px 8px; border-radius: 999px; border: 1px solid rgb(var(--brass-rgb) / 0.35); color: var(--brass-2); background: var(--brass-wash); text-decoration: none; font-size: 11.5px; }
  .tag.soft { border-color: var(--line); color: var(--text-2); background: transparent; }
  .tag:hover { border-color: var(--line-strong); }
  .mode { display: flex; gap: 6px; align-self: start; justify-content: flex-end; }
  .mode select { min-width: 7rem; border-radius: var(--r-sm); font-size: 13px; }
  select.auto { border-color: rgb(var(--sage-rgb) / 0.5); color: var(--sage); }
  select.approve { border-color: rgb(var(--brass-rgb) / 0.5); color: var(--brass-2); }
  .mode-pill { justify-self: end; align-self: start; }
  .mode-pill.auto { color: var(--sage); border-color: rgb(var(--sage-rgb) / 0.35); background: var(--sage-wash); }
  .mode-pill.approve, .mode-pill.mixed { color: var(--brass-2); border-color: rgb(var(--brass-rgb) / 0.4); background: var(--brass-wash); }
  .more { grid-column: 1 / -1; font-size: 12.5px; } .more summary { cursor: pointer; color: var(--text-3); width: fit-content; }
  .more p { margin: 4px 0; }
  .editions { list-style: none; padding: 0; margin: 8px 0 0; display: grid; gap: 2px; }
  .editions li { display: grid; grid-template-columns: minmax(0, 1fr) 132px; gap: 12px; align-items: center; padding: 6px 8px; border-radius: var(--r-sm); background: var(--ink-1); }
  .mono { font: 11.5px ui-monospace, SFMono-Regular, Menlo, monospace; overflow-wrap: anywhere; }
  .pages { display: flex; justify-content: space-between; align-items: center; gap: 16px; padding: 18px 0; }
  .sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }

  @media (max-width: 860px) {
    .layout { grid-template-columns: minmax(0, 1fr); }
    .rail { position: static; max-height: none; overflow: visible; }
    .rail ul { display: flex; flex-wrap: wrap; gap: 6px; padding-bottom: 6px; margin-bottom: 10px; }
    .rail li a { white-space: nowrap; border: 1px solid var(--line); border-radius: 999px; padding: 5px 12px; }
    .legend { display: none; }
  }
  @media (max-width: 560px) {
    .skill, .editions li { grid-template-columns: minmax(0, 1fr); } .mode, .mode-pill { justify-self: start; justify-content: flex-start; }
    .request { display: block; }
  }
</style>
