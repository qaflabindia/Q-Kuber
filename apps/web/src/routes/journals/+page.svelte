<script lang="ts">
  import { forBook, inr } from "$lib/currency.svelte";
  import { useT } from "$lib/i18n";
  const tx = useT();
  import { tick, untrack } from "svelte";
  import { enhance } from "$app/forms";
  import { goto } from "$app/navigation";
  import { page as appPage } from "$app/state";
  import Icon from "$lib/components/Icon.svelte";
  import { date } from "$lib/format";
  import type { DaybookJournal, Journal } from "$lib/server/api";
  import { voucherLabel, VOUCHER_TYPES } from "$lib/voucher";
  import { daybookHref, foreignMajor, PERIOD_LABEL, stepHref, STATUS_LABEL } from "$lib/daybook";
  import { activeFilterCount, daybookWindow, DAYBOOK_STATUSES, rupeesToPaise, type DaybookFilter, type DaybookPeriodKind, type DaybookStatus } from "@kuber/contracts/daybook";

  let { data, form } = $props();

  // ---------------------------------------------------------------- what the URL says (the server's reading of it)
  const w = $derived(data.window);
  const f = $derived(data.filter as DaybookFilter);
  const go = (href: string) => goto(`/journals${href}`, { keepFocus: true, noScroll: true });
  const withFilter = (patch: Partial<DaybookFilter>) => go(daybookHref(w, { ...f, ...patch }));

  // ---------------------------------------------------------------- the period selector
  const KINDS: DaybookPeriodKind[] = ["day", "month", "quarter", "year", "custom", "selected"];
  let jump = $state(""), customFrom = $state(""), customTo = $state("");
  $effect(() => { jump = w.on; customFrom = w.from; customTo = w.to; });
  function pickKind(k: DaybookPeriodKind) {
    if (k === "custom") return go(daybookHref({ kind: "custom", on: w.on, from: w.from, to: w.to }, f));
    if (k === "selected") return go(daybookHref({ kind: "selected", on: w.on, from: w.from, to: w.to }, f));
    // keep the anchor inside the window being looked at, so Month → Quarter stays around the same dates
    const on = data.today >= w.from && data.today <= w.to ? data.today : w.kind === "selected" || w.kind === "custom" ? w.to : w.on;
    go(daybookHref(daybookWindow(k, on, data.spec), f));
  }
  const jumpTo = (on: string) => { if (on) go(daybookHref(daybookWindow(w.kind === "custom" || w.kind === "selected" ? "day" : w.kind, on, data.spec), f)); };
  const applyCustom = () => { if (customFrom && customTo && customFrom <= customTo) go(daybookHref({ kind: "custom", on: customFrom, from: customFrom, to: customTo }, f)); };
  const toToday = () => go(daybookHref(daybookWindow(w.kind === "custom" || w.kind === "selected" ? "day" : w.kind, data.today, data.spec), f));

  // ---------------------------------------------------------------- the search and the filter panel (a draft until applied)
  let q = $state("");
  $effect(() => { q = f.q ?? ""; });
  let panel = $state(false);
  let dVt = $state<string[]>([]), dStatus = $state<DaybookStatus[]>([]), dAcct = $state<string[]>([]), dParty = $state<string[]>([]);
  let dCur = $state<string[]>([]), dMin = $state(""), dMax = $state(""), dCc = $state(""), dPc = $state(""), dBy = $state<"" | "agent" | "human">("");
  let dDims = $state<{ key: string; value: string }[]>([]);
  let acctPick = $state(""), partyPick = $state("");
  const rupees = (p?: string) => (p ? (Number(BigInt(p)) / 100).toString() : "");
  function resetDraft() {
    dVt = [...(f.voucherTypes ?? [])]; dStatus = [...(f.statuses ?? [])]; dAcct = [...(f.accounts ?? [])]; dParty = [...(f.parties ?? [])];
    dCur = [...(f.currencies ?? [])]; dMin = rupees(f.minAmount); dMax = rupees(f.maxAmount); dBy = f.by ?? "";
    const dims = { ...(f.dimensions ?? {}) };
    dCc = dims.costCentre ?? ""; dPc = dims.profitCentre ?? ""; delete dims.costCentre; delete dims.profitCentre;
    dDims = Object.entries(dims).map(([key, value]) => ({ key, value }));
  }
  $effect(() => { void f; resetDraft(); });
  const toggle = <T,>(arr: T[], v: T) => (arr.includes(v) ? arr.filter((x) => x !== v) : [...arr, v]);
  const amountError = $derived((dMin && !rupeesToPaise(dMin)) || (dMax && !rupeesToPaise(dMax)) ? "Type amounts in rupees, e.g. 12,500.50"
    : dMin && dMax && BigInt(rupeesToPaise(dMin)!) > BigInt(rupeesToPaise(dMax)!) ? "The smallest amount is more than the largest" : "");
  function applyPanel(e?: Event) {
    e?.preventDefault();
    if (amountError) return;
    const dimensions: Record<string, string> = {};
    if (dCc.trim()) dimensions.costCentre = dCc.trim();
    if (dPc.trim()) dimensions.profitCentre = dPc.trim();
    for (const d of dDims) if (d.key.trim() && d.value.trim()) dimensions[d.key.trim()] = d.value.trim();
    withFilter({ voucherTypes: dVt, statuses: dStatus, accounts: dAcct, parties: dParty, currencies: dCur,
      minAmount: rupeesToPaise(dMin), maxAmount: rupeesToPaise(dMax), by: dBy || undefined, dimensions, q: q.trim() || undefined });
    panel = false;
  }
  const search = (e: Event) => { e.preventDefault(); withFilter({ q: q.trim() || undefined }); };
  const clearAll = () => go(daybookHref(w, { sort: f.sort }));

  // ---------------------------------------------------------------- active filter chips (each removable)
  type Chip = { key: string; label: string; remove: Partial<DaybookFilter> };
  const without = <T,>(arr: T[] | undefined, v: T) => (arr ?? []).filter((x) => x !== v);
  const chips = $derived.by(() => {
    const c: Chip[] = [];
    if (f.q) c.push({ key: "q", label: `“${f.q}”`, remove: { q: undefined } });
    for (const v of f.voucherTypes ?? []) c.push({ key: `vt-${v}`, label: voucherLabel(v), remove: { voucherTypes: without(f.voucherTypes, v) } });
    for (const v of f.statuses ?? []) c.push({ key: `st-${v}`, label: STATUS_LABEL[v] ?? v, remove: { statuses: without(f.statuses, v) } });
    for (const v of f.accounts ?? []) c.push({ key: `a-${v}`, label: `Account: ${data.names[v] ?? v}`, remove: { accounts: without(f.accounts, v) } });
    for (const v of f.parties ?? []) c.push({ key: `p-${v}`, label: `Party: ${data.partyNames[v] ?? v}`, remove: { parties: without(f.parties, v) } });
    if (f.minAmount || f.maxAmount) c.push({ key: "amt", label: f.minAmount && f.maxAmount ? `${inr(f.minAmount)} – ${inr(f.maxAmount)}` : f.minAmount ? `≥ ${inr(f.minAmount)}` : `≤ ${inr(f.maxAmount!)}`,
      remove: { minAmount: undefined, maxAmount: undefined } });
    for (const v of f.currencies ?? []) c.push({ key: `c-${v}`, label: `Currency: ${v}`, remove: { currencies: without(f.currencies, v) } });
    for (const [k, v] of Object.entries(f.dimensions ?? {})) {
      const rest = { ...(f.dimensions ?? {}) }; delete rest[k];
      c.push({ key: `d-${k}`, label: `${k === "costCentre" ? "Cost centre" : k === "profitCentre" ? "Profit centre" : k}: ${v}`, remove: { dimensions: rest } });
    }
    if (f.by) c.push({ key: "by", label: f.by === "agent" ? "Recorded by Q-Kuber" : "Recorded by people", remove: { by: undefined } });
    return c;
  });
  const nActive = $derived(activeFilterCount(f));

  // ---------------------------------------------------------------- books: the day book, cash book, bank book and the voucher registers
  const isCash = (a: { account_id: string; name: string }) => /cash|petty/i.test(`${a.account_id} ${a.name}`);
  const cashAccounts = $derived(data.accounts.filter((a) => a.is_cash_like && isCash(a)).map((a) => a.account_id));
  const bankAccounts = $derived(data.accounts.filter((a) => a.is_cash_like && !isCash(a)).map((a) => a.account_id));
  const same = (a: string[] | undefined, b: string[]) => (a ?? []).length === b.length && b.every((x) => (a ?? []).includes(x));
  const BOOKS = $derived([
    { id: "all", label: "Day book", accounts: [] as string[], voucherTypes: [] as string[] },
    ...(cashAccounts.length ? [{ id: "cash", label: "Cash book", accounts: cashAccounts, voucherTypes: [] as string[] }] : []),
    ...(bankAccounts.length ? [{ id: "bank", label: "Bank book", accounts: bankAccounts, voucherTypes: [] as string[] }] : []),
    { id: "journal", label: "Journal register", accounts: [], voucherTypes: ["journal"] },
    { id: "sales", label: "Sales register", accounts: [], voucherTypes: ["sales", "sales_return"] },
    { id: "purchase", label: "Purchase register", accounts: [], voucherTypes: ["purchase", "purchase_return"] },
  ]);
  const bookOn = (b: { accounts: string[]; voucherTypes: string[] }) => same(f.accounts, b.accounts) && same(f.voucherTypes, b.voucherTypes);

  // ---------------------------------------------------------------- results (the first page from the server; "Load more" appends)
  const initialPage = untrack(() => data.page);
  let items = $state<DaybookJournal[]>(initialPage?.items ?? []);
  let next = $state<string | null>(initialPage?.next ?? null), scanned = $state(initialPage?.scanned ?? 0);
  let more = $state(false), moreError = $state("");
  $effect(() => { items = data.page?.items ?? []; next = data.page?.next ?? null; scanned = data.page?.scanned ?? 0; moreError = ""; });
  async function loadMore() {
    if (!next) return;
    more = true; moreError = "";
    try {
      const u = new URL(appPage.url); u.searchParams.set("cursor", next);
      const r = await fetch(`/journals/more?${u.searchParams}`);
      if (!r.ok) throw new Error((await r.json().catch(() => null))?.message ?? "The next page could not be loaded.");
      const p = await r.json();
      items = [...items, ...p.items]; next = p.next; scanned += p.scanned;
    } catch (e) { moreError = e instanceof Error ? e.message : "The next page could not be loaded."; }
    finally { more = false; }
  }

  const foreign = $derived(items.some((j) => j.currencies.length));
  const byDay = $derived((f.sort ?? "date") === "date");
  const groups = $derived.by(() => {
    if (!byDay) return [{ day: "", items, sum: items.reduce((a, j) => a + BigInt(j.total), 0n) }];
    const m = new Map<string, { day: string; items: DaybookJournal[]; sum: bigint }>();
    for (const j of items) { let d = m.get(j.txn_date); if (!d) m.set(j.txn_date, (d = { day: j.txn_date, items: [], sum: 0n })); d.items.push(j); d.sum += BigInt(j.total); }
    return [...m.values()];
  });
  const typeOptions = $derived([...new Set([...VOUCHER_TYPES, ...(data.page?.facets.voucherTypes ?? []).map((v) => v.type)])]);
  const typeCount = (t: string) => data.page?.facets.voucherTypes.find((v) => v.type === t)?.count ?? 0;
  const currencyOptions = $derived(["INR", ...(data.page?.facets.currencies ?? []).filter((c) => c !== "INR"), ...(f.currencies ?? []).filter((c) => c !== "INR" && !(data.page?.facets.currencies ?? []).includes(c))]);

  // ---------------------------------------------------------------- a journal's detail
  let open = $state<Set<string>>(new Set());
  let editing = $state<string | null>(null);
  $effect(() => { if (data.focus) { open = new Set([data.focus]); tick().then(() => document.getElementById(`j-${data.focus}`)?.scrollIntoView({ block: "center" })); } });
  function toggleOpen(id: string) { const n = new Set(open); n.has(id) ? n.delete(id) : n.add(id); open = n; }
  const who = (p: string) => (p.startsWith("agent:") ? "Q-Kuber" : p.split(":")[1] ?? p);
  const tone: Record<string, string> = { posted: "sage", provisional: "brass", reversal: "clay", reversed: "clay" };
  const formResult = (action: string, id?: string) => {
    const r = form as { action?: string; id?: string; ok?: boolean; message?: string } | null;
    return r?.action === action && (id === undefined || r.id === id) ? r : null;
  };
  const focusHidden = $derived(!!data.focusedJournal && !items.some((j) => j.journal_id === data.focus));

  // ---------------------------------------------------------------- saved views and sharing
  let viewsOpen = $state(false), saveName = $state(""), saveShared = $state(false), copied = $state(false);
  const currentQuery = $derived(daybookHref(w, f).slice(1));
  async function copyLink() {
    try { await navigator.clipboard.writeText(new URL(`/journals?${currentQuery}`, appPage.url).toString()); copied = true; setTimeout(() => (copied = false), 1800); } catch { copied = false; }
  }
  const viewActive = (query: string) => {
    const a = new URLSearchParams(query), b = new URLSearchParams(currentQuery);
    b.delete("on"); if (b.get("period") !== "custom") { b.delete("df"); b.delete("dt"); }
    a.sort(); b.sort(); return a.toString() === b.toString();
  };
  const openView = (query: string) => {
    const p = new URLSearchParams(query);
    if (p.get("period") && p.get("period") !== "custom" && p.get("period") !== "selected") p.set("on", data.today);
    viewsOpen = false; go(`?${p}`);
  };
</script>

<svelte:head><title>{tx("Day book · Q-Kuber")}</title></svelte:head>

<header class="top">
  <div>
    <div class="eyebrow">{tx("Books")}</div>
    <h1>{tx("Day book")}</h1>
    <p class="muted">{tx("Every transaction in the period, narrowed by any combination of filters. The link always reproduces this view.")}</p>
  </div>
  <a class="btn primary" href="/record"><Icon name="edit" size={15} /> {tx("Record a transaction")}</a>
</header>

<!-- Period: Day / Month / Quarter / Year (fiscal), a custom range, or the app's selected accounting period -->

<section class="period panel" aria-label={tx("Period")}>
  <div class="seg" role="tablist" aria-label={tx("Period kind")}>
    {#each KINDS as k}<button role="tab" aria-selected={w.kind === k} class:on={w.kind === k} onclick={() => pickKind(k)}>{PERIOD_LABEL[k]}</button>{/each}
  </div>
  <div class="nav">
    <a class="step" href="/journals{stepHref(w, -1, f, data.spec)}" aria-label="Previous {PERIOD_LABEL[w.kind].toLowerCase()}" data-sveltekit-noscroll data-sveltekit-keepfocus><span class="back"><Icon name="chevron" size={15} /></span></a>
    <div class="label"><strong>{w.label}</strong>{#if w.kind !== "custom" && w.kind !== "selected" && w.from !== w.to}<span class="muted small">{date(w.from)} – {date(w.to)}</span>{:else if w.kind === "selected"}<span class="muted small">{tx("Selected accounting period")}</span>{/if}</div>
    <a class="step" href="/journals{stepHref(w, 1, f, data.spec)}" aria-label="Next {PERIOD_LABEL[w.kind].toLowerCase()}" data-sveltekit-noscroll data-sveltekit-keepfocus><Icon name="chevron" size={15} /></a>
  </div>
  <div class="jump">
    {#if w.kind === "custom"}
      <label><span>{tx("From")}</span><input type="date" bind:value={customFrom} max={customTo} /></label>
      <label><span>{tx("To")}</span><input type="date" bind:value={customTo} min={customFrom} /></label>
      <button class="btn" onclick={applyCustom} disabled={!customFrom || !customTo || customFrom > customTo}>{tx("Apply")}</button>
    {:else}
      <label><span>{tx("Go to")}</span><input type="date" bind:value={jump} onchange={() => jumpTo(jump)} aria-label={tx("Go to date")} /></label>
      <button class="btn quiet" onclick={toToday}><Icon name="today" size={14} /> {tx("Today")}</button>
    {/if}
  </div>
</section>

<!-- Search, filters, sort, views, export -->
<div class="bar">
  <form class="search" onsubmit={search} role="search">
    <Icon name="search" size={16} />
    <input bind:value={q} placeholder={tx("Search narration, reference, memo, account, party, amount…")} aria-label={tx("Search transactions")} />
    {#if q}<button type="button" class="x" aria-label={tx("Clear search")} onclick={() => { q = ""; withFilter({ q: undefined }); }}><Icon name="x" size={14} /></button>{/if}
    <button class="btn" type="submit">{tx("Search")}</button>
  </form>
  <button class="btn" class:active={panel || nActive > (f.q ? 1 : 0)} aria-expanded={panel} aria-controls="filters" onclick={() => { if (!panel) resetDraft(); panel = !panel; }}>
    <Icon name="list" size={15} /> Filters{nActive ? ` (${nActive})` : ""}
  </button>
  <label class="sort"><span class="sr">{tx("Sort")}</span>
    <select value={f.sort ?? "date"} onchange={(e) => withFilter({ sort: (e.currentTarget as HTMLSelectElement).value as DaybookFilter["sort"] })} aria-label={tx("Sort")}>
      <option value="date">{tx("Newest date first")}</option><option value="posted">{tx("Recently posted first")}</option><option value="amount">{tx("Largest amount first")}</option>
    </select>
  </label>
  <div class="views">
    <button class="btn" aria-expanded={viewsOpen} onclick={() => (viewsOpen = !viewsOpen)}><Icon name="book" size={15} /> Views{data.views.length ? ` (${data.views.length})` : ""}</button>
    {#if viewsOpen}
      <div class="menu panel" role="dialog" aria-label={tx("Saved views")}>
        {#if data.views.length}
          <ul>
            {#each data.views as v (v.viewId)}
              <li class:cur={viewActive(v.query)}>
                <button class="vname" onclick={() => openView(v.query)}>{v.name}{#if v.shared}<span class="tag">{tx("Team")}</span>{/if}</button>
                {#if v.owner === data.me}
                  <form method="POST" action="?/deleteView" use:enhance><input type="hidden" name="viewId" value={v.viewId} /><button class="x" aria-label="Delete {v.name}"><Icon name="x" size={13} /></button></form>
                {/if}
              </li>
            {/each}
          </ul>
        {:else}<p class="muted small">{tx("No saved views yet. Save the current filters to come back to them.")}</p>{/if}
        <form method="POST" action="?/saveView" class="save" use:enhance={() => async ({ update, result }) => { await update({ reset: false }); if (result.type === "success") { saveName = ""; viewsOpen = false; } }}>
          <input type="hidden" name="query" value={currentQuery} />
          <input name="name" bind:value={saveName} placeholder={tx("Name this view, e.g. Cash payments")} maxlength="80" required aria-label={tx("View name")} />
          <label class="chk"><input type="checkbox" name="shared" bind:checked={saveShared} /> {tx("Share with the team")}</label>
          <button class="btn primary" type="submit" disabled={!saveName.trim()}>{tx("Save current view")}</button>
        </form>
        <button class="btn quiet" onclick={copyLink}><Icon name="send" size={14} /> {copied ? "Link copied" : "Copy link to this view"}</button>
      </div>
    {/if}
  </div>
  <a class="btn quiet" href="/journals/export?{currentQuery}" download><Icon name="upload" size={15} /> {tx("Export CSV")}</a>
</div>
<div class="books chips" role="group" aria-label={tx("Book")}>
  {#each BOOKS as b (b.id)}<button class:on={bookOn(b)} aria-pressed={bookOn(b)} onclick={() => withFilter({ accounts: b.accounts, voucherTypes: b.voucherTypes })}>{b.label}</button>{/each}
</div>
{#if formResult("saveView") || formResult("deleteView")}
  {@const r = formResult("saveView") ?? formResult("deleteView")}
  <p class="small" class:error={!r?.ok} role={r?.ok ? "status" : "alert"}>{r?.message}</p>
{/if}

{#if panel}
  <form id="filters" class="filters panel" onsubmit={applyPanel}>
    <fieldset>
      <legend>{tx("Voucher type (book)")}</legend>
      <div class="chips">
        {#each typeOptions as t}<button type="button" class:on={dVt.includes(t)} aria-pressed={dVt.includes(t)} onclick={() => (dVt = toggle(dVt, t))}>{voucherLabel(t)}{#if typeCount(t)}<span class="n">{typeCount(t)}</span>{/if}</button>{/each}
      </div>
    </fieldset>
    <fieldset>
      <legend>{tx("Status")}</legend>
      <div class="chips">{#each DAYBOOK_STATUSES as s}<button type="button" class:on={dStatus.includes(s)} aria-pressed={dStatus.includes(s)} onclick={() => (dStatus = toggle(dStatus, s))}>{STATUS_LABEL[s]}</button>{/each}</div>
      <p class="hint">Drafts not yet posted are in <a href="/review">{tx("Review")}</a>.</p>
    </fieldset>
    <fieldset>
      <legend>{tx("Accounts")}</legend>
      <div class="pick">
        <select bind:value={acctPick} aria-label={tx("Add an account")} onchange={() => { if (acctPick && !dAcct.includes(acctPick)) dAcct = [...dAcct, acctPick]; acctPick = ""; }}>
          <option value="">{tx("Add an account…")}</option>
          {#each data.accounts as a}<option value={a.account_id} disabled={dAcct.includes(a.account_id)}>{a.name} ({a.account_id})</option>{/each}
        </select>
        <div class="picked">{#each dAcct as a}<span class="chip">{data.names[a] ?? a}<button type="button" aria-label="Remove {data.names[a] ?? a}" onclick={() => (dAcct = dAcct.filter((x) => x !== a))}><Icon name="x" size={11} /></button></span>{/each}</div>
      </div>
    </fieldset>
    <fieldset>
      <legend>{tx("Parties")}</legend>
      <div class="pick">
        <select bind:value={partyPick} aria-label={tx("Add a party")} onchange={() => { if (partyPick && !dParty.includes(partyPick)) dParty = [...dParty, partyPick]; partyPick = ""; }}>
          <option value="">{data.parties.length ? "Add a customer or supplier…" : "No parties registered"}</option>
          {#each data.parties as p}<option value={p.partyId} disabled={dParty.includes(p.partyId)}>{p.name}</option>{/each}
        </select>
        <div class="picked">{#each dParty as p}<span class="chip">{data.partyNames[p] ?? p}<button type="button" aria-label="Remove {data.partyNames[p] ?? p}" onclick={() => (dParty = dParty.filter((x) => x !== p))}><Icon name="x" size={11} /></button></span>{/each}</div>
      </div>
    </fieldset>
    <fieldset>
      <legend>{forBook(tx("Amount (₹, journal total)"))}</legend>
      <div class="row2">
        <input inputmode="decimal" bind:value={dMin} placeholder={tx("From")} aria-label={tx("Smallest amount in rupees")} />
        <span class="muted">{tx("to")}</span>
        <input inputmode="decimal" bind:value={dMax} placeholder={tx("To")} aria-label={tx("Largest amount in rupees")} />
      </div>
      {#if amountError}<p class="hint error" role="alert">{amountError}</p>{/if}
    </fieldset>
    <fieldset>
      <legend>{tx("Original currency")}</legend>
      <div class="chips">{#each currencyOptions as c}<button type="button" class:on={dCur.includes(c)} aria-pressed={dCur.includes(c)} onclick={() => (dCur = toggle(dCur, c))}>{c}</button>{/each}</div>
      <p class="hint">{tx("INR selects journals with no foreign-currency line.")}</p>
    </fieldset>
    <fieldset>
      <legend>{tx("Dimensions")}</legend>
      <div class="row2"><input bind:value={dCc} placeholder={tx("Cost centre")} aria-label={tx("Cost centre")} /><input bind:value={dPc} placeholder={tx("Profit centre")} aria-label={tx("Profit centre")} /></div>
      {#each dDims as d, i}
        <div class="row2"><input bind:value={d.key} placeholder={tx("Dimension")} aria-label={tx("Dimension name")} /><input bind:value={d.value} placeholder={tx("Value")} aria-label={tx("Dimension value")} />
          <button type="button" class="x" aria-label={tx("Remove dimension")} onclick={() => (dDims = dDims.filter((_, j) => j !== i))}><Icon name="x" size={12} /></button></div>
      {/each}
      <button type="button" class="btn quiet small" onclick={() => (dDims = [...dDims, { key: "", value: "" }])}>{tx("Add another dimension")}</button>
    </fieldset>
    <fieldset>
      <legend>{tx("Recorded by")}</legend>
      <div class="chips">
        <button type="button" class:on={dBy === ""} onclick={() => (dBy = "")}>{tx("Anyone")}</button>
        <button type="button" class:on={dBy === "human"} onclick={() => (dBy = "human")}>{tx("People")}</button>
        <button type="button" class:on={dBy === "agent"} onclick={() => (dBy = "agent")}>{tx("Q-Kuber")}</button>
      </div>
    </fieldset>
    <div class="actions">
      <button class="btn primary" type="submit" disabled={!!amountError}>{tx("Apply filters")}</button>
      <button class="btn quiet" type="button" onclick={resetDraft}>{tx("Reset")}</button>
      <button class="btn quiet" type="button" onclick={() => { panel = false; clearAll(); }}>{tx("Clear all")}</button>
    </div>
  </form>
{/if}

{#if chips.length}
  <div class="active" aria-label={tx("Active filters")}>
    {#each chips as c (c.key)}<span class="chip">{c.label}<button aria-label="Remove {c.label}" onclick={() => withFilter(c.remove)}><Icon name="x" size={11} /></button></span>{/each}
    <button class="btn quiet small" onclick={clearAll}>{tx("Clear all")}</button>
  </div>
{/if}

{#if data.loadError}
  <div class="panel empty" role="alert"><Icon name="alert" size={18} /> The day book could not be loaded: {data.loadError} This is not an empty ledger: reload, or check that the core is running.</div>
{:else if data.page}
  <div class="summary muted small" role="status">
    {#if data.page.summary}
      {data.page.summary.count} {data.page.summary.count === 1 ? "transaction" : "transactions"} · {inr(data.page.summary.total)} total debits{#if items.length < data.page.summary.count} · showing {items.length}{/if}
    {:else}
      {items.length} {items.length === 1 ? "match" : "matches"} in {scanned} transactions searched{#if next} {tx("· more may match further back")}{/if}
    {/if}
  </div>

  {#if focusHidden && data.focusedJournal}
    {@const fj = data.focusedJournal as Journal}
    <div class="panel notice small">The linked entry “{fj.narration}” ({date(fj.txn_date)}) is outside this view. <a href="/journals?period=day&on={fj.txn_date}&focus={fj.journal_id}">{tx("Show its day")}</a></div>
  {/if}

  {#if !items.length}
    <div class="panel empty">
      {#if nActive}No transaction in {w.label} matches these filters. <button class="btn quiet" onclick={clearAll}>{tx("Clear all filters")}</button>
      {:else}<p>No transactions in {w.label}.</p><a class="btn primary" href="/record">{tx("Record a transaction")}</a>{/if}
    </div>
  {:else}
    <div class="panel book" class:fx={foreign}>
      <div class="head" aria-hidden="true">
        <span></span><span>{tx("Type")}</span><span>{tx("Narration")}</span><span>{tx("By")}</span><span>{tx("Status")}</span>{#if foreign}<span>{tx("Currency")}</span>{/if}<span class="r">{tx("Amount")}</span>
      </div>
      {#each groups as g (g.day || "all")}
        {#if g.day}<div class="day"><span>{date(g.day)}</span><span class="num muted">{g.items.length} {g.items.length === 1 ? "entry" : "entries"} · {inr(g.sum)}</span></div>{/if}
        {#each g.items as j (j.journal_id)}
          {@const isOpen = open.has(j.journal_id)}
          {@const lineFx = j.lines.some((l) => l.fx)}
          {@const lineRep = j.lines.some((l) => l.reporting)}
          <div class="j" id="j-{j.journal_id}" class:open={isOpen} class:focus={data.focus === j.journal_id}>
            <button class="jrow" aria-expanded={isOpen} aria-controls="jl-{j.journal_id}" onclick={() => toggleOpen(j.journal_id)}>
              <span class="chev" aria-hidden="true"><Icon name="chevron" size={14} /></span>
              <span class="vt">{voucherLabel(j.voucher_type)}</span>
              <span class="nar">{#if !byDay}<span class="muted dt">{date(j.txn_date)}</span>{/if}{j.narration}</span>
              <span class="by muted">{who(j.principal)}</span>
              <span class="pill {tone[j.status]}">{STATUS_LABEL[j.status]}</span>
              {#if foreign}<span class="cur muted">{j.currencies.join(", ") || "INR"}</span>{/if}
              <span class="num amt">{inr(j.total)}</span>
            </button>
            {#if isOpen}
              <div class="lines" id="jl-{j.journal_id}">
                <table class="table mini">
                  <thead><tr><th>{tx("Account")}</th><th>{tx("Party")}</th><th>{tx("Memo")}</th><th>{tx("Dimensions")}</th>
                    {#if lineFx}<th class="r">{tx("Original amount")}</th><th class="r">{tx("Rate")}</th>{/if}
                    {#if lineRep}<th class="r">{tx("Reporting amount")}</th>{/if}
                    <th class="r">{tx("Debit")}</th><th class="r">{tx("Credit")}</th></tr></thead>
                  <tbody>
                    {#each j.lines as l}
                      {@const dims = Object.entries(l.dimensions ?? {}).filter(([k]) => k !== "memo" && !k.startsWith("_"))}
                      <tr>
                        <td><a href="/ledger/{encodeURIComponent(l.accountId)}">{data.names[l.accountId] ?? l.accountId}</a></td>
                        <td class="muted">{l.partyId ? data.partyNames[l.partyId] ?? l.partyId : ""}</td>
                        <td class="muted">{l.memo ?? ""}</td>
                        <td class="muted small">{dims.map(([k, v]) => `${k === "costCentre" ? "Cost centre" : k === "profitCentre" ? "Profit centre" : k}: ${v}`).join(" · ")}</td>
                        {#if lineFx}
                          <td class="r num">{l.fx ? `${l.fx.currency} ${foreignMajor(l.fx.amount, l.fx.currency)}` : ""}</td>
                          <td class="r num muted" title={l.fx?.rateDate ? `${l.fx.rateType ?? "rate"} of ${l.fx.rateDate}${l.fx.rateSource ? ` · ${l.fx.rateSource}` : ""}` : ""}>{l.fx ? l.fx.rate ?? "carrying value" : ""}</td>
                        {/if}
                        {#if lineRep}<td class="r num" title={l.reporting?.rateDate ? `${l.reporting.rateType ?? "rate"} of ${l.reporting.rateDate}${l.reporting.rateSource ? ` · ${l.reporting.rateSource}` : ""}` : ""}>{l.reporting ? `${l.reporting.currency} ${foreignMajor(l.reporting.amount, l.reporting.currency)}${l.reporting.rate ? ` @ ${l.reporting.rate}` : ""}` : ""}</td>{/if}
                        <td class="r num">{BigInt(l.amount) > 0n ? inr(l.amount) : ""}</td>
                        <td class="r num">{BigInt(l.amount) < 0n ? inr((-BigInt(l.amount)).toString()) : ""}</td>
                      </tr>
                    {/each}
                  </tbody>
                </table>
                <div class="meta muted">Dated {date(j.txn_date)} · ledger position {j.seq} · recorded by {j.principal}{j.reverses ? ` · reverses ${j.reverses}` : ""}{j.reversed_by ? ` · reversed by ${j.reversed_by}` : ""}</div>
                {#if data.canEditPosted && j.status === "posted"}
                  {#if editing === j.journal_id}
                    <form method="POST" action="?/edit" class="edit-form" use:enhance={() => async ({ update }) => { await update({ reset: false }); editing = null; }}>
                      <input type="hidden" name="journalId" value={j.journal_id} />
                      <label>{tx("Narration")} <input name="narration" value={j.narration} required /></label>
                      <label>{tx("Transaction date")} <input name="txnDate" type="date" value={j.txn_date} required /></label>
                      <label>{tx("Reason")} <input name="reason" minlength="3" placeholder={tx("Why is this posted entry being changed?")} required /></label>
                      <div class="edit-actions"><button class="btn primary" type="submit">{tx("Submit edit")}</button><button class="btn quiet" type="button" onclick={() => (editing = null)}>{tx("Cancel")}</button></div>
                    </form>
                  {:else}
                    <button class="btn quiet edit-button" type="button" onclick={() => (editing = j.journal_id)}>{tx("Edit posted transaction")}</button>
                  {/if}
                {/if}
                {#if formResult("edit", j.journal_id)}{@const r = formResult("edit", j.journal_id)}<p class="small" class:error={!r?.ok} role={r?.ok ? "status" : "alert"}>{r?.message}</p>{/if}
              </div>
            {/if}
          </div>
        {/each}
      {/each}
    </div>
    <div class="pager">
      {#if next}<button class="btn" onclick={loadMore} disabled={more}>{more ? "Loading…" : data.page.summary ? "Load more" : "Search further back"} <Icon name="arrowRight" size={14} /></button>{/if}
      {#if moreError}<p class="small error" role="alert">{moreError}</p>{/if}
    </div>
  {/if}
{/if}

<style>

  .top { display: flex; justify-content: space-between; align-items: flex-end; gap: 16px; flex-wrap: wrap; margin-bottom: 18px; }
  .top > div { flex: 1 1 24rem; }
  .top h1 { margin: 4px 0 6px; } .top p { margin: 0; }
  .period { display: flex; gap: 14px; align-items: center; flex-wrap: wrap; padding: 10px 14px; margin-bottom: 12px; }
  .seg { display: inline-flex; border: 1px solid var(--line); border-radius: 999px; padding: 2px; background: var(--ink-0); flex-wrap: wrap; }
  .seg button { border: 0; background: none; color: var(--text-2); font: 600 12.5px var(--sans); padding: 6px 12px; border-radius: 999px; cursor: pointer; }
  .seg button.on { background: var(--brass-wash); color: var(--brass-2); }
  .nav { display: flex; align-items: center; gap: 6px; flex: 1 1 16rem; min-width: min(100%, 220px); justify-content: center; }
  .nav .label { display: grid; text-align: center; min-width: 150px; }
  .step { display: inline-flex; padding: 7px; border-radius: 8px; border: 1px solid var(--line-soft); color: var(--text-2); }
  .step:hover { background: var(--ink-2); }
  .back { display: inline-flex; transform: rotate(180deg); }
  .jump { margin-left: auto; display: flex; gap: 8px; align-items: end; flex-wrap: wrap; }
  .jump label { display: grid; gap: 3px; font-size: 11px; color: var(--text-3); font-weight: 700; text-transform: uppercase; letter-spacing: .04em; }
  .jump input { min-height: 34px; }
  .bar { display: flex; gap: 10px; align-items: center; flex-wrap: wrap; margin-bottom: 10px; }
  .search { flex: 1 1 24rem; min-width: min(100%, 260px); display: flex; align-items: center; gap: 8px; padding: 0 4px 0 12px; border: 1px solid var(--line); border-radius: var(--r-md); background: var(--ink-0); color: var(--text-3); }
  .search input, .search input:focus { flex: 1; border: 0; box-shadow: none; background: none; padding: 10px 0; min-width: 0; }
  .search input::placeholder { text-overflow: ellipsis; }
  .search .btn { padding: 6px 12px; }
  .x { border: 0; background: none; color: var(--text-3); cursor: pointer; display: inline-flex; padding: 4px; border-radius: 6px; }
  .x:hover { background: var(--ink-3); color: var(--text); }
  .btn.active { border-color: rgb(var(--brass-rgb) / .45); color: var(--brass-2); }
  .sort select { min-height: 38px; }
  .sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); }
  .views { position: relative; }
  .menu { position: absolute; right: 0; top: calc(100% + 6px); z-index: 20; width: min(340px, 90vw); padding: 12px; display: grid; gap: 10px; box-shadow: var(--shadow-2, 0 8px 30px rgb(0 0 0 / .18)); }
  .menu ul { list-style: none; margin: 0; padding: 0; display: grid; gap: 2px; max-height: 240px; overflow: auto; }
  .menu li { display: flex; align-items: center; gap: 6px; border-radius: 8px; }
  .menu li.cur { background: var(--brass-wash); }
  .menu li form { margin: 0; }
  .vname { flex: 1; text-align: left; border: 0; background: none; color: var(--text); font: 500 13.5px var(--sans); padding: 7px 8px; cursor: pointer; display: flex; gap: 8px; align-items: center; }
  .tag { font-size: 10.5px; font-weight: 700; color: var(--sage); background: var(--sage-wash); border-radius: 999px; padding: 1px 7px; }
  .save { display: grid; gap: 8px; border-top: 1px solid var(--line-soft); padding-top: 10px; }
  .chk { display: flex; gap: 6px; align-items: center; font-size: 12.5px; color: var(--text-2); }
  .filters { display: grid; grid-template-columns: repeat(auto-fill, minmax(260px, 1fr)); gap: 14px 20px; padding: 16px; margin-bottom: 12px; }
  fieldset { border: 0; margin: 0; padding: 0; display: grid; gap: 8px; align-content: start; min-width: 0; }
  legend { font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: .05em; color: var(--text-3); margin-bottom: 6px; }
  .hint { font-size: 11.5px; color: var(--text-3); margin: 0; }
  .chips { display: flex; gap: 4px; flex-wrap: wrap; }
  .chips button { border: 1px solid var(--line-soft); background: none; color: var(--text-2); font: 600 12.5px var(--sans); padding: 5px 10px; border-radius: 999px; cursor: pointer; display: inline-flex; gap: 6px; align-items: center; }
  .chips button.on { background: var(--brass-wash); border-color: rgb(var(--brass-rgb) / .45); color: var(--brass-2); }
  .chips .n { font-size: 10.5px; color: var(--text-3); }
  .pick { display: grid; gap: 6px; } .pick select { min-height: 36px; width: 100%; }
  .picked { display: flex; gap: 4px; flex-wrap: wrap; }
  .chip { display: inline-flex; align-items: center; gap: 4px; font-size: 12.5px; font-weight: 600; color: var(--brass-2); background: var(--brass-wash); border: 1px solid rgb(var(--brass-rgb) / .35); border-radius: 999px; padding: 3px 4px 3px 10px; }
  .chip button { border: 0; background: none; color: inherit; display: inline-flex; padding: 3px; border-radius: 999px; cursor: pointer; }
  .chip button:hover { background: rgb(var(--brass-rgb) / .2); }
  .row2 { display: flex; gap: 8px; align-items: center; } .row2 input { flex: 1; min-width: 0; }
  .actions { grid-column: 1 / -1; display: flex; gap: 8px; flex-wrap: wrap; border-top: 1px solid var(--line-soft); padding-top: 12px; }
  .books { margin-bottom: 10px; }
  .active { display: flex; gap: 6px; flex-wrap: wrap; align-items: center; margin-bottom: 10px; }
  .small { font-size: 12px; }
  .summary { margin: 4px 2px 10px; }
  .notice { padding: 10px 14px; margin-bottom: 10px; color: var(--brass-2); }
  .empty { padding: 28px; display: flex; gap: 12px; align-items: center; justify-content: center; flex-wrap: wrap; color: var(--text-2); }
  .book { padding: 6px 0; overflow: hidden; }
  .head, .jrow { display: grid; grid-template-columns: 20px 118px minmax(0, 1fr) 90px 96px 130px; gap: 12px; align-items: center; padding: 11px 18px; }
  .book.fx .head, .book.fx .jrow { grid-template-columns: 20px 118px minmax(0, 1fr) 90px 96px 72px 130px; }
  .head { padding-top: 8px; padding-bottom: 4px; font-size: 10.5px; font-weight: 700; letter-spacing: .06em; text-transform: uppercase; color: var(--text-3); }
  .day { display: flex; justify-content: space-between; padding: 14px 18px 6px; font-size: 12px; font-weight: 700; letter-spacing: .06em; text-transform: uppercase; color: var(--text-3); }
  .j { border-top: 1px solid var(--line-soft); }
  .j.focus { box-shadow: inset 3px 0 0 var(--brass); }
  .jrow { width: 100%; border: 0; background: none; color: var(--text); font: 500 13.5px var(--sans); text-align: left; cursor: pointer; }
  .jrow:hover { background: var(--ink-2); }
  .chev { color: var(--text-3); display: inline-flex; transition: transform .15s var(--ease); }
  .j.open .chev { transform: rotate(90deg); }
  .vt { font-size: 11px; font-weight: 700; text-transform: capitalize; color: var(--text-2); background: var(--ink-3); border-radius: 6px; padding: 2px 8px; width: fit-content; }
  .nar { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .nar .dt { margin-right: 8px; font-size: 12px; }
  .by, .cur { font-size: 12.5px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .pill { font-size: 11px; font-weight: 700; padding: 2px 8px; border-radius: 999px; width: fit-content; }
  .pill.sage { background: var(--sage-wash); color: var(--sage); } .pill.brass { background: var(--brass-wash); color: var(--brass-2); } .pill.clay { background: var(--clay-wash); color: var(--clay); }
  .amt { text-align: right; font-weight: 700; }
  .r { text-align: right; }
  .lines { padding: 4px 18px 16px 50px; animation: drop .15s var(--ease); overflow-x: auto; }
  .meta { font-size: 11.5px; margin-top: 8px; }
  .edit-button { margin-top: 12px; }
  .edit-form { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px; margin-top: 14px; padding-top: 12px; border-top: 1px solid var(--line-soft); }
  .edit-form label { display: grid; gap: 5px; font-size: 11px; color: var(--text-3); font-weight: 700; text-transform: uppercase; letter-spacing: .04em; }
  .edit-form input { min-width: 0; text-transform: none; letter-spacing: normal; font-weight: 500; }
  .edit-actions { display: flex; gap: 8px; align-items: end; }
  .error { color: var(--clay); }
  .pager { display: flex; gap: 8px; justify-content: center; align-items: center; flex-wrap: wrap; margin-top: 16px; }
  @keyframes drop { from { opacity: 0; transform: translateY(-4px); } }
  @media (max-width: 760px) {
    .head { display: none; }
    .jrow, .book.fx .jrow { grid-template-columns: 16px minmax(0, 1fr) auto; }
    .vt, .by, .pill, .cur { display: none; }
    .lines { padding-left: 18px; }
    .edit-form { grid-template-columns: minmax(0, 1fr); }
    .nav { order: -1; flex-basis: 100%; }
    .menu { right: auto; left: 0; }
    /* The period switch fills the width in equal parts, so every choice shows. */
    .seg { display: grid; grid-template-columns: repeat(auto-fit, minmax(5.5rem, 1fr)); width: 100%; border-radius: 16px; }
    .seg button { white-space: nowrap; padding: 7px 6px; }
  }
</style>
