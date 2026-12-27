<script lang="ts">
  import { setBookCurrency } from "$lib/currency.svelte";
  import BrandImg from "$lib/components/BrandImg.svelte";
  import { provideWords, translate } from "$lib/i18n";
  import "$lib/styles/app.css";
  import "$lib/styles/settings.css";
  import "$lib/styles/fluid.css";
  import "$lib/styles/luxe.css";
  import { fitTables } from "$lib/fit-tables";
  import { page } from "$app/state";
  import { onMount } from "svelte";
  import Icon from "$lib/components/Icon.svelte";
  import CommandPalette from "$lib/components/CommandPalette.svelte";
  import Tour from "$lib/components/Tour.svelte";
  import Tips from "$lib/components/Tips.svelte";
  import ThemeSelect from "$lib/components/ThemeSelect.svelte";
  import { initIconTheme } from "$lib/icons.svelte";
  import { DEFAULT_DESCRIPTION, HOME_ROUTE, LISTED, publicPath } from "$lib/public-site";
  import { initTheme } from "$lib/theme.svelte";
  import { goto, replaceState } from "$app/navigation";
  import { NAV_TIPS, guideFor } from "$lib/guidance";
  import { guide, hasSeen, loadPrefs, startTour } from "$lib/tour.svelte";
  import AccountingToolbar from "$lib/components/AccountingToolbar.svelte";
  import { integrityLabel, isCurrent, localiseNav, navSections, waitingRail } from "$lib/shell";

  let { data, children } = $props();
  // Once now (the server render and first paint), then whenever the book changes.
  const applyCurrency = () => setBookCurrency(data.currency);
  applyCurrency();
  $effect.pre(applyCurrency);
  provideWords(() => data.ui ?? {});
  const tx = (english: string) => translate(data.ui ?? {}, english);

  // Role-aware menu (lib/shell.ts navSections): sections the member can use, with what is waiting for
  // them as badges on the page that holds it. When the counts could not be loaded the rail says so (F15)
  // rather than showing no badges, which would read as an empty queue.
  const sections = $derived(data.shell ? localiseNav(navSections(data.shell), tx) : []);
  const rail = $derived(data.shell ? waitingRail(data.shell) : { state: "items" as const, items: [] });
  const waitingTotal = $derived(rail.state === "items" ? rail.items.reduce((n, i) => n + i.count, 0) : 0);
  const path = $derived(page.url.pathname);
  const canAsk = $derived(!data.shell?.permissions || data.shell.permissions.includes("copilot"));
  const current = $derived(sections.flatMap((s) => s.items).find((i) => isCurrent(i, path)));

  // Grouped menu: the group holding the current page is open; a person can open another (it folds the
  // one before) or fold the current one. Moving to another page goes back to following the page.
  // Collapsed groups still show what is waiting inside them as one badge on the heading.
  const currentGroup = $derived(sections.find((s) => !s.pinned && s.items.some((i) => isCurrent(i, path)))?.id ?? null);
  let picked = $state<string | null | undefined>(undefined);
  const openGroup = $derived(picked !== undefined ? picked : currentGroup);
  $effect(() => { void path; picked = undefined; });
  const toggleGroup = (id: string) => { picked = openGroup === id ? null : id; };
  const waitingIn = (s: { items: { badge?: { count: number; tone: "brass" | "clay" } }[] }) => {
    const n = s.items.reduce((t, i) => t + (i.badge?.count ?? 0), 0);
    return n ? { count: n, tone: s.items.some((i) => i.badge?.tone === "clay") ? "clay" as const : "brass" as const } : null;
  };
  /** Collapsed to icons, a group is one icon: pressing it opens the rail on that group. */
  function openRailOn(id: string) { picked = id; if (collapsed) toggleCollapsed(); }

  // Role model v2 (design 6.3); legacy names label memberships not yet migrated.
  const ROLE: Record<string, string> = { superuser: "Superuser", admin: "Admin", system_owner: "System owner", controller: "Controller", treasurer: "Treasurer",
    staff: "Staff", auditor: "Auditor", customer: "Customer", supplier: "Supplier", investor: "Investor", guest: "Guest",
    owner: "Superuser", approver: "Superuser", preparer: "Staff", member: "Staff" };
  const roleLabel = $derived(ROLE[data.shell?.role ?? data.session?.role ?? ""] ?? data.session?.role ?? "");

  // Guidance (lib/guidance.ts): a first-visit tour of each page, screen tips, and the Help centre.
  // What a person has toured is remembered per person and page in this browser.
  const who = $derived(data.session ? `${data.session.tenant ?? "t"}.${data.session.name ?? "me"}`.replace(/[^\w.@-]+/g, "_") : "anon");
  const pageGuide = $derived(guideFor(path));
  const paletteSections = $derived([...sections, ...localiseNav([{ id: "help", label: "Help", items: [
    { href: "/help", label: "Help centre", icon: "help", keywords: "guide tour tips how docs support faq glossary shortcuts" }] }], tx)]);
  let prefsLoaded = $state(false);
  onMount(() => { const main = document.getElementById("main"); return main ? fitTables(main) : undefined; });
  onMount(() => { loadPrefs(); prefsLoaded = true; const stopTheme = initTheme(); const stopIcons = initIconTheme(); return () => { stopTheme(); stopIcons(); }; });

  // First visit to a page: its tour starts by itself, unless the person turned that off. A page
  // opened with ?tour=1 (the Help centre's replay buttons) always starts it.
  $effect(() => {
    if (!prefsLoaded || !pageGuide) return;
    const g = pageGuide, forced = page.url.searchParams.get("tour") === "1";
    // Never over the sign-in page: it would cover the form for every new visitor (its tour is still in Help).
    if (!forced && (g.id === "signin" || !guide.auto || hasSeen(who, g.id))) return;
    const t = setTimeout(() => {
      if (guide.active || paletteOpen) return;
      if (forced) { const u = new URL(page.url); u.searchParams.delete("tour"); try { replaceState(u, page.state); } catch { /* keeps the parameter */ } }
      startTour(g);
    }, forced ? 400 : 1000);
    return () => clearTimeout(t);
  });
  function tourThisPage() { if (pageGuide) { drawerOpen = false; startTour(pageGuide); } }

  let paletteOpen = $state(false);
  let drawerOpen = $state(false);
  let collapsed = $state(false);
  // The icon-only rail exists on wide screens only. A phone's drawer is always the full menu, even when the
  // desktop rail was collapsed in this browser before (the preference is shared).
  let wide = $state(true);
  onMount(() => {
    const q = window.matchMedia("(min-width: 901px)");
    const set = () => { wide = q.matches; };
    set(); q.addEventListener("change", set);
    return () => q.removeEventListener("change", set);
  });
  const iconRail = $derived(collapsed && wide);

  // The collapsed rail is a per-browser convenience; storage can be unavailable (private windows).
  const KEY = "kuber.nav.collapsed";
  onMount(() => { try { collapsed = localStorage.getItem(KEY) === "1"; } catch { /* default: expanded */ } });
  function toggleCollapsed() {
    collapsed = !collapsed;
    try { localStorage.setItem(KEY, collapsed ? "1" : "0"); } catch { /* not remembered */ }
  }
  // Leaving a page closes the mobile drawer.
  $effect(() => { void path; drawerOpen = false; });

  function onKey(e: KeyboardEvent) {
    if (!data.shell) return;
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") { e.preventDefault(); paletteOpen = !paletteOpen; }
    else if ((e.metaKey || e.ctrlKey) && e.key === "\\") { e.preventDefault(); toggleCollapsed(); }
    else if (e.key === "Escape" && drawerOpen) drawerOpen = false;
  }
</script>

<svelte:window onkeydown={onKey} />
<svelte:head>
  <title>{current && current.href !== "/" ? `${current.label} · Q-Kuber` : "Q-Kuber"}</title>
  {#if page.route.id !== "/blog/[slug]"}
    {@const blog = path === "/blog"}
    {@const canonical = page.url.origin + publicPath(path) + (blog && Number(page.url.searchParams.get("p")) > 1 ? "?p=" + Number(page.url.searchParams.get("p")) : "")}
    <meta name="description" content={LISTED[publicPath(path)] ?? DEFAULT_DESCRIPTION} />
    {#if publicPath(path) in LISTED}<link rel="canonical" href={canonical} />{/if}
    <meta property="og:type" content="website" />
    <meta property="og:url" content={blog ? canonical : "https://qkuber.com/"} />
    <meta property="og:title" content={blog ? "Q-Kuber Blog" : "Q-Kuber: The Quantum Accountant"} />
    <meta property="og:description" content={blog ? LISTED["/blog"] : DEFAULT_DESCRIPTION} />
    <meta property="og:image" content="https://qkuber.com/og-q-kuber.png" />
    <meta property="og:image:width" content="1200" />
    <meta property="og:image:height" content="627" />
  {/if}
</svelte:head>

{#snippet brandMark()}
  <span class="mark" aria-hidden="true"><BrandImg size={34} /></span>
{/snippet}

{#if data.shell}
  <a class="skip" href="#main">{tx("Skip to content")}</a>
  <div class="shell" class:collapsed class:agent-route={path === "/agent"}>
    <header class="topbar">
      <button class="icon-btn" onclick={() => (drawerOpen = true)} aria-label={tx("Open menu")} aria-controls="nav" aria-expanded={drawerOpen}>
        <Icon name="menu" size={20} />
        {#if waitingTotal}<span class="dot" aria-hidden="true"></span>{/if}
      </button>
      <a class="brand" href="/" aria-label={tx("Q-Kuber home")}>{@render brandMark()}<span class="word">{tx("Q-Kuber")}</span></a>
      <span class="crumb">{current && current.href !== "/" ? current.label : ""}</span>
      <a class="icon-btn" href="/help" aria-label={tx("Help centre")}><Icon name="help" size={19} /></a>
      <button class="icon-btn" onclick={() => (paletteOpen = true)} aria-label={tx("Search pages or ask Q-Kuber")}><Icon name="search" size={19} /></button>
    </header>

    {#if drawerOpen}
      <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
      <div class="drawer-scrim" onclick={() => (drawerOpen = false)}></div>
    {/if}

    <aside class="rail" id="nav" class:open={drawerOpen} aria-label={tx("Q-Kuber")}>
      <div class="rail-head">
        <a class="brand" href="/" aria-label={tx("Q-Kuber home")}>{@render brandMark()}<span class="word">{tx("Q-Kuber")}</span></a>
        <button class="icon-btn collapse" onclick={toggleCollapsed} aria-label={collapsed ? tx("Expand menu") : tx("Collapse menu")}
          title={collapsed ? "Expand menu (⌘\\)" : "Collapse menu (⌘\\)"} aria-pressed={collapsed}><Icon name="panel" size={18} /></button>
        <button class="icon-btn close" onclick={() => (drawerOpen = false)} aria-label={tx("Close menu")}><Icon name="x" size={18} /></button>
      </div>

      <button class="capture-btn" onclick={() => (paletteOpen = true)} title={tx("Go to a page or ask Q-Kuber (⌘K)")}>
        <Icon name={canAsk ? "spark" : "search"} size={16} />
        <span class="lbl">{canAsk ? tx("Ask or jump to…") : tx("Jump to…")}</span>
        <span class="kbd">{tx("⌘K")}</span>
      </button>

      {#if rail.state === "unavailable"}
        <div class="unavailable" role="status"
          title={tx("Q-Kuber could not load what is waiting for you. This is not an empty queue: reload, or check that the core is running.")}>
          <Icon name="alert" size={16} /><span class="lbl">{tx("Counts unavailable")}</span><span class="count clay">?</span>
        </div>
      {/if}

      <nav aria-label={tx("Main")}>
        {#each sections as section (section.id)}
          {@const open = section.pinned || openGroup === section.id}
          {@const waiting = waitingIn(section)}
          <div class="section" class:group={!section.pinned} class:open>
            {#if section.pinned}
              <div class="sl" id="sl-{section.id}">{section.label}</div>
            {:else if iconRail}
              <button type="button" class="gh icon-only" onclick={() => openRailOn(section.id)} title={waiting ? `${section.label} · ${waiting.count} waiting` : section.label}
                aria-label="{section.label}{waiting ? `, ${waiting.count} waiting` : ''}">
                <span class="ic"><Icon name={section.icon ?? "list"} size={20} /></span>
                {#if waiting}<span class="count {waiting.tone}" aria-hidden="true">{waiting.count}</span>{/if}
              </button>
            {:else}
              <button type="button" class="gh" onclick={() => toggleGroup(section.id)} aria-expanded={open} aria-controls="grp-{section.id}" id="sl-{section.id}">
                <span class="lbl">{section.label}</span>
                {#if waiting && !open}<span class="count {waiting.tone}" aria-label="{waiting.count} waiting">{waiting.count}</span>{/if}
                <span class="chev" aria-hidden="true"><Icon name="chevron" size={14} /></span>
              </button>
            {/if}
            {#if open && !(iconRail && !section.pinned)}
              <ul id="grp-{section.id}" aria-labelledby="sl-{section.id}">
                {#each section.items as item (item.href)}
                  {@const on = isCurrent(item, path)}
                  <li>
                    <a href={item.href} class:on aria-current={on ? "page" : undefined}
                      title={iconRail ? (item.badge ? `${item.label} · ${item.badge.count} waiting` : item.label) : undefined}
                      data-tip={iconRail ? undefined : NAV_TIPS[item.href]}>
                      <span class="ic"><Icon name={item.icon} size={20} /></span>
                      <span class="lbl">{item.label}</span>
                      {#if item.badge}
                        <span class="count {item.badge.tone}" aria-label="{item.badge.count} waiting">{item.badge.count}</span>
                      {/if}
                      {#if item.locked && !item.label.includes("Premium")}<span class="premium">Premium</span>{/if}
                    </a>
                  </li>
                {/each}
              </ul>
            {/if}
          </div>
        {/each}
      </nav>

      <div class="rail-foot">
        <div class="guide-links">
          <a id="help-link" href="/help" class:on={path.startsWith("/help")} title={collapsed ? tx("Help centre") : undefined} data-tip={collapsed ? undefined : NAV_TIPS["/help"]}>
            <span class="ic"><Icon name="help" size={17} /></span><span class="lbl">{tx("Help centre")}</span></a>
          <a href="/privacy" class:on={path === "/privacy"} title={tx("Privacy")}>
            <span class="ic"><Icon name="shield" size={17} /></span><span class="lbl">{tx("Privacy")}</span></a>
          <button type="button" onclick={tourThisPage} disabled={!pageGuide} title={collapsed ? tx("Tour this page") : undefined}
            data-tip={collapsed ? undefined : "Replay the guided tour of this page."}>
            <span class="ic"><Icon name="compass" size={17} /></span><span class="lbl">{tx("Tour this page")}</span></button>
          <a href="/help/appearance" class:on={path === "/help/appearance"} title={tx("Icon themes")}>
            <span class="ic"><Icon name="spark" size={20} /></span><span class="lbl">{tx("Icon themes")}</span></a>
          <ThemeSelect variant="button" labelled={!collapsed} />
        </div>
        <div class="integrity" class:ok={data.shell.intact === true} class:unknown={data.shell.intact === null}
          title={data.shell.intact === null ? "The integrity check could not run on this visit; this does not mean the ledger is intact or broken." : "Every posted journal is chained with SHA-256; this is recomputed on each visit."}>
          <Icon name="shield" size={16} />
          <span class="lbl">{tx(integrityLabel(data.shell.intact))}</span>
        </div>
        <div class="who" aria-label={tx("Your account")} role="group">
          <div class="avatar" aria-hidden="true" title="{data.session?.name} · {roleLabel}">{data.session?.name?.[0]?.toUpperCase()}</div>
          <div class="who-text">
            <div class="who-name">{data.session?.name}</div>
            <div class="small"><span class="role">{roleLabel}</span> · {data.session?.book} · {data.session?.tenant}</div>
          </div>
        </div>
        <form method="POST" action="/signin?/signout" class="signout">
          <button type="submit" title={collapsed ? tx("Sign out") : undefined}><span class="ic"><Icon name="signout" size={17} /></span><span class="lbl">{tx("Sign out")}</span></button>
        </form>
      </div>
    </aside>

    <main class="main" id="main" tabindex="-1">
      {#if "guest" in data && data.guest}<div class="guest-banner" role="note">{tx("You're exploring a demo organisation as the shared Guest. Everything you do is visible to other visitors.")}</div>{/if}
      {#if data.accounting}<AccountingToolbar context={data.accounting} />{/if}
      {@render children()}
    </main>
  </div>
  <CommandPalette sections={paletteSections} {canAsk} bind:open={paletteOpen} />

{:else}
  <!-- Visitors have no menu: the help pages still need a way home. A full load, so "/" is the home page again. -->
  {#if path === "/help" || path.startsWith("/help/")}<p class="way-home"><a class="btn quiet sm" href="/" data-sveltekit-reload>← {tx("Home")}</a></p>{/if}
  {#if path !== HOME_ROUTE}<div class="floating-theme"><ThemeSelect variant="button" labelled={false} /></div>{/if}
  {@render children()}
{/if}

<Tour {who} />
<Tips {path} />

<style>
  .premium { margin-left: auto; font-size: 10.5px; font-weight: 700; letter-spacing: .05em; text-transform: uppercase; padding: 1px 6px; border-radius: 999px; background: var(--brass-wash); color: var(--text-2); }
  .shell { --rail-w: 272px; display: grid; grid-template-columns: var(--rail-w) minmax(0, 1fr); min-height: 100vh; transition: grid-template-columns .2s var(--ease); }
  .shell.collapsed { --rail-w: 84px; }
  .shell.agent-route { display:block; min-height:100dvh; }
  .shell.agent-route > .rail, .shell.agent-route > .topbar { display:none; }
  .shell.agent-route > .main { width:100%; max-width:none; min-height:100dvh; padding:env(safe-area-inset-top, 0px) 0 0; }
  .skip { position: absolute; left: -9999px; top: 8px; z-index: 80; padding: 8px 14px; border-radius: var(--r-md); background: var(--brass); color: var(--brass-ink); font-weight: 600; }
  .skip:focus { left: 8px; }
  .topbar { display: none; }

  .rail {
    position: sticky; top: 0; height: 100vh; display: flex; flex-direction: column; gap: 14px; min-width: 0;
    padding: 18px 12px 14px; border-right: 1px solid var(--line-soft); overflow: hidden;
    background: linear-gradient(180deg, var(--ink-1) 0%, var(--ink-0) 60%);
  }
  .rail-head { display: flex; align-items: center; justify-content: space-between; gap: 6px; min-height: 40px; }
  .brand { display: flex; align-items: center; gap: 10px; padding: 4px 6px; color: var(--brass); min-width: 0; }
  .mark { display: inline-flex; flex: none; }
  .word { font-family: var(--serif); font-size: 25px; color: var(--text); letter-spacing: 0.01em; font-variation-settings: "opsz" 48; }
  .icon-btn { position: relative; display: inline-grid; place-items: center; width: 34px; height: 34px; flex: none; border-radius: 9px; border: 0;
    background: none; color: var(--text-2); cursor: pointer; transition: background .12s var(--ease), color .12s var(--ease); }
  .icon-btn:hover { background: var(--ink-2); color: var(--text); }
  .icon-btn.close { display: none; }

  .capture-btn {
    display: flex; align-items: center; gap: 10px; width: 100%; height: 40px; padding: 0 12px; flex: none;
    border-radius: var(--r-md); border: 1px solid rgb(var(--brass-rgb) / 0.32); background: var(--brass-wash);
    color: var(--brass-2); font: 600 13.5px var(--sans); cursor: pointer; transition: background 0.15s var(--ease), border-color .15s var(--ease);
  }
  .capture-btn:hover { background: rgb(var(--brass-rgb) / 0.18); border-color: rgb(var(--brass-rgb) / 0.55); }
  .capture-btn .lbl { flex: 1; text-align: left; white-space: nowrap; }
  .kbd { font-size: 11px; font-weight: 600; padding: 2px 6px; border-radius: 5px; border: 1px solid rgb(var(--brass-rgb) / .3); color: var(--brass); }

  .unavailable { display: flex; align-items: center; gap: 10px; height: 36px; padding: 0 12px; border-radius: var(--r-md);
    background: var(--clay-wash); color: var(--clay); font-weight: 600; font-size: 13px; }
  .unavailable .lbl { flex: 1; }

  nav { flex: 1; min-height: 0; overflow-y: auto; overflow-x: hidden; margin: 0 -4px; padding: 0 4px; scrollbar-width: thin; }
  .section + .section { margin-top: 12px; }
  .section.group + .section.group { margin-top: 2px; }
  .gh { all: unset; box-sizing: border-box; display: flex; align-items: center; gap: 8px; width: 100%; height: 32px; padding: 0 10px 0 12px; border-radius: var(--r-md); cursor: pointer;
    color: var(--text-2); font-size: 12px; letter-spacing: .1em; text-transform: uppercase; font-weight: 600; white-space: nowrap; }
  .gh:hover { background: var(--ink-2); color: var(--text); }
  .gh:focus-visible { outline: 2px solid var(--brass); outline-offset: -2px; }
  .gh .lbl { flex: 1; overflow: hidden; text-overflow: ellipsis; }
  .gh .chev { display: inline-flex; flex: none; color: var(--text-3); transform: rotate(0deg); transition: transform .15s var(--ease); }
  .group.open .gh { color: var(--text); }
  .group.open .gh .chev { transform: rotate(90deg); }
  .group.open ul { margin-bottom: 6px; }
  .gh.icon-only { position: relative; justify-content: center; height: 34px; padding: 0; }
  .sl { font-size: 10.5px; letter-spacing: .14em; text-transform: uppercase; color: var(--text-3); font-weight: 600; padding: 0 12px 4px; white-space: nowrap; }
  nav ul { list-style: none; margin: 0; padding: 0; display: grid; gap: 1px; }
  nav a {
    position: relative; display: flex; align-items: center; gap: 11px; height: 34px; padding: 0 10px 0 12px; border-radius: var(--r-md);
    color: var(--text-2); font-weight: 500; font-size: 13.5px; white-space: nowrap;
    transition: background 0.12s var(--ease), color 0.12s var(--ease);
  }
  nav a:hover { background: rgb(var(--brass-rgb) / 0.07); color: var(--text); }
  nav a.on { background: linear-gradient(100deg, rgb(var(--brass-rgb) / 0.2), rgb(var(--brass-rgb) / 0.04)); color: var(--text); box-shadow: inset 0 0 0 1px rgb(var(--brass-rgb) / 0.28), inset 0 1px 0 var(--glass-shine); }
  nav a.on::before { content: ""; position: absolute; left: 0; top: 8px; bottom: 8px; width: 3px; border-radius: 0 3px 3px 0; background: var(--brass); }
  nav a.on .ic { color: var(--brass-2); }
  .ic { display: inline-flex; flex: none; color: var(--text-2); transition: color .12s var(--ease); }
  nav a:hover .ic { color: var(--text-2); }
  nav a .lbl { flex: 1; overflow: hidden; text-overflow: ellipsis; }

  .count { font-size: 11px; font-weight: 700; min-width: 22px; height: 20px; padding: 0 7px; border-radius: 999px; flex: none;
    display: inline-flex; align-items: center; justify-content: center; background: var(--ink-3); color: var(--text-2); }
  .count.brass { background: var(--brass-wash); color: var(--brass-2); }
  .count.clay { background: var(--clay-wash); color: var(--clay); }

  .rail-foot { display: grid; gap: 12px; flex: none; }
  .guide-links { display: grid; gap: 1px; }
  .way-home { margin: 0; padding: calc(12px + env(safe-area-inset-top, 0px)) 16px 0; }
  .floating-theme { position: fixed; top: calc(14px + env(safe-area-inset-top, 0px)); right: 14px; z-index: 30; width: 40px; border-radius: 999px; border: 1px solid var(--line); background: color-mix(in srgb, var(--ink-1) 88%, transparent); backdrop-filter: blur(8px); }
  .floating-theme :global(.cycle) { height: 38px; justify-content: center; padding: 0; border-radius: 999px; }
  .guide-links a, .guide-links button { display: flex; align-items: center; gap: 11px; height: 32px; padding: 0 10px 0 12px; border-radius: var(--r-md); border: 0; background: none;
    color: var(--text-3); font: 500 13px var(--sans); white-space: nowrap; cursor: pointer; text-align: left; transition: background .12s var(--ease), color .12s var(--ease); }
  .guide-links a:hover, .guide-links button:hover:not(:disabled) { background: var(--ink-2); color: var(--text); }
  .guide-links a.on { color: var(--text); background: var(--ink-2); }
  .guide-links button:disabled { opacity: .45; cursor: default; }
  .guide-links .ic { display: inline-flex; flex: none; }
  .integrity { display: flex; align-items: center; gap: 8px; font-size: 12.5px; color: var(--clay); padding: 0 12px; white-space: nowrap; }
  .integrity.ok { color: var(--sage); }
  .integrity.unknown { color: var(--text-3); }
  .who { display: flex; align-items: center; gap: 10px; padding: 12px 4px 0 6px; border-top: 1px solid var(--line-soft); }
  .avatar { width: 32px; height: 32px; flex: none; border-radius: 50%; display: grid; place-items: center; background: var(--ink-3);
    color: var(--brass-2); font-family: var(--serif); font-size: 16px; border: 1px solid var(--line); }
  .who-text { flex: 1; min-width: 0; }
  .who-name { font-weight: 600; font-size: 13.5px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .role { color: var(--brass-2); font-weight: 600; }
  .signout { margin: -6px 0 0; }
  .signout button { display: flex; align-items: center; gap: 11px; width: 100%; height: 32px; padding: 0 10px 0 12px; border-radius: var(--r-md); border: 0; background: none;
    color: var(--text-3); font: 500 13px var(--sans); white-space: nowrap; cursor: pointer; text-align: left; }
  .signout button:hover { background: var(--ink-2); color: var(--text); }
  .signout .ic { display: inline-flex; flex: none; }
  .small { font-size: 11.5px; color: var(--text-3); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .main { min-width: 0; padding: var(--gutter) var(--gutter) 56px; max-width: 1760px; width: 100%; margin-inline: auto; }
  .main:focus { outline: none; }

  /* Desktop: the menu is a sheet of glass floating clear of the window edges. */
  @media (min-width: 901px) {
    .rail { top: 12px; height: calc(100vh - 24px); margin: 12px 0 12px 12px; border: 1px solid var(--glass-edge); border-radius: 24px;
      background: var(--glass); backdrop-filter: var(--blur); box-shadow: inset 0 1px 0 var(--glass-shine), var(--lift); }
    .capture-btn { height: 44px; border-radius: 14px; box-shadow: inset 0 1px 0 var(--glass-shine); }
  }

  /* Collapsed desktop rail: icons only, labels as tooltips, badges as a corner count. */
  @media (min-width: 901px) {
    .collapsed .word, .collapsed .lbl, .collapsed .kbd, .collapsed .sl, .collapsed .who-text { display: none; }
    .collapsed .rail-head { flex-direction: column; gap: 4px; }
    .collapsed .rail { padding-inline: 10px; gap: 10px; }
    .collapsed .rail-foot { gap: 8px; }
    .collapsed nav { scrollbar-gutter: stable both-edges; }
    .collapsed .brand { padding: 4px 0; }
    .collapsed .capture-btn, .collapsed .unavailable { justify-content: center; padding: 0; }
    .collapsed .section + .section { margin-top: 10px; padding-top: 10px; border-top: 1px solid var(--line-soft); }
    .collapsed nav a, .collapsed .guide-links a, .collapsed .guide-links button, .collapsed .guide-links :global(.cycle) { justify-content: center; padding: 0; }
    .collapsed nav a .count { position: absolute; top: 2px; right: 4px; min-width: 16px; height: 16px; padding: 0 4px; font-size: 9.5px; }
    .collapsed .unavailable .count { display: none; }
    .collapsed .integrity { justify-content: center; padding: 0; }
    .collapsed .who { justify-content: center; padding: 12px 0 0; }
    .collapsed .signout button { justify-content: center; padding: 0; }
  }

  /* Mobile: top bar and a slide-in drawer. */
  @media (max-width: 900px) {
    /* Rows hug their content; without this a short page stretches the top bar row to fill the screen. */
    .shell, .shell.collapsed { grid-template-columns: minmax(0, 1fr); align-content: start; }
    .topbar { position: sticky; top: 0; z-index: 40; display: flex; align-items: center; gap: 8px;
      /* Under a phone's status bar (the iOS app, or a home-screen web app) the bar grows by the inset, so its colour fills the strip. */
      height: calc(56px + env(safe-area-inset-top, 0px)); padding: env(safe-area-inset-top, 0px) max(10px, env(safe-area-inset-right, 0px)) 0 max(10px, env(safe-area-inset-left, 0px));
      background: var(--glass-strong); backdrop-filter: var(--blur); border-bottom: 1px solid var(--glass-edge); }
    .topbar .brand .word { font-size: 21px; }
    .topbar .crumb { flex: 1; min-width: 0; color: var(--text-3); font-size: 13px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .topbar .crumb:not(:empty)::before { content: "/"; margin-right: 8px; color: var(--line); }
    .dot { position: absolute; top: 7px; right: 7px; width: 8px; height: 8px; border-radius: 50%; background: var(--brass); box-shadow: 0 0 0 2px var(--ink-0); }
    .rail { position: fixed; z-index: 50; left: 0; top: 0; bottom: 0; height: auto; width: min(300px, 86vw); padding-top: max(18px, calc(env(safe-area-inset-top, 0px) + 8px));
      transform: translateX(-102%); visibility: hidden; transition: transform .22s var(--ease), visibility 0s linear .22s; box-shadow: none; background: var(--glass-strong); backdrop-filter: var(--blur); }
    /* Closed, the drawer is off screen and out of reach of the keyboard and screen readers; its shadow shows only while it is open. */
    .rail.open { transform: none; visibility: visible; transition: transform .22s var(--ease), visibility 0s; box-shadow: 20px 0 60px rgb(var(--shadow-rgb) / .5); }
    .rail-head .collapse { display: none; }
    .icon-btn.close { display: inline-grid; }
    .kbd { display: none; }
    /* Thumb-sized group headings in the drawer. */
    .gh { height: 42px; }
    .drawer-scrim { position: fixed; inset: 0; z-index: 45; background: rgb(var(--scrim-rgb) / 0.6); }
  }
  @media (prefers-reduced-motion: reduce) { .shell, .rail { transition: none; } }
  .guest-banner { margin: 0 0 16px; padding: 8px 14px; border-radius: 8px; font-size: 13px; color: var(--text-2); background: rgb(var(--brass-rgb) / 0.10); border: 1px solid rgb(var(--brass-rgb) / 0.30); }
</style>
