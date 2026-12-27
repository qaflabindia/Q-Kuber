<script lang="ts">
  import { useT } from "$lib/i18n";
  const t = useT();
  import { onMount } from "svelte";
  import { flip } from "svelte/animate";
  import { JOURNAL_COLUMNS, INVOICE_COLUMNS, PUBLICATION_FORMATS, REPORT_NAMES, PAYROLL_FIELDS, type RegisterKind } from "@kuber/contracts/organisation";
  import Icon from "$lib/components/Icon.svelte";
  import { placed, startDrag } from "$lib/sortable";

  let { data } = $props();
  let kind = $state<RegisterKind>("general");
  let title = $state(""), account = $state(""), party = $state("");
  let columns = $state<string[]>([...JOURNAL_COLUMNS]);
  let period = $state("");
  let from = $state(""), to = $state("");
  let format = $state<(typeof PUBLICATION_FORMATS)[number]>("docx");
  $effect(() => { from = data.from; to = data.to; });

  const schedule = $derived(kind === "epfo" || kind === "esi" || kind === "itr" ? PAYROLL_FIELDS[kind] : null);
  const statutory = $derived(!!schedule || ["GSTR-1", "GSTR-3B", "26Q"].includes(kind));
  const invoices = $derived(kind === "sales" || kind === "purchases");
  const available = $derived<readonly string[]>(invoices ? INVOICE_COLUMNS : JOURNAL_COLUMNS);
  const spare = $derived(available.filter((c) => !columns.includes(c)));
  const NUMERIC = new Set(["Debit", "Credit", "Balance", "Taxable", "Tax", "Amount"]);
  // The preview gives words more room than dates and codes, as the document does.
  const tracks = $derived(columns.map((c) => `minmax(0, ${c === "Narration" || c === "Particulars" ? 1.9 : c === "Currency" || c === "Tax" ? 0.8 : 1.15}fr)`).join(" "));

  const GROUPS: { label: string; kinds: RegisterKind[] }[] = [
    { label: "Ledgers", kinds: ["general", "subledger", "party", "cash", "bank"] },
    { label: "Registers", kinds: ["sales", "purchases"] },
    { label: "Statutory", kinds: ["GSTR-1", "GSTR-3B", "26Q", "itr", "epfo", "esi"] },
  ];
  const allowed = (k: RegisterKind) => data.canPrepare || !(k in PAYROLL_FIELDS);

  // ---- the board: cards a person can put in their own order (remembered in this browser)
  const CARDS = ["report", "scope", "columns", "layouts"] as const;
  type Card = (typeof CARDS)[number];
  let board = $state<Card[]>([...CARDS]);
  const shown = $derived(board.filter((c) => c !== "columns" || !!schedule || !statutory));
  const cardTitle = (c: Card) => c === "report" ? "Report" : c === "scope" ? "Period and filters" : c === "columns" ? (schedule ? "Schedule" : "Columns") : "Saved layouts";
  const cardIcon = (c: Card) => c === "report" ? "doc" : c === "scope" ? "list" : c === "columns" ? "panel" : "shield";
  let says = $state("");

  type Preset = { kind: RegisterKind; title: string; account: string; party: string; columns: string[] };
  let presets = $state<Record<string, Preset>>({}), preset = $state(""), savedName = $state(""), notice = $state("");

  onMount(() => {
    period = data.to.slice(0, 7);
    try { presets = JSON.parse(localStorage.getItem(data.storageKey) ?? "{}"); } catch { presets = {}; }
    try {
      const kept = (JSON.parse(localStorage.getItem(data.storageKey + ":board") ?? "[]") as Card[]).filter((c) => CARDS.includes(c));
      board = [...kept, ...CARDS.filter((c) => !kept.includes(c))];
    } catch { /* the default order */ }
  });
  function keepBoard() { try { localStorage.setItem(data.storageKey + ":board", JSON.stringify(board)); } catch { /* not remembered */ } }

  function changeKind(k: RegisterKind) {
    kind = k;
    account = k === "bank" ? "BANK" : k === "cash" ? "CASH" : "";
    party = "";
    columns = k === "sales" || k === "purchases" ? [...INVOICE_COLUMNS] : [...JOURNAL_COLUMNS];
    period = k === "26Q" || k === "itr" ? "" : data.to.slice(0, 7);
  }
  function save() {
    const name = savedName.trim();
    if (!name) return;
    presets = { ...presets, [name]: { kind, title, account, party, columns: [...columns] } };
    try { localStorage.setItem(data.storageKey, JSON.stringify(presets)); preset = name; notice = "Layout saved in this browser."; }
    catch { notice = "Browser storage is unavailable."; }
  }
  function apply(name: string) {
    const p = presets[name];
    if (!p || !allowed(p.kind)) return;
    changeKind(p.kind); title = p.title; account = p.account; party = p.party; columns = [...p.columns]; savedName = name; preset = name; notice = "";
  }
  function forget(name: string) {
    const { [name]: _gone, ...rest } = presets;
    presets = rest;
    if (preset === name) preset = "";
    try { localStorage.setItem(data.storageKey, JSON.stringify(presets)); notice = "Layout removed."; } catch { notice = "Browser storage is unavailable."; }
  }

  // ---- columns: drag between "In the report" and "Available", or use the keys
  function moveColumn(column: string, list: string, index: number) {
    if (list === "spare") { if (columns.includes(column) && columns.length > 1) columns = columns.filter((c) => c !== column); return; }
    columns = placed(columns, column, index);
  }
  function add(column: string) { columns = [...columns, column]; says = `${column} added, position ${columns.length}.`; }
  function remove(column: string) { if (columns.length > 1) { columns = columns.filter((c) => c !== column); says = `${column} removed.`; } }
  function grabColumn(e: PointerEvent, column: string) {
    const before = [...columns];
    startDrag(e, { group: "columns", id: column, move: (list, i) => moveColumn(column, list, i), cancel: () => (columns = before) });
  }
  function grabHeading(e: PointerEvent, column: string) {
    const before = [...columns];
    startDrag(e, { group: "headings", id: column, move: (_, i) => (columns = placed(columns, column, i)), cancel: () => (columns = before) });
  }
  function step(e: KeyboardEvent, column: string) {
    const delta = e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : 0;
    const el = e.currentTarget as HTMLElement;
    if (delta) {
      e.preventDefault();
      const at = columns.indexOf(column) + delta;
      if (at < 0 || at >= columns.length) return;
      columns = placed(columns, column, at);
      says = `${column} moved to position ${at + 1} of ${columns.length}.`;
      requestAnimationFrame(() => el.focus());
    } else if (e.key === "Delete" || e.key === "Backspace") { e.preventDefault(); remove(column); }
  }

  // ---- cards
  function moveCard(card: Card, index: number) {
    // The index is among the cards on screen; a hidden card keeps its place after the one before it.
    const others = shown.filter((c) => c !== card);
    const next = others[index];
    board = placed(board, card, next ? board.filter((c) => c !== card).indexOf(next) : board.length);
  }
  function grabCard(e: PointerEvent, card: Card) {
    const before = [...board];
    startDrag(e, { group: "board", id: card, move: (_, i) => moveCard(card, i), cancel: () => (board = before) });
    addEventListener("pointerup", () => setTimeout(keepBoard), { once: true });
  }
  function stepCard(e: KeyboardEvent, card: Card) {
    const delta = e.key === "ArrowUp" ? -1 : e.key === "ArrowDown" ? 1 : 0;
    if (!delta) return;
    e.preventDefault();
    const at = shown.indexOf(card) + delta;
    if (at < 0 || at >= shown.length) return;
    const el = e.currentTarget as HTMLElement;
    moveCard(card, at); keepBoard();
    says = `${cardTitle(card)} moved to position ${at + 1} of ${shown.length}.`;
    requestAnimationFrame(() => el.focus());
  }
</script>

<svelte:head><title>{t("Report writer · Q-Kuber")}</title></svelte:head>

<header class="top">
  <div class="eyebrow">{t("Reporting")}</div>
  <h1>{t("Report writer")}</h1>
  <p class="muted">{t("Compose a register or statutory report. Drag the cards and columns into the order you want.")}</p>
</header>

<form method="POST" action="/reports/writer/export" enctype="multipart/form-data" class="studio">
  <div class="board" data-drag-list="board" data-drag-group="board">
    {#each shown as card (card)}
      <section class="panel card" data-drag-id={card} animate:flip={{ duration: 220 }} aria-labelledby="h-{card}">
        <div class="card-head">
          <span class="badge" aria-hidden="true"><Icon name={cardIcon(card)} size={17} /></span>
          <h2 id="h-{card}">{cardTitle(card)}</h2>
          <button type="button" class="grip" aria-label="Move the {cardTitle(card)} card. Drag, or use the up and down arrow keys."
            onpointerdown={(e) => grabCard(e, card)} onkeydown={(e) => stepCard(e, card)}><span aria-hidden="true"></span></button>
        </div>

        {#if card === "report"}
          <div class="card-body">
            {#each GROUPS as group}
              {@const kinds = group.kinds.filter(allowed)}
              <div class="kind-group" role="group" aria-label={group.label}>
                <div class="label">{group.label}</div>
                <div class="kinds">
                  {#each kinds as id (id)}
                    <label class="kind" class:on={kind === id}>
                      <input type="radio" name="kind" value={id} checked={kind === id} onchange={() => { changeKind(id); preset = ""; }} />
                      <span>{REPORT_NAMES[id]}</span>
                    </label>
                  {/each}
                </div>
              </div>
            {/each}
          </div>

        {:else if card === "scope"}
          <div class="card-body fields">
            <label class="wide">{t("Document title")}<input name="title" maxlength="100" bind:value={title} placeholder={REPORT_NAMES[kind]} /></label>
            {#if !statutory}
              <label>{t("From")}<input type="date" name="from" bind:value={from} required /></label>
              <label>{t("To")}<input type="date" name="to" bind:value={to} required /></label>
              {#if !invoices}
                <label>{t("Posting account")}<select name="account" bind:value={account} required={kind === "cash" || kind === "bank"}>
                  <option value="">{t("All eligible accounts")}</option>
                  {#each data.accounts.filter((a) => !a.is_group_account && (!(kind === "bank" || kind === "cash") || a.is_cash_like) && (kind !== "subledger" || a.is_control)) as a}
                    <option value={a.account_id}>{a.name} · {a.account_id}</option>
                  {/each}
                </select></label>
              {/if}
              <label>{t("Party ID")}<input name="party" bind:value={party} required={kind === "party"} placeholder={kind === "party" ? "Required" : "All parties"} /></label>
            {:else}
              <input type="hidden" name="from" value={from} /><input type="hidden" name="to" value={to} />
              <label class="wide">{kind === "itr" ? "Tax or assessment year" : kind === "26Q" ? "Financial-year quarter" : "Reporting month"}<input name="period" bind:value={period} required placeholder={kind === "26Q" ? "2026-Q1" : kind === "itr" ? "AY 2026–27" : "YYYY-MM"} /></label>
            {/if}
          </div>

        {:else if card === "columns" && schedule}
          <div class="card-body fields">
            <label class="wide">{kind === "itr" ? "Taxpayer, applicable return form and source" : "Establishment code and payroll source"}<input name="reference" required maxlength="200" /></label>
            <label class="wide">{t("Prepared schedule (CSV, amounts in INR)")}<input type="file" name="upload" accept=".csv,text/csv" required /></label>
            <a class="btn sm download" download={kind + "-template.csv"} href={"data:text/csv;charset=utf-8," + encodeURIComponent(schedule.join(",") + "\n")}>{t("Download CSV headers")}</a>
            <p class="wide muted">{t("Use reviewed amounts for the selected period. The downloaded document is a preparation copy.")}</p>
          </div>

        {:else if card === "columns"}
          <div class="card-body">
            <div class="label">{t("In your report")}</div>
            <div class="chips in-report" data-drag-list="in" data-drag-group="columns">
              {#each columns as column, i (column)}
                <div class="chip" data-drag-id={column} animate:flip={{ duration: 180 }}>
                  <input type="hidden" name="column" value={column} />
                  <button type="button" class="move" aria-label="{column}, column {i + 1} of {columns.length}. Drag, or use the arrow keys; Delete removes it."
                    onpointerdown={(e) => grabColumn(e, column)} onkeydown={(e) => step(e, column)}>
                    <span class="n" aria-hidden="true">{i + 1}</span>{column}
                  </button>
                  <button type="button" class="x" aria-label="Remove {column}" disabled={columns.length === 1} onclick={() => remove(column)}><Icon name="x" size={13} /></button>
                </div>
              {/each}
            </div>
            <div class="label">{t("Available")}</div>
            <div class="chips tray" data-drag-list="spare" data-drag-group="columns">
              {#each spare as column (column)}
                <div class="chip spare" data-drag-id={column} animate:flip={{ duration: 180 }}>
                  <button type="button" class="move" aria-label="Add {column}" onpointerdown={(e) => grabColumn(e, column)} onclick={() => add(column)}>
                    <span class="n" aria-hidden="true">+</span>{column}
                  </button>
                </div>
              {/each}
              {#if !spare.length}<span class="faint hint">{t("Every column is in the report. Drag one here to leave it out.")}</span>{/if}
            </div>
          </div>

        {:else}
          <div class="card-body">
            {#if Object.keys(presets).length}
              <div class="layouts">
                {#each Object.entries(presets) as [name, p] (name)}
                  {#if allowed(p.kind)}
                    <div class="layout" class:on={preset === name}>
                      <button type="button" class="use" aria-pressed={preset === name} onclick={() => apply(name)}><strong>{name}</strong><span>{REPORT_NAMES[p.kind]}</span></button>
                      <button type="button" class="x" aria-label="Delete layout {name}" onclick={() => forget(name)}><Icon name="x" size={13} /></button>
                    </div>
                  {/if}
                {/each}
              </div>
            {:else}
              <p class="faint">{t("Save the report as it stands to use it again. Layouts stay in this browser.")}</p>
            {/if}
            <div class="save">
              <label>{t("Layout name")}<input bind:value={savedName} maxlength="80" onkeydown={(e) => { if (e.key === "Enter") { e.preventDefault(); save(); } }} /></label>
              <button type="button" class="btn" disabled={!savedName.trim()} onclick={save}>{t("Save layout")}</button>
            </div>
            {#if notice}<span role="status" class="muted">{notice}</span>{/if}
          </div>
        {/if}
      </section>
    {/each}
  </div>

  <aside class="panel preview" aria-label={t("Preview")}>
    <div class="preview-head"><span class="eyebrow">{t("Preview")}</span><span class="faint">{t("Layout only. Figures are added when the file is made.")}</span></div>
    <div class="sheet">
      <div class="sheet-rule"></div>
      <div class="sheet-title">{title.trim() || REPORT_NAMES[kind]}</div>
      <div class="sheet-sub">{data.book} · {statutory ? period || "Choose a period" : `${from} – ${to}`}{!statutory && party ? ` · Party ${party}` : ""}</div>

      {#if schedule}
        <ul class="sheet-fields">{#each schedule as field}<li>{field}</li>{/each}</ul>
      {:else if statutory}
        <div class="sheet-note">{t("Prepared from your books for the chosen period, in the statutory layout.")}</div>
      {:else}
        <div class="sheet-grid headings" data-drag-list="headings" data-drag-group="headings" style:grid-template-columns={tracks}>
          {#each columns as column (column)}
            <div class="th" class:num={NUMERIC.has(column)} data-drag-id={column} animate:flip={{ duration: 180 }}>
              <button type="button" aria-label="Column heading {column}. Drag, or use the arrow keys." onpointerdown={(e) => grabHeading(e, column)} onkeydown={(e) => step(e, column)}>{column}</button>
            </div>
          {/each}
        </div>
        {#each [0, 1, 2, 3, 4, 5] as row}
          <div class="sheet-grid row" style:grid-template-columns={tracks} aria-hidden="true">
            {#each columns as column, i (column)}
              <div class="td" class:num={NUMERIC.has(column)}><span style="width:{45 + ((row * 23 + i * 31) % 45)}%"></span></div>
            {/each}
          </div>
        {/each}
      {/if}
    </div>

    <div class="deliver">
      <div class="formats" role="radiogroup" aria-label={t("File format")}>
        {#each PUBLICATION_FORMATS as f}
          <label class:on={format === f}><input type="radio" name="format" value={f} bind:group={format} /><span>{f.toUpperCase()}</span></label>
        {/each}
      </div>
      <button class="btn primary go" type="submit">{t("Download report")}</button>
    </div>
  </aside>
  <span class="sr" role="status" aria-live="polite">{says}</span>
</form>

<style>
  .top p { margin: 8px 0 0; max-width: 70ch; }
  .studio { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1.4fr); gap: var(--gap); align-items: start; margin-top: clamp(16px, 2vw, 26px); }
  .board { display: grid; gap: var(--gap); min-width: 0; }
  .card { margin: 0; min-width: 0; }
  .card-head { display: flex; align-items: center; gap: 12px; padding: 16px var(--card-pad) 0; }
  .card-head h2 { flex: 1; min-width: 0; font-size: 20px; }
  .badge { width: 34px; height: 34px; flex: none; display: grid; place-items: center; border-radius: 11px; color: var(--brass-2);
    background: rgb(var(--brass-rgb) / 0.12); border: 1px solid rgb(var(--brass-rgb) / 0.28); }
  .grip { width: 36px; height: 36px; flex: none; display: grid; place-items: center; border: 0; border-radius: 10px; background: none; cursor: grab; touch-action: none; color: var(--text-3); }
  .grip span { width: 12px; height: 18px; background: radial-gradient(circle, currentColor 1.6px, transparent 2px) 0 0 / 6px 6px; }
  .grip:hover { background: rgb(var(--brass-rgb) / 0.1); color: var(--brass-2); }
  .card-body { padding: 14px var(--card-pad) var(--card-pad); display: grid; gap: 12px; min-width: 0; }
  .label { font-size: 10.5px; letter-spacing: 0.18em; text-transform: uppercase; font-weight: 700; color: var(--text-3); }

  .kind-group { display: grid; gap: 7px; }
  .kinds { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 10.5rem), 1fr)); gap: 8px; }
  .kind { position: relative; display: flex; align-items: center; min-height: 44px; padding: 8px 14px; border-radius: 14px; cursor: pointer;
    border: 1px solid var(--glass-edge); background: var(--glass); font-weight: 500; font-size: 13.5px; line-height: 1.3; color: var(--text-2);
    transition: border-color 0.16s var(--ease), color 0.16s var(--ease), transform 0.16s var(--ease); }
  .kind:hover { color: var(--text); border-color: rgb(var(--brass-rgb) / 0.4); transform: translateY(-1px); }
  .kind.on { color: var(--text); border-color: rgb(var(--brass-rgb) / 0.75); background: linear-gradient(140deg, rgb(var(--brass-rgb) / 0.22), rgb(var(--brass-rgb) / 0.05));
    box-shadow: inset 0 1px 0 var(--glass-shine), 0 12px 26px -18px rgb(var(--brass-rgb) / 0.9); }
  .kind input, .formats input { position: absolute; opacity: 0; width: 1px; height: 1px; }
  .kind:has(input:focus-visible), .formats label:has(input:focus-visible) { outline: 2px solid var(--focus); outline-offset: 2px; }

  .fields { grid-template-columns: repeat(auto-fit, minmax(min(100%, 12rem), 1fr)); align-items: end; }
  .fields label, .save label { display: grid; gap: 6px; font-size: 12px; font-weight: 600; color: var(--text-2); }
  .wide { grid-column: 1 / -1; }
  .download { justify-self: start; }

  .chips { display: flex; flex-wrap: wrap; align-content: flex-start; gap: 8px; min-height: 60px; padding: 10px; border-radius: 16px; border: 1px solid var(--glass-edge); background: var(--field-bg); }
  .tray { border-style: dashed; background: transparent; }
  .hint { align-self: center; font-size: 12.5px; }
  .chip { display: inline-flex; align-items: center; border-radius: 999px; border: 1px solid rgb(var(--brass-rgb) / 0.4); background: linear-gradient(140deg, rgb(var(--brass-rgb) / 0.2), rgb(var(--brass-rgb) / 0.06)); box-shadow: inset 0 1px 0 var(--glass-shine); }
  .chip.spare { border-color: var(--glass-edge); background: var(--glass); }
  .chip .move { display: inline-flex; align-items: center; gap: 8px; min-height: 38px; padding: 0 6px 0 6px; border: 0; background: none; border-radius: 999px; color: var(--text); font: 600 13px var(--sans); cursor: grab; touch-action: none; user-select: none; }
  .chip.spare .move { padding-right: 14px; color: var(--text-2); }
  .chip .n { width: 24px; height: 24px; display: grid; place-items: center; border-radius: 50%; font-size: 11px; background: var(--field-bg); color: var(--brass-2); }
  .x { width: 28px; height: 28px; flex: none; margin-right: 4px; display: grid; place-items: center; border: 0; border-radius: 50%; background: none; color: var(--text-3); cursor: pointer; }
  .x:hover:not(:disabled) { background: var(--clay-wash); color: var(--clay); }
  .x:disabled { opacity: 0.3; cursor: default; }

  .layouts { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 11rem), 1fr)); gap: 8px; }
  .layout { display: flex; align-items: center; border-radius: 14px; border: 1px solid var(--glass-edge); background: var(--glass); min-width: 0; }
  .layout.on { border-color: rgb(var(--brass-rgb) / 0.75); }
  .use { flex: 1; min-width: 0; display: grid; gap: 1px; text-align: left; padding: 10px 6px 10px 14px; border: 0; background: none; color: var(--text); font-family: var(--sans); cursor: pointer; border-radius: 14px; }
  .use strong { font-size: 13.5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .use span { font-size: 12px; color: var(--text-3); }
  .save { display: flex; flex-wrap: wrap; align-items: end; gap: 10px; }
  .save label { flex: 1 1 12rem; }

  .preview { position: sticky; top: 14px; padding: var(--card-pad); display: grid; gap: 14px; min-width: 0; margin: 0; }
  .preview-head { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 4px 12px; font-size: 12px; }
  /* The sheet is paper in both themes: it shows the document, not the app. */
  .sheet { container: sheet / inline-size; min-width: 0; padding: clamp(14px, 3cqi + 4px, 34px); border-radius: 8px; background: linear-gradient(172deg, var(--paper), var(--paper-2)); color: var(--paper-text);
    box-shadow: 0 34px 60px -34px rgb(var(--shadow-rgb) / 0.55), 0 0 0 1px var(--glass-edge); min-height: 22rem; }
  .sheet-rule { width: 56px; height: 4px; border-radius: 2px; margin-bottom: 16px; background: linear-gradient(90deg, var(--paper-gold), var(--paper-gold-deep)); }
  .sheet-title { font-family: var(--serif); font-size: clamp(20px, 3cqi + 12px, 30px); line-height: 1.15; overflow-wrap: anywhere; }
  .sheet-sub { margin: 4px 0 20px; font-size: 12.5px; color: var(--paper-muted); overflow-wrap: anywhere; }
  .sheet-grid { display: grid; gap: 0 3px; }
  .headings { border-top: 2px solid var(--paper-rule); border-bottom: 1px solid var(--paper-line); }
  .th { min-width: 0; }
  .th button { width: 100%; min-height: 34px; padding: 4px 2px; border: 0; border-radius: 5px; background: none; color: var(--paper-head); font: 700 clamp(9px, 1.6cqi, 11.5px) var(--sans);
    text-align: left; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; cursor: grab; touch-action: none; user-select: none; }
  .th button:hover { background: var(--paper-wash); }
  .th.num button, .td.num { text-align: right; justify-content: flex-end; }
  .td { display: flex; min-width: 0; padding: 11px 2px; border-bottom: 1px solid var(--paper-line-soft); }
  .td span { height: 6px; border-radius: 3px; background: var(--paper-bar); }
  .row:nth-of-type(even) .td span { background: var(--paper-bar-2); }
  .sheet-note { border-top: 2px solid var(--paper-rule); padding-top: 14px; font-size: 13.5px; color: var(--paper-note); }
  .sheet-fields { list-style: none; margin: 0; padding: 0; border-top: 2px solid var(--paper-rule); font-size: 13px; }
  .sheet-fields li { padding: 8px 2px; border-bottom: 1px solid var(--paper-line-soft); }

  .deliver { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px; }
  .formats { display: flex; gap: 3px; padding: 4px; border-radius: 999px; border: 1px solid var(--glass-edge); background: var(--field-bg); }
  .formats label { position: relative; min-height: 36px; min-width: 52px; display: grid; place-items: center; padding: 0 10px; border-radius: 999px; font-size: 12px; font-weight: 700; color: var(--text-2); cursor: pointer; }
  .formats label.on { background: rgb(var(--brass-rgb) / 0.2); color: var(--brass-2); }
  .go { min-height: 46px; padding-inline: 28px; font-size: 14px; }

  :global(.drag-source) { opacity: 0.28; }
  :global(.drag-ghost) { opacity: 0.96; box-shadow: 0 30px 60px -20px rgb(var(--shadow-rgb) / 0.55), 0 0 0 1px rgb(var(--brass-rgb) / 0.55) !important; backdrop-filter: var(--blur); }
  :global(.drag-ghost.card) { background: var(--glass-strong); overflow: hidden; max-height: 40vh; }
  :global(body.dragging), :global(body.dragging *) { cursor: grabbing !important; user-select: none; }
  .sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }

  @media (max-width: 1100px) {
    .studio { grid-template-columns: minmax(0, 1fr); }
    .preview { position: static; }
  }
  @media (max-width: 480px) {
    .go { width: 100%; }
    .formats { width: 100%; }
    .formats label { flex: 1; }
  }
</style>
