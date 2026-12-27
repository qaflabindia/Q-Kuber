<script lang="ts">
  import { useT } from "$lib/i18n";
  const tl = useT();
  import { onMount, tick } from "svelte";
  import Icon from "$lib/components/Icon.svelte";
  import FinanceRoutines from "$lib/components/FinanceRoutines.svelte";
  import { routineCases } from "$lib/finance-routines";
  import ThemeSelect from "$lib/components/ThemeSelect.svelte";
  import { CONCEPTS, FAQ, GLOSSARY, GROUPS, GUIDES, SHORTCUTS, guideFor, searchHelp } from "$lib/guidance";
  import { navSections } from "$lib/shell";
  import { guide, hasSeen, loadPrefs, resetSeen, setAuto, setTips } from "$lib/tour.svelte";

  let { data } = $props();

  const who = $derived(data.session ? `${data.session.tenant ?? "t"}.${data.session.name ?? "me"}`.replace(/[^\w.@-]+/g, "_") : "anon");
  // Pages in this person's menu are marked, so "can I even do this?" has an answer. The menu is a
  // convenience; the core decides what a role may do.
  const mine = $derived(new Set(data.shell ? navSections(data.shell).flatMap((s) => s.items.map((i) => i.href)) : []));
  const inMenu = (href: string) => data.shell ? [...mine].some((h) => h === href || (href.startsWith("/reports") && h.startsWith("/reports"))) : null;

  let query = $state("");
  let routines: ReturnType<typeof FinanceRoutines>;
  const hits = $derived.by(() => {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    if (!words.length) return [];
    const prompts = routineCases.flatMap((c) => {
      const title = (c.id + " · " + c.what).toLowerCase();
      const terms = [title, c.group, c.primitive, c.who, c.why, c.where, c.when, c.how, c.question, c.boundary,
        c.output, c.example, c.recovery, c.proof, ...c.input, ...c.process, c.priority ? "Priority " + c.priority : ""].join(" ").toLowerCase();
      if (!words.every((word) => terms.includes(word))) return [];
      return [{ kind: "prompt", anchor: "routine-" + c.id, title: c.id + " · " + c.what, text: c.group + " · " + c.primitive,
        score: words.reduce((n, word) => n + (title.includes(word) ? 3 : 1), 0) }];
    });
    return [...searchHelp(query), ...prompts].sort((a, b) => b.score - a.score);
  });
  let open = $state<Set<string>>(new Set());
  let glossaryQuery = $state("");
  const glossary = $derived(GLOSSARY.filter((g) => !glossaryQuery.trim() || `${g.term} ${g.def}`.toLowerCase().includes(glossaryQuery.trim().toLowerCase())));
  let activeSection = $state("start");
  let ready = $state(false);

  // Getting-started checklist, remembered per browser.
  const CHECK = [
    { id: "passkey", text: "Sign in with a passkey", href: "/signin", more: "Your device is your key. Add a second passkey from Members & access so one lost device never locks you out." },
    { id: "tour", text: "Take the tour of the Canvas", href: "/?tour=1", more: "Two minutes: the menu, ⌘K, the ledger check and how plans work." },
    { id: "import", text: "Import a bank statement", href: "/import", more: "Q-Kuber reads each line, skips duplicates and proves the totals." },
    { id: "review", text: "Review the drafts it made", href: "/review", more: "Approve or correct. Each correction teaches Q-Kuber a rule." },
    { id: "report", text: "Open the balance sheet", href: "/reports/balance-sheet", more: "Every figure drills down to the entries behind it." },
    { id: "ask", text: "Ask Q-Kuber a question", href: "/", more: "Try: 'what did I spend on rent this quarter?'. Chat prepares plans; a person approves." },
  ];
  let done = $state<Record<string, boolean>>({});
  const CK = "kuber.help.checklist";
  const doneCount = $derived(CHECK.filter((c) => done[c.id]).length);
  function toggleCheck(id: string) {
    done = { ...done, [id]: !done[id] };
    try { localStorage.setItem(CK, JSON.stringify(done)); } catch { /* not remembered */ }
  }

  const seenCount = $derived.by(() => { void guide.version; return ready ? GUIDES.filter((g) => hasSeen(who, g.id)).length : 0; });

  function setOpen(id: string, on: boolean) { const n = new Set(open); if (on) n.add(id); else n.delete(id); open = n; }
  async function reveal(anchor: string) {
    if (anchor.startsWith("page-") || anchor.startsWith("faq-")) setOpen(anchor, true);
    if (anchor.startsWith("routine-")) routines?.resetFilters();
    await tick();
    const target = document.getElementById(anchor);
    if (target instanceof HTMLDetailsElement) target.open = true;
    document.getElementById(anchor)?.scrollIntoView({ behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: "start" });
    history.replaceState(null, "", `#${anchor}`);
  }
  function jump(h: { anchor: string }) { query = ""; reveal(h.anchor); }

  onMount(() => {
    loadPrefs(); ready = true;
    try { done = JSON.parse(localStorage.getItem(CK) ?? "{}"); } catch { done = {}; }
    if (location.hash.length > 1) reveal(decodeURIComponent(location.hash.slice(1)));
    // Highlight the section being read in the contents list.
    const io = new IntersectionObserver((es) => { for (const e of es) if (e.isIntersecting) activeSection = e.target.id; }, { rootMargin: "-20% 0px -70% 0px" });
    document.querySelectorAll("[data-section]").forEach((s) => io.observe(s));
    return () => io.disconnect();
  });

  const SECTIONS = [["start", "Getting started"], ["routines", "Finance test prompts"], ["pages", "Every page"], ["concepts", "How Q-Kuber works"], ["faq", "Common questions"], ["glossary", "Glossary"], ["keys", "Shortcuts"], ["prefs", "Appearance, tours and tips"]] as const;
  const byGroup = $derived(GROUPS.map((g) => ({ group: g, pages: GUIDES.filter((x) => x.group === g) })).filter((g) => g.pages.length));
  const KIND: Record<string, string> = { prompt: "Prompt", page: "Page", task: "How to", concept: "Concept", glossary: "Term", faq: "Question" };
  const tourHref = (g: (typeof GUIDES)[number]) => `${g.href}${g.href.includes("?") ? "&" : "?"}tour=1`;
  const canTour = (g: (typeof GUIDES)[number]) => guideFor(g.href)?.id === g.id;
</script>

<svelte:head><title>{tl("Help centre: accounting guides and glossary · Q-Kuber")}</title></svelte:head>

<div class="help">
  <header class="top">
    <p class="eyebrow">{tl("Help centre")}</p>
    <h1>{tl("How can we help?")}</h1>
    <p><a href="/help/quantum">{tl("Quantum (Premium): getting started and documentation →")}</a></p>
    <p><a href="#routines">{tl("Finance test prompts by module")} · {routineCases.length} {tl("tasks")} →</a></p>
    <p><a href="/help/finance-questions">{tl("60 finance questions: Investor, Business owner, Technology and Operations →")}</a></p>
    <p class="lede">{tl("Every page explained, answers to common questions, and your tour and tip settings. Search, or browse below.")}</p>
    <p class="lede">Still stuck? Email us at <a href="mailto:crew@qkuber.com">{tl("crew@qkuber.com")}</a>. Read how we handle your data in our <a href="/privacy">{tl("product privacy notice")}</a>.</p>
    <div class="search" role="search">
      <Icon name="search" size={18} />
      <input id="help-search" type="search" placeholder={tl("Search: approve, reconcile, passkey, suspense…")} bind:value={query} aria-label={tl("Search the help centre")} autocomplete="off" />
      {#if query}<button class="clear" type="button" onclick={() => (query = "")} aria-label={tl("Clear search")}><Icon name="x" size={16} /></button>{/if}
    </div>
  </header>

  {#if query.trim()}
    <section class="results" aria-live="polite" aria-label={tl("Search results")}>
      <p class="count">{hits.length ? `${hits.length} ${hits.length === 1 ? "result" : "results"}` : "Nothing matches. Try a shorter word, or browse the pages below."}</p>
      <ul>
        {#each hits.slice(0, 30) as h}
          <li><button type="button" onclick={() => jump(h)}>
            <span class="kind">{KIND[h.kind]}</span><span class="t">{h.title}</span><span class="s">{h.text}</span>
          </button></li>
        {/each}
      </ul>
    </section>
  {/if}

  <div class="layout">
    <nav class="toc" aria-label={tl("Contents")}>
      {#each SECTIONS as [id, label]}
        <a href="#{id}" class:on={activeSection === id} onclick={(e) => { e.preventDefault(); reveal(id); }}>{label}</a>
      {/each}
    </nav>

    <div class="content">
      <section id="start" data-section>
        <h2>{tl("Getting started")}</h2>
        <p class="sub">{tl("Six steps that take you from a new sign-in to a reviewed set of books. Tick them off as you go; this is saved in your browser.")}</p>
        <div class="progress" role="progressbar" aria-valuemin="0" aria-valuemax={CHECK.length} aria-valuenow={doneCount} aria-label={tl("Getting started progress")}>
          <span style="width:{(doneCount / CHECK.length) * 100}%"></span>
        </div>
        <ol class="check">
          {#each CHECK as c, i}
            <li class:done={done[c.id]}>
              <label><input type="checkbox" checked={!!done[c.id]} onchange={() => toggleCheck(c.id)} /><span class="n">{i + 1}</span><span class="tx">{c.text}</span></label>
              <p>{c.more}</p>
              <a class="btn quiet sm" href={c.href}>{tl("Open")} <Icon name="arrowRight" size={14} /></a>
            </li>
          {/each}
        </ol>
      </section>

      <section id="routines" data-section>
        <h2>{tl("Finance test prompts")}</h2>
        <FinanceRoutines bind:this={routines} />
      </section>

      <section id="pages" data-section>
        <div class="row">
          <h2>{tl("Every page")}</h2>
          <div class="grow"></div>
          <button type="button" class="link" onclick={() => (open = new Set(GUIDES.map((g) => `page-${g.id}`)))}>{tl("Expand all")}</button>
          <button type="button" class="link" onclick={() => (open = new Set())}>{tl("Collapse all")}</button>
        </div>
        <p class="sub">{tl("Each page has a short tour. “Start tour” takes you there and plays it.")} {#if ready}You have seen {seenCount} of {GUIDES.length}.{/if}</p>
        <div id="help-pages">
          {#each byGroup as { group, pages }}
            <h3 class="grp">{group}</h3>
            {#each pages as g (g.id)}
              {@const id = `page-${g.id}`}
              {@const isOpen = open.has(id)}
              {@const menu = inMenu(g.href)}
              <article class="acc" {id} class:open={isOpen}>
                <button type="button" class="head" aria-expanded={isOpen} aria-controls="{id}-body" onclick={() => setOpen(id, !isOpen)}>
                  <span class="name">{g.title}</span>
                  {#if menu === true}<span class="pill ok">{tl("In your menu")}</span>{:else if menu === false}<span class="pill">{tl("Not in your menu")}</span>{/if}
                  {#if ready && hasSeen(who, g.id)}<span class="pill seen" title={tl("You have completed this page's tour")}>{tl("Toured")}</span>{/if}
                  <span class="sum">{g.summary}</span>
                  <span class="chev" aria-hidden="true"><Icon name="chevron" size={16} /></span>
                </button>
                {#if isOpen}
                  <div class="body" id="{id}-body">
                    <p class="who"><strong>{tl("Who:")}</strong> {g.who}</p>
                    <h4>{tl("What you will see")}</h4>
                    <ol class="steps">
                      {#each g.steps as s}<li><strong>{s.title}.</strong> {s.body}</li>{/each}
                    </ol>
                    {#if g.tasks.length}
                      <h4>{tl("Common questions")}</h4>
                      <dl>{#each g.tasks as t}<dt>{t.q}</dt><dd>{t.a}</dd>{/each}</dl>
                    {/if}
                    <div class="acts">
                      {#if canTour(g)}<a class="btn sm" href={tourHref(g)}><Icon name="compass" size={15} /> {tl("Start tour")}</a>{/if}
                      <a class="btn quiet sm" href={g.href}>Open {g.title}</a>
                    </div>
                  </div>
                {/if}
              </article>
            {/each}
          {/each}
        </div>
      </section>

      <section id="concepts" data-section>
        <h2>{tl("How Q-Kuber works")}</h2>
        <p class="sub">{tl("The ideas behind what you see on every page.")}</p>
        <div class="concepts">
          {#each CONCEPTS as c}
            <article id="concept-{c.id}" class="concept">
              <h3>{c.title}</h3>
              <p>{c.body}</p>
              {#if c.points}<ul>{#each c.points as p}<li>{p}</li>{/each}</ul>{/if}
            </article>
          {/each}
        </div>
      </section>

      <section id="faq" data-section>
        <h2>{tl("Common questions")}</h2>
        <div class="faq">
          {#each FAQ as f, i}
            {@const id = `faq-${i}`}
            <article class="acc small" {id} class:open={open.has(id)}>
              <button type="button" class="head" aria-expanded={open.has(id)} aria-controls="{id}-body" onclick={() => setOpen(id, !open.has(id))}>
                <span class="name">{f.q}</span><span class="chev" aria-hidden="true"><Icon name="chevron" size={16} /></span>
              </button>
              {#if open.has(id)}<div class="body" id="{id}-body"><p>{f.a}</p></div>{/if}
            </article>
          {/each}
        </div>
      </section>

      <section id="glossary" data-section>
        <h2>{tl("Glossary")}</h2>
        <input class="gf" type="search" placeholder={tl("Filter terms")} bind:value={glossaryQuery} aria-label={tl("Filter the glossary")} />
        <dl class="gl">
          {#each glossary as g}<dt>{g.term}</dt><dd>{g.def}</dd>{:else}<dd>{tl("No term matches.")}</dd>{/each}
        </dl>
      </section>

      <section id="keys" data-section>
        <h2>{tl("Shortcuts")}</h2>
        <table class="kt"><tbody>{#each SHORTCUTS as s}<tr><th scope="row"><kbd>{s.keys}</kbd></th><td>{s.does}</td></tr>{/each}</tbody></table>
      </section>

      <section id="prefs" data-section>
        <h2>{tl("Appearance, tours and tips")}</h2>
        <p class="sub">{tl("These are saved in this browser only.")}</p>
        <div class="prefs">
          <div class="pref"><span><strong>{tl("Icon themes")}</strong><small>{tl("Choose a consistent icon pack for the whole app.")}</small></span><a class="btn" href="/help/appearance">{tl("Choose theme")}</a></div>
          <div class="pref"><span><strong>{tl("Appearance")}</strong><small>{tl("Night, Day, or Match system, which follows your device and changes with it.")}</small></span><ThemeSelect /></div>
          <label class="pref"><input type="checkbox" checked={guide.tips} onchange={(e) => setTips(e.currentTarget.checked)} />
            <span><strong>{tl("Screen tips")}</strong><small>{tl("A short note appears when you hover over or tab to a control or menu item.")}</small></span></label>
          <label class="pref"><input type="checkbox" checked={guide.auto} onchange={(e) => setAuto(e.currentTarget.checked)} />
            <span><strong>{tl("Start each page's tour on your first visit")}</strong><small>{tl("A tour plays once per page. You can always replay it from the menu's “Tour this page”.")}</small></span></label>
          <div class="pref">
            <span><strong>{tl("Show every tour again")}</strong><small>{tl("Forgets which tours you have completed, so each plays on its next visit.")}</small></span>
            <button type="button" class="btn quiet sm" onclick={() => resetSeen(who)}>{tl("Reset tours")}</button>
          </div>
        </div>
      </section>
    </div>
  </div>
</div>

<style>
  .help { max-width: 1080px; }
  .eyebrow { margin: 0 0 6px; font-size: 11px; letter-spacing: .14em; text-transform: uppercase; color: var(--brass); font-weight: 600; }
  .lede { color: var(--text-2); max-width: 60ch; margin: 10px 0 20px; }
  .search { display: flex; align-items: center; gap: 10px; max-width: 640px; padding: 0 14px; border-radius: var(--r-lg); border: 1px solid var(--line); background: var(--ink-1); color: var(--text-3); }
  .search:focus-within { border-color: var(--brass); box-shadow: 0 0 0 3px var(--brass-wash); }
  .search input { border: 0; background: none; padding: 14px 0; min-height: 0; box-shadow: none; flex: 1; font-size: 15px; }
  .search input:focus { box-shadow: none; }
  .clear { display: grid; place-items: center; width: 28px; height: 28px; border: 0; border-radius: 8px; background: none; color: var(--text-3); cursor: pointer; }
  .clear:hover { background: var(--ink-3); color: var(--text); }

  .results { margin: 22px 0 6px; padding: 14px; border: 1px solid var(--line); border-radius: var(--r-lg); background: var(--ink-1); }
  .results .count { margin: 0 4px 8px; color: var(--text-3); font-size: 13px; }
  .results ul { list-style: none; margin: 0; padding: 0; display: grid; gap: 2px; }
  .results button { display: grid; grid-template-columns: 70px 1fr; gap: 2px 12px; width: 100%; text-align: left; padding: 10px 10px; border: 0; border-radius: var(--r-md); background: none; color: inherit; cursor: pointer; font: inherit; }
  .results button:hover { background: var(--ink-2); }
  .kind { grid-row: span 2; font-size: 10.5px; letter-spacing: .1em; text-transform: uppercase; color: var(--brass); font-weight: 600; padding-top: 3px; }
  .t { font-weight: 600; }
  .s { color: var(--text-3); font-size: 13px; overflow: hidden; display: -webkit-box; -webkit-line-clamp: 2; line-clamp: 2; -webkit-box-orient: vertical; }

  .layout { display: grid; grid-template-columns: 180px 1fr; gap: 40px; margin-top: 34px; align-items: start; }
  .toc { position: sticky; top: 24px; display: grid; gap: 2px; }
  .toc a { padding: 7px 12px; border-radius: var(--r-md); color: var(--text-3); font-size: 13.5px; font-weight: 500; border-left: 2px solid transparent; }
  .toc a:hover { color: var(--text); background: var(--ink-2); }
  .toc a.on { color: var(--text); border-left-color: var(--brass); background: var(--ink-2); }
  section { scroll-margin-top: 24px; }
  .content section + section { margin-top: 56px; }
  .sub { color: var(--text-2); margin: 6px 0 16px; font-size: 14px; }
  .row { display: flex; align-items: baseline; gap: 14px; }
  .grow { flex: 1; }
  .link { background: none; border: 0; padding: 4px 2px; color: var(--text-3); font: 500 13px var(--sans); cursor: pointer; text-decoration: underline; text-underline-offset: 3px; }
  .link:hover { color: var(--text); }

  .progress { height: 6px; border-radius: 3px; background: var(--ink-2); overflow: hidden; margin-bottom: 16px; }
  .progress span { display: block; height: 100%; background: var(--brass); transition: width .3s var(--ease); }
  .check { list-style: none; margin: 0; padding: 0; display: grid; gap: 8px; counter-reset: c; }
  .check li { display: grid; grid-template-columns: 1fr auto; gap: 2px 14px; align-items: center; padding: 12px 14px; border: 1px solid var(--line-soft); border-radius: var(--r-md); background: var(--ink-1); }
  .check li.done { opacity: .6; }
  .check li.done .tx { text-decoration: line-through; }
  .check label { display: flex; align-items: center; gap: 10px; cursor: pointer; font-weight: 600; }
  .check .n { display: inline-grid; place-items: center; width: 22px; height: 22px; border-radius: 50%; background: var(--ink-3); color: var(--brass-2); font-size: 12px; }
  .check p { grid-column: 1; margin: 0 0 0 30px; color: var(--text-3); font-size: 13px; }
  .check a { grid-column: 2; grid-row: 1 / span 2; }

  .grp { margin: 26px 0 8px; font-size: 12px; letter-spacing: .12em; text-transform: uppercase; color: var(--text-3); font-family: var(--sans); font-weight: 600; }
  .acc { border: 1px solid var(--line-soft); border-radius: var(--r-md); background: var(--ink-1); margin-bottom: 8px; }
  .acc.open { border-color: var(--line); }
  .head { display: grid; grid-template-columns: auto auto auto 1fr auto; align-items: center; gap: 4px 10px; width: 100%; padding: 14px 16px; border: 0; background: none; color: inherit; font: inherit; text-align: left; cursor: pointer; }
  .head:hover .name { color: var(--brass-2); }
  .name { font-weight: 600; grid-column: 1; }
  .sum { grid-column: 1 / -2; grid-row: 2; color: var(--text-3); font-size: 13px; }
  .acc.small .head { grid-template-columns: 1fr auto; }
  .chev { grid-column: -2; grid-row: 1 / span 2; justify-self: end; color: var(--text-3); transition: transform .15s var(--ease); }
  .acc.open .chev { transform: rotate(90deg); }
  .pill { font-size: 10.5px; font-weight: 600; padding: 2px 8px; border-radius: 999px; background: var(--ink-3); color: var(--text-3); white-space: nowrap; }
  .pill.ok { background: var(--sage-wash); color: var(--sage); }
  .pill.seen { background: var(--brass-wash); color: var(--brass-2); }
  .body { padding: 0 16px 16px; border-top: 1px solid var(--line-soft); }
  .body h4 { margin: 16px 0 6px; font-size: 12px; letter-spacing: .1em; text-transform: uppercase; color: var(--text-3); font-family: var(--sans); font-weight: 600; }
  .who { margin: 14px 0 0; color: var(--text-2); font-size: 14px; }
  .steps { margin: 0; padding-left: 20px; display: grid; gap: 6px; color: var(--text-2); font-size: 14px; }
  .steps strong { color: var(--text); font-weight: 600; }
  dl { margin: 0; display: grid; gap: 4px 0; }
  dt { font-weight: 600; font-size: 14px; margin-top: 8px; }
  dd { margin: 0; color: var(--text-2); font-size: 14px; }
  .acts { display: flex; gap: 8px; margin-top: 16px; flex-wrap: wrap; }
  .acts .btn { display: inline-flex; align-items: center; gap: 7px; }
  .body p { color: var(--text-2); font-size: 14px; margin: 12px 0 0; }

  .concepts { display: grid; grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); gap: 12px; }
  .concept { padding: 16px; border: 1px solid var(--line-soft); border-radius: var(--r-md); background: var(--ink-1); }
  .concept h3 { margin-bottom: 6px; }
  .concept p { margin: 0; color: var(--text-2); font-size: 14px; }
  .concept ul { margin: 10px 0 0; padding-left: 18px; color: var(--text-2); font-size: 13.5px; display: grid; gap: 4px; }
  .faq { display: grid; }

  .gf { max-width: 320px; margin-bottom: 12px; }
  .gl { grid-template-columns: minmax(120px, 200px) 1fr; gap: 0 20px; }
  .gl dt { padding: 8px 0; border-top: 1px solid var(--line-soft); margin: 0; color: var(--brass-2); }
  .gl dd { padding: 8px 0; border-top: 1px solid var(--line-soft); }
  .kt { border-collapse: collapse; }
  .kt th, .kt td { padding: 8px 18px 8px 0; text-align: left; font-weight: 400; border-top: 1px solid var(--line-soft); font-size: 14px; }
  kbd { font: 600 12px var(--sans); padding: 3px 8px; border-radius: 6px; border: 1px solid var(--line); background: var(--ink-2); color: var(--brass-2); white-space: nowrap; }
  .prefs { display: grid; gap: 8px; }
  .pref { display: flex; align-items: center; gap: 14px; padding: 14px 16px; border: 1px solid var(--line-soft); border-radius: var(--r-md); background: var(--ink-1); cursor: pointer; }
  div.pref { cursor: default; justify-content: space-between; flex-wrap: wrap; }
  .pref span { display: grid; gap: 2px; }
  .pref small { color: var(--text-3); font-size: 13px; }

  @media (max-width: 900px) {
    .layout { grid-template-columns: minmax(0, 1fr); gap: 20px; }
    .toc { position: static; display: flex; flex-wrap: wrap; gap: 6px; }
    .toc a { border: 1px solid var(--line-soft); border-radius: 999px; padding: 5px 12px; }
    .toc a.on { border-color: var(--brass); }
    .head { grid-template-columns: 1fr auto; }
    .pill { display: none; }
    .sum { grid-column: 1; }
    .gl { grid-template-columns: minmax(0, 1fr); }
    .gl dt { border-bottom: 0; padding-bottom: 0; }
    .gl dd { border-top: 0; padding-top: 2px; }
    h1 { font-size: 32px; }
  }
  @media (prefers-reduced-motion: reduce) { .progress span, .chev { transition: none; } }
</style>
