<script lang="ts">
  import { bookSymbol, inr } from "$lib/currency.svelte";
  import { useT } from "$lib/i18n";
  const tx = useT();
  import { enhance } from "$app/forms";
  import { tick, untrack } from "svelte";
  import { page } from "$app/state";
  import Icon from "$lib/components/Icon.svelte";
  import PlanCard from "$lib/components/PlanCard.svelte";
  import { date as fmtDate, NATURE_LABEL } from "$lib/format";
  import type { Plan } from "$lib/server/api";
  import { FX_CURRENCIES, RETURN_OF, VOUCHER_INFO, VOUCHER_TYPES, balanceOn, blankLine, defaultSide, evaluate, fxPaise, mirrorOf, template, toInput, voucherLabel, type DraftFx, type DraftLine, type VoucherType } from "$lib/voucher";

  let { data } = $props();

  // Flow: 1 Enter the voucher → 2 Check (the core simulates it: checks, journal, balances before and after)
  // → 3 Post (or send for approval). Nothing is written before step 3; the core re-checks at commit.
  type Step = "enter" | "check" | "done";
  let step = $state<Step>("enter");
  const initial = (page.url.searchParams.get("type") ?? "payment") as VoucherType;
  let type = $state<VoucherType>(VOUCHER_TYPES.includes(initial) ? initial : "payment");
  // Initial values only: the form owns them afterwards.
  let txnDate = $state(untrack(() => data.today));
  let lastDefault = untrack(()=>data.today);
  $effect(()=>{if(data.today!==lastDefault){txnDate=data.today;lastDefault=data.today;}});
  let narration = $state("");
  let reference = $state("");
  let lines = $state<DraftLine[]>(untrack(() => template(type, data.accounts)));
  let touched = $state(false);
  let adjust = $state(false), adjustReason = $state("");
  // Returns: the original sale or purchase they reverse (its lines are mirrored; amounts can be reduced for a partial return).
  let against = $state("");
  let origQuery = $state("");
  let plan = $state<Plan | null>(null);
  let outcome = $state<{ status: Plan["status"]; message: string | null } | null>(null);
  let busy = $state(false), error = $state<string | null>(null);
  let form: HTMLFormElement | undefined = $state();

  const parties = $derived(data.parties ?? []);
  const byId = $derived(new Map(data.accounts.map((a) => [a.account_id, a])));
  const v = $derived(evaluate(lines, data.accounts, parties, adjust));
  const needsParty = $derived(lines.some((l) => byId.get(l.account)?.is_control));
  const amountFields = ["debit", "credit"] as const;
  const centreKinds = $derived((["cost", "profit"] as const).filter((kind) => data.centres?.installed[kind + "-centres"]));
  const ready = $derived(v.problems.length === 0 && narration.trim().length >= 2 && !!txnDate && (!adjust || adjustReason.trim().length >= 3));
  const payload = $derived(JSON.stringify(toInput({ type, date: txnDate, narration, reference, lines, adjustmentReason: adjust ? adjustReason : undefined, against })));
  const returnOf = $derived(RETURN_OF[type]);
  const originals = $derived((data.originals ?? []).filter((o) => o.type === returnOf
    && (!origQuery.trim() || o.narration.toLowerCase().includes(origQuery.trim().toLowerCase()) || o.lines.some((l) => l.partyId && (partyName(l.partyId)).toLowerCase().includes(origQuery.trim().toLowerCase())))));
  const chosen = $derived((data.originals ?? []).find((o) => o.journalId === against) ?? null);
  const partyName = (id: string) => (data.parties ?? []).find((p) => p.partyId === id)?.name ?? id;
  function chooseOriginal(id: string) {
    against = id;
    const o = (data.originals ?? []).find((x) => x.journalId === id);
    if (!o) return;
    lines = mirrorOf(o); touched = true;
    if (!narration.trim()) narration = `${type === "sales_return" ? "Credit note" : "Debit note"} against ${o.narration}`.slice(0, 200);
  }

  // Account groups: money accounts first for payments, receipts and contras; then by nature.
  const ORDER = ["asset", "liability", "equity", "income", "expense"];
  const groups = $derived.by(() => {
    const cash = data.accounts.filter((a) => a.is_cash_like);
    const rest = ORDER.map((n) => ({ label: NATURE_LABEL[n] ?? n, items: data.accounts.filter((a) => a.nature === n && !a.is_cash_like && a.account_id !== "OPENING") }));
    return [{ label: "Bank, cash and card", items: cash }, ...rest].filter((g) => g.items.length);
  });
  const partiesFor = (accountId: string) => {
    const nature = byId.get(accountId)?.nature;
    const kind = nature === "asset" ? "customer" : nature === "liability" ? "vendor" : null;
    return parties.filter((p) => !kind || p.kind === kind || p.kind === "both");
  };

  function setType(t: VoucherType) {
    if (t === type) return;
    type = t;
    if (!RETURN_OF[t]) against = "";
    // Keep what the person typed; start from the type's usual accounts only on an untouched voucher.
    if (!touched) lines = template(t, data.accounts);
  }
  function edit(id: number, field: keyof DraftLine, value: string) {
    touched = true;
    lines = lines.map((l) => {
      if (l.id !== id) return l;
      const next = { ...l, [field]: value };
      // Typing on one side clears the other: a line is a debit or a credit.
      if (field === "debit" && value.trim()) next.credit = "";
      if (field === "credit" && value.trim()) next.debit = "";
      if (field === "account" && !byId.get(value)?.is_control) next.party = "";
      return next;
    });
  }
  /** FIN-GL-04: a customer, supplier or bank line in a foreign currency (on), or back in rupees (off). */
  function toggleFx(id: number, index: number) {
    touched = true;
    lines = lines.map((l) => l.id !== id ? l : l.fx ? { ...l, fx: undefined } : { ...l, debit: "", credit: "", fx: { currency: "USD", amount: "", rate: "", side: l.credit.trim() ? "credit" : l.debit.trim() ? "debit" : defaultSide(type, index, lines.length) } });
  }
  function editFx(id: number, field: keyof DraftFx, value: string) {
    touched = true;
    lines = lines.map((l) => (l.id === id && l.fx ? { ...l, fx: { ...l.fx, [field]: value } as DraftFx } : l));
  }
  const monetary = (id: string) => !!(byId.get(id)?.is_control || byId.get(id)?.is_cash_like);
  async function addLine(focus = true) {
    touched = true;
    const side = defaultSide(type, lines.length, lines.length + 1);
    const l = blankLine();
    lines = [...lines, l];
    // Offer the remaining difference on the new line's natural side.
    if (v.difference !== 0n) lines = balanceOn(lines, l.id);
    else void side;
    if (focus) { await tick(); document.getElementById(`acc-${l.id}`)?.focus(); }
  }
  function removeLine(id: number) { touched = true; lines = lines.length > 2 ? lines.filter((l) => l.id !== id) : lines.map((l) => (l.id === id ? blankLine({ id }) : l)); }
  function balance(id: number) { touched = true; lines = balanceOn(lines, id); }
  function amountKey(e: KeyboardEvent, index: number) {
    if (e.key === "Enter" && !e.ctrlKey && !e.metaKey && index === lines.length - 1) { e.preventDefault(); void addLine(); }
  }
  function onKey(e: KeyboardEvent) {
    if (step !== "enter") return;
    if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && ready) { e.preventDefault(); form?.requestSubmit(); }
    if (e.altKey && e.key.toLowerCase() === "n") { e.preventDefault(); void addLine(); }
  }
  function again(keepType = true) {
    step = "enter"; plan = null; outcome = null; error = null; touched = false; adjust = false; adjustReason = ""; against = "";
    narration = ""; reference = "";
    lines = template(keepType ? type : "payment", data.accounts);
    tick().then(() => document.getElementById("narration")?.focus());
  }
  const onsettled = (status: Plan["status"], message: string | null) => {
    if (status === "committed" || status === "proposed") { outcome = { status, message }; step = "done"; }
    else if (status === "discarded") { step = "enter"; plan = null; }
  };
  const lineTotal = (j: { lines: { amount: string }[] }) => j.lines.reduce((a, l) => (BigInt(l.amount) > 0n ? a + BigInt(l.amount) : a), 0n);
  const name = (id: string) => byId.get(id)?.name ?? id;
</script>

<svelte:window onkeydown={onKey} />
<svelte:head><title>{tx("Record · Q-Kuber")}</title></svelte:head>

<header class="top">
  <div>
    <div class="eyebrow">{tx("Books")}</div>
    <h1>{tx("Record a transaction")}</h1>
  </div>
  <ol class="steps" aria-label={tx("Progress")}>
    {#each [["enter", "Enter"], ["check", "Check"], ["done", "Post"]] as [k, label], i}
      <li class:on={step === k} class:past={(step === "check" && i === 0) || (step === "done" && i < 2)} aria-current={step === k ? "step" : undefined}>
        <span class="n">{(step === "check" && i === 0) || (step === "done" && i < 2) ? "✓" : i + 1}</span>{label}
      </li>
    {/each}
  </ol>
</header>

{#if !data.canPrepare}
  <div class="notice" role="status"><Icon name="alert" size={16} /> {tx("Your role can read the books but not record transactions. Ask a superuser for the Staff role.")}</div>
{/if}

<div class="layout">
  <section class="main-col">
    {#if step === "enter"}
      <div class="types" role="tablist" aria-label={tx("Voucher type")}>
        {#each VOUCHER_TYPES as t}
          <button role="tab" type="button" aria-selected={type === t} class:on={type === t} onclick={() => setType(t)}>{VOUCHER_INFO[t].label}</button>
        {/each}
      </div>
      <p class="hint">{VOUCHER_INFO[type].hint}</p>

      <form bind:this={form} method="POST" action="?/preview" class="panel voucher" use:enhance={() => {
        busy = true; error = null;
        return async ({ result }) => {
          busy = false;
          if (result.type === "success" && result.data?.plan) { plan = result.data.plan as Plan; step = "check"; window.scrollTo({ top: 0, behavior: "smooth" }); }
          else if (result.type === "failure") error = (result.data?.message as string) ?? "Q-Kuber could not check this voucher.";
          else error = "Q-Kuber could not check this voucher.";
        };
      }}>
        <input type="hidden" name="voucher" value={payload} />
        {#if returnOf}
          <div class="against">
            <div class="al">Against {returnOf === "sales" ? "invoice" : "bill"}</div>
            {#if chosen}
              <div class="chosen">
                <span class="cn">{chosen.narration}</span>
                <span class="muted small">{fmtDate(chosen.date)} · {inr(chosen.total)}{chosen.lines.find((l) => l.partyId) ? ` · ${partyName(chosen.lines.find((l) => l.partyId)!.partyId!)}` : ""}</span>
                <button type="button" class="btn quiet sm" onclick={() => { against = ""; lines = template(type, data.accounts); touched = false; }}>{tx("Change")}</button>
              </div>
              <p class="muted small">{tx("Lines below reverse the original in full. Reduce the amounts for a partial return; Q-Kuber checks what is left to return.")}</p>
            {:else}
              <input class="osearch" bind:value={origQuery} placeholder="Search {returnOf === "sales" ? "invoices" : "bills"} by narration or party" aria-label={tx("Search originals")} />
              {#if originals.length}
                <ul class="olist">
                  {#each originals.slice(0, 8) as o (o.journalId)}
                    <li><button type="button" onclick={() => chooseOriginal(o.journalId)}>
                      <span class="cn">{o.narration}</span>
                      <span class="muted small">{fmtDate(o.date)} · <span class="num">{inr(o.total)}</span>{o.lines.find((l) => l.partyId) ? ` · ${partyName(o.lines.find((l) => l.partyId)!.partyId!)}` : ""}</span>
                    </button></li>
                  {/each}
                </ul>
              {:else}
                <p class="muted small">No {returnOf} vouchers {origQuery ? "match" : "in the latest 200 entries"}. You can still record the return with the original's number as the reference; it is then not checked against the original.</p>
              {/if}
            {/if}
          </div>
        {/if}
        <div class="head-fields">
          <div class="field"><label for="date">{tx("Posting date (recognition date)")}</label><input id="date" aria-describedby="posting-hint" type="date" bind:value={txnDate} required /></div>
          <div class="field grow"><label for="narration">{tx("Narration")}</label>
            <input id="narration" bind:value={narration} maxlength="200" placeholder={type === "payment" ? "e.g. October office rent" : type === "sales" ? "e.g. Consulting, October" : "What is this for?"} required /></div>
          <div class="field"><label for="ref">Reference <span class="faint">{tx("(optional)")}</span></label><input id="ref" bind:value={reference} maxlength="60" placeholder={tx("Invoice / cheque no.")} /></div>
          <span class="hint" id="posting-hint">{tx("Recognize income or expense in the period earned or incurred. Payment timing alone does not determine this date.")}</span>
        </div>

        <div class="grid" class:party={needsParty} role="table" aria-label={tx("Voucher lines")}>
          <div class="row head" role="row">
            <span role="columnheader">{tx("Account")}</span>{#if needsParty}<span role="columnheader">{tx("Party")}</span>{/if}
            <span role="columnheader" class="r">{tx("Debit")}</span><span role="columnheader" class="r">{tx("Credit")}</span><span role="columnheader" class="memo-heading">{tx("Memo")}</span><span class="actions-heading"></span>
          </div>
          {#each lines as l, i (l.id)}
            {@const acc = byId.get(l.account)}
            {@const problem = v.lineProblems.get(l.id)}
            <div class="row" class:bad={!!problem} role="row">
              <select id="acc-{l.id}" title={acc?.name} aria-label="Account, line {i + 1}" value={l.account} onchange={(e) => edit(l.id, "account", e.currentTarget.value)}>
                <option value="">{tx("Choose account…")}</option>
                {#each groups as g}<optgroup label={g.label}>{#each g.items as a}<option value={a.account_id}>{a.name}</option>{/each}</optgroup>{/each}
              </select>
              {#if needsParty}
                {#if acc?.is_control}
                  <select title={l.party ? partyName(l.party) : undefined} aria-label="Party, line {i + 1}" value={l.party} onchange={(e) => edit(l.id, "party", e.currentTarget.value)}>
                    <option value="">{partiesFor(l.account).length ? "Choose party…" : "No parties registered"}</option>
                    {#each partiesFor(l.account) as p}<option value={p.partyId} disabled={p.hold}>{p.name}{p.hold ? " (payment hold)" : ""}</option>{/each}
                  </select>
                {:else}<span class="muted dash">—</span>{/if}
              {/if}
              {#each amountFields as field}
                {@const label = field === "debit" ? "Debit" : "Credit"}
                <div class="amount-field">
                  <span class="side-label">{tx(label)}</span>
                  {#if l.fx}
                    {@const fxp = l.fx.rate.trim() ? fxPaise(l.fx) : null}
                    <span class="amt fxamt num" aria-label="{label}, line {i + 1}">{l.fx.side === field ? (fxp !== null ? inr(fxp) : l.fx.rate.trim() ? "" : "at carrying value") : ""}</span>
                  {:else}
                    <input class="amt" inputmode="decimal" aria-label="{label}, line {i + 1}"
                      placeholder={defaultSide(type, i, lines.length) === field ? "0.00" : ""}
                      value={l[field]} oninput={(e) => edit(l.id, field, e.currentTarget.value)} onkeydown={(e) => amountKey(e, i)} />
                  {/if}
                </div>
              {/each}
              <input aria-label="Memo, line {i + 1}" value={l.memo} maxlength="200" placeholder={tx("Memo")} title={tx("Optional memo")} oninput={(e) => edit(l.id, "memo", e.currentTarget.value)} />
              <span class="acts">
                {#if monetary(l.account)}<button type="button" class="mini" class:on={!!l.fx} aria-pressed={!!l.fx} title={tx("Enter this line in a foreign currency")} onclick={() => toggleFx(l.id, i)}>{l.fx ? bookSymbol() : "FX"}</button>{/if}
                <button type="button" class="icon" aria-label="Remove line {i + 1}" onclick={() => removeLine(l.id)}><Icon name="x" size={14} /></button>
              </span>
              {#if centreKinds.length || (v.difference !== 0n && !l.fx)}
                <div class="line-details">
                  {#each centreKinds as kind}
                    {@const dim = kind === "cost" ? "costCentre" : "profitCentre"}
                    {@const required = !!acc?.required_dims?.includes(dim)}
                    <label>
                      <span>{kind === "cost" ? "Cost centre" : "Profit centre"}{required ? " *" : ""}</span>
                      <select {required} aria-label={`${kind} centre${required ? ", required" : ""}, line ${i + 1}`}
                        value={l[dim] ?? ""} onchange={(e) => edit(l.id, dim, e.currentTarget.value)}>
                        <option value="">{required ? "Choose centre…" : "Unassigned"}</option>
                        {#each data.centres?.items ?? [] as c}
                          {#if c.kind === kind && c.activeFrom <= txnDate && (!c.activeTo || c.activeTo >= txnDate)}
                            <option value={c.code}>{c.code} · {c.name}</option>
                          {/if}
                        {/each}
                      </select>
                    </label>
                  {/each}
                  {#if v.difference !== 0n && !l.fx}
                    <button type="button" class="mini balance" title={tx("Put the difference on this line")} onclick={() => balance(l.id)}>{tx("Balance")}</button>
                  {/if}
                </div>
              {/if}
              {#if l.fx}
                <div class="fxrow" role="group" aria-label="Foreign currency, line {i + 1}">
                  <select aria-label="Currency, line {i + 1}" value={l.fx.currency} onchange={(e) => editFx(l.id, "currency", e.currentTarget.value)}>
                    {#each FX_CURRENCIES as c}<option value={c}>{c}</option>{/each}
                  </select>
                  <input class="amt" inputmode="decimal" aria-label="{l.fx.currency} amount, line {i + 1}" placeholder="{l.fx.currency} amount" value={l.fx.amount} oninput={(e) => editFx(l.id, "amount", e.currentTarget.value)} />
                  <select aria-label="Side, line {i + 1}" value={l.fx.side} onchange={(e) => editFx(l.id, "side", e.currentTarget.value)}>
                    <option value="debit">{tx("Debit")}</option><option value="credit">{tx("Credit")}</option>
                  </select>
                  <input class="rate" inputmode="decimal" aria-label="Rate, line {i + 1}" placeholder="Rate {bookSymbol()} per {l.fx.currency}" value={l.fx.rate} oninput={(e) => editFx(l.id, "rate", e.currentTarget.value)} />
                  <span class="muted small">{l.fx.rate.trim() ? "at this rate (the bank's advice or the invoice date's rate)" : "no rate: settles what is open at its carrying value; the difference is an exchange gain or loss"}</span>
                </div>
              {/if}
              {#if problem}<span class="line-problem" role="alert">{problem}</span>{/if}
              {#if needsParty && acc?.is_control && !partiesFor(l.account).length}
                <span class="line-hint">No parties registered yet — <a href="/parties">{tx("add one")}</a>, or check "Controlled adjustment" below.</span>
              {/if}
            </div>
          {/each}
          <div class="row foot">
            <button type="button" class="add" onclick={() => addLine()}><Icon name="spark" size={14} /> Add line <kbd>{tx("Alt N")}</kbd></button>
            <span class="num r tot"><span>{tx("Debit")}</span>{inr(v.debits)}</span>
            <span class="num r tot"><span>{tx("Credit")}</span>{inr(v.credits)}</span>
            <span class="diff" class:ok={v.difference === 0n && v.debits > 0n}>
              {v.settlesAtCarrying ? "Check works out the settlement and any exchange difference" : v.debits === 0n ? "" : v.difference === 0n ? "Balanced" : `Difference ${inr(v.difference < 0n ? -v.difference : v.difference)}`}
            </span>
          </div>
        </div>

        {#if needsParty && data.canAdjust}
          <label class="adjust"><input type="checkbox" bind:checked={adjust} /> {tx("Controlled adjustment (no registered party)")}</label>
          {#if adjust}<div class="field"><label for="adj">{tx("Reason")}</label><input id="adj" bind:value={adjustReason} minlength="3" placeholder={tx("Why this control-account entry is not a party's own posting")} /></div>{/if}
        {/if}

        {#if error}<div class="notice bad" role="alert"><Icon name="alert" size={16} /> {error}</div>{/if}

        <div class="submit">
          <span class="muted small">{ready ? "Ready to check. Nothing is posted until you confirm." : [...v.problems, ...(narration.trim().length < 2 ? ["Add a narration"] : [])][0] ?? ""}</span>
          <button class="btn primary" disabled={!ready || busy || !data.canPrepare}>{busy ? "Checking…" : "Check voucher"} <kbd class="k">⌘↵</kbd></button>
        </div>
      </form>

    {:else if step === "check" && plan}
      <div class="back-row">
        <button class="btn quiet" onclick={() => { step = "enter"; plan = null; }}><Icon name="edit" size={14} /> {tx("Edit voucher")}</button>
        <span class="muted small">{tx("Q-Kuber checked the voucher against the ledger's rules and shows every balance it changes.")}</span>
      </div>
      <PlanCard {plan} {onsettled} />

    {:else if step === "done" && outcome && plan}
      <div class="panel result" role="status">
        <div class="big" class:pending={outcome.status === "proposed"}><Icon name={outcome.status === "committed" ? "check" : "confirm"} size={28} /></div>
        <h2>{outcome.status === "committed" ? "Posted to the ledger" : "Sent for approval"}</h2>
        <p class="muted">{outcome.status === "committed"
          ? `${plan.title}. It is in the day book now and in every report once the projection catches up (seconds).`
          : outcome.message ?? "Policy asks a second person to approve this. It is waiting on the Canvas for a superuser."}</p>
        {#if plan.journals[0]}
          <table class="table mini">
            <thead><tr><th>{tx("Account")}</th><th class="r">{tx("Debit")}</th><th class="r">{tx("Credit")}</th></tr></thead>
            <tbody>{#each plan.journals[0].lines as ln}
              <tr><td><a href="/ledger/{encodeURIComponent(ln.accountId)}">{ln.name}</a></td>
                <td class="r num">{BigInt(ln.amount) > 0n ? inr(ln.amount) : ""}</td><td class="r num">{BigInt(ln.amount) < 0n ? inr((-BigInt(ln.amount)).toString()) : ""}</td></tr>
            {/each}</tbody>
          </table>
        {/if}
        <div class="result-acts">
          <button class="btn primary" onclick={() => again(true)}>Record another {VOUCHER_INFO[type].label.toLowerCase()}</button>
          <a class="btn" href="/journals{plan.journals[0] ? `?focus=${plan.journals[0].journalId}` : ""}">{tx("Open day book")}</a>
          <a class="btn quiet" href="/reports/balance-sheet">{tx("Balance sheet")}</a>
        </div>
      </div>
    {/if}
  </section>

  <aside class="side">
    <div class="panel recent">
      <div class="st">{tx("Latest entries")}</div>
      {#if data.recent === null}
        <p class="muted small">{tx("Could not load the latest entries.")}</p>
      {:else if !data.recent.length}
        <p class="muted small">{tx("Nothing recorded yet. Your first voucher will appear here.")}</p>
      {:else}
        <ul>
          {#each data.recent as j (j.journal_id)}
            <li><a href="/journals?focus={j.journal_id}">
              <span class="rn" title={j.narration}>{j.narration}</span>
              <span class="rm"><span class="chip">{voucherLabel(j.voucher_type)}</span> {fmtDate(j.txn_date)} <span class="num">{inr(lineTotal(j))}</span></span>
            </a></li>
          {/each}
        </ul>
        <a class="more" href="/journals">{tx("All entries")} <Icon name="arrowRight" size={13} /></a>
      {/if}
    </div>
    <div class="panel tips">
      <div class="st">{tx("How it posts")}</div>
      <p class="small muted">{tx("Check runs the same rules the ledger will: debits equal credits, the period is open, accounts exist, control accounts name their party. Small amounts post at once; larger ones go to a superuser, as your approval policy sets.")}</p>
      <p class="small muted">{tx("Prefer to type? Ask Q-Kuber: “paid ₹4,500 rent from bank”.")}</p>
    </div>
  </aside>
</div>

<style>
  .top { display: flex; justify-content: space-between; align-items: flex-end; gap: 16px; flex-wrap: wrap; margin-bottom: var(--gap); }
  .top h1 { margin: 4px 0 0; }
  .steps { display: flex; gap: 6px; list-style: none; margin: 0; padding: 0; }
  .steps li { display: flex; align-items: center; gap: 8px; padding: 6px 12px 6px 6px; border-radius: 999px; border: 1px solid var(--line-soft); color: var(--text-3); font-size: 13px; font-weight: 600; }
  .steps .n { width: 22px; height: 22px; border-radius: 50%; display: grid; place-items: center; background: var(--ink-2); font-size: 11.5px; }
  .steps li.on { color: var(--text); border-color: rgb(var(--brass-rgb) / .45); background: var(--brass-wash); }
  .steps li.on .n { background: var(--brass); color: var(--brass-ink); }
  .steps li.past { color: var(--sage); } .steps li.past .n { background: var(--sage-wash); color: var(--sage); }

  .layout { container: record / inline-size; display: flex; flex-wrap: wrap; align-items: start; gap: var(--gap); }
  .main-col { flex: 1; min-width: 0; container: editor / inline-size; }
  .types { display: grid; grid-template-columns: repeat(8, auto); gap: 3px; padding: 4px; border-radius: 12px; background: var(--ink-1); border: 1px solid var(--line-soft); width: 100%; }
  .types button { border: 0; background: none; color: var(--text-2); font: 600 13.5px var(--sans); padding: 7px 5px; border-radius: 8px; cursor: pointer; white-space: nowrap; }
  .types button:hover { color: var(--text); background: var(--ink-2); }
  .types button.on { background: var(--brass); color: var(--brass-ink); }
  .hint { color: var(--text-3); font-size: 13px; margin: 6px 2px 12px; }

  .voucher { padding: var(--card-pad); display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--gap); }
  .row select, .row input { min-width: 0; width: 100%; }
  .head-fields { display: grid; grid-template-columns: minmax(190px, 1fr) minmax(0, 2fr) minmax(175px, 1fr); gap: 6px 12px; align-items: start; }
  .head-fields input { height: 40px; }
  .head-fields .hint { grid-column: 1 / -1; margin: 0; font-size: 12px; }
  .against { display: grid; gap: 8px; padding: 12px; border: 1px solid rgb(var(--brass-rgb) / .3); border-radius: var(--r-md); background: var(--brass-wash); }
  .al { font-size: 12px; font-weight: 700; color: var(--brass-2); letter-spacing: .04em; }
  .chosen { display: flex; gap: 12px; align-items: center; flex-wrap: wrap; } .chosen .cn { font-weight: 600; }
  .olist { list-style: none; margin: 0; padding: 0; display: grid; gap: 2px; max-height: 260px; overflow-y: auto; }
  .olist button { width: 100%; display: flex; justify-content: space-between; gap: 12px; padding: 8px 10px; border: 0; border-radius: 8px; background: none; color: var(--text); text-align: left; cursor: pointer; font: 500 13.5px var(--sans); }
  .olist button:hover { background: var(--ink-2); }
  .against .small { margin: 0; }
  /* One set of tracks for headings, fields and totals, even when a party is required. */
  .grid {
    --accounts: minmax(0, 2fr);
    --amount: minmax(144px, 1.25fr);
    display: grid;
    grid-template-columns: var(--accounts) var(--amount) var(--amount) minmax(100px, 1fr) 68px;
    column-gap: 8px;
  }
  .grid.party { --accounts: minmax(0, 2.1fr) minmax(0, 1.8fr); }
  .row { grid-column: 1 / -1; display: grid; grid-template-columns: subgrid; row-gap: 6px; align-items: center; padding-block: 10px; }
  .row:not(.head) + .row { border-top: 1px solid var(--line-soft); }
  .line-details { grid-column: 1 / -1; display: flex; align-items: center; flex-wrap: wrap; gap: 6px 16px; }
  .line-details label { flex: 1 1 220px; max-width: 340px; display: flex; align-items: center; gap: 8px; font-size: 12px; color: var(--text-2); font-weight: 600; }
  .line-details label span { flex: none; }
  .line-details select { font-size: 13px; font-weight: 400; min-height: 32px; padding-block: 5px; }
  .balance { margin-left: auto; }
  .fxrow { grid-column: 1 / -1; display: flex; flex-wrap: wrap; align-items: center; gap: 8px; padding: 2px 0 6px; }
  .fxrow select { width: auto; min-width: 0; }
  .fxrow .amt, .fxrow .rate { width: 9.5rem; max-width: 100%; }
  .fxamt { padding-right: 10px; overflow-wrap: anywhere; display: flex; align-items: center; justify-content: flex-end; font-size: 0.85rem; }
  .mini.on { font-weight: 600; }
  .row.head { font-size: 11px; letter-spacing: .08em; text-transform: uppercase; color: var(--text-3); font-weight: 600; padding: 0; }
  .head > span { padding-inline: 10px; }
  .row select, .row input { font-size: 14px; padding-inline-start: 9px; }
  .row input { padding-inline-end: 9px; }
  .row.bad select, .row.bad input { border-color: rgb(var(--clay-rgb) / .55); }
  .amount-field { min-width: 0; }
  .side-label { display: none; }
  .amt { text-align: right; font-variant-numeric: tabular-nums; }
  .r { text-align: right; }
  .dash { padding-left: 10px; }
  .acts { display: flex; gap: 4px; justify-content: flex-end; }
  .mini { border: 1px solid var(--line); background: var(--ink-2); color: var(--brass-2); font: 600 11.5px var(--sans); border-radius: 7px; padding: 5px 8px; cursor: pointer; }
  .icon { border: 0; background: none; color: var(--text-3); width: 30px; height: 30px; border-radius: 7px; cursor: pointer; display: grid; place-items: center; }
  .icon:hover { background: var(--ink-2); color: var(--clay); }
  .line-problem { grid-column: 1 / -1; font-size: 12px; color: var(--clay); margin: -2px 2px 2px; }
  .line-hint { grid-column: 1 / -1; font-size: 12px; color: var(--text-2); margin: -2px 2px 2px; }
  .line-hint a { color: var(--brass-2); }
  .row.foot { padding-bottom: 0; }
  .add { grid-column: 1 / -5; display: inline-flex; align-items: center; gap: 8px; border: 1px dashed var(--line); background: none; color: var(--text-2); border-radius: 9px; padding: 8px 12px; cursor: pointer; font: 600 13px var(--sans); width: fit-content; }
  .add:hover { color: var(--text); border-color: var(--brass); }
  .tot { font-weight: 700; padding-right: 10px; overflow-wrap: anywhere; }
  .tot span { display: none; }
  .diff { grid-column: -3 / -1; padding-left: 6px; overflow-wrap: anywhere; font-size: 12.5px; font-weight: 700; color: var(--clay); } .diff.ok { color: var(--sage); }
  kbd { font: 600 10.5px var(--sans); padding: 1px 5px; border-radius: 4px; border: 1px solid var(--line); color: var(--text-3); }
  .k { margin-left: 8px; border-color: rgb(var(--shadow-rgb) / .2); color: inherit; opacity: .7; }
  .adjust { display: flex; gap: 8px; align-items: center; font-size: 13px; color: var(--text-2); } .adjust input { width: auto; min-height: 0; }
  .submit { display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap; border-top: 1px solid var(--line-soft); padding-top: 14px; }
  .small { font-size: 12.5px; }
  .notice { display: flex; gap: 8px; align-items: center; padding: 10px 14px; border-radius: var(--r-md); background: var(--ink-2); color: var(--text-2); font-size: 13px; margin-bottom: 14px; }
  .notice.bad { background: var(--clay-wash); color: var(--clay); margin: 0; }
  .back-row { display: flex; gap: 12px; align-items: center; margin-bottom: 12px; flex-wrap: wrap; }

  .result { padding: 28px; text-align: center; display: grid; gap: 12px; justify-items: center; }
  .result h2 { margin: 0; }
  .result .big { width: 56px; height: 56px; border-radius: 50%; display: grid; place-items: center; background: var(--sage-wash); color: var(--sage); animation: pop .3s var(--ease); }
  .result .big.pending { background: var(--brass-wash); color: var(--brass-2); }
  .result table { max-width: 520px; width: 100%; text-align: left; }
  .result-acts { display: flex; gap: 8px; flex-wrap: wrap; justify-content: center; margin-top: 6px; }
  @keyframes pop { from { transform: scale(.6); opacity: 0; } }

  .side { flex: 0 0 286px; min-width: 0; display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--gap); position: sticky; top: 24px; }
  .recent, .tips { min-width: 0; padding: 14px 16px; }
  .st { font-size: 11px; letter-spacing: .12em; text-transform: uppercase; color: var(--text-3); font-weight: 600; margin-bottom: 10px; }
  .recent ul { list-style: none; margin: 0; padding: 0; display: grid; gap: 2px; }
  .recent li a { display: grid; gap: 2px; padding: 6px 0; border-radius: 6px; color: var(--text-2); }
  .recent li a:hover { background: var(--ink-2); color: var(--text); }
  .rn { font-size: 13px; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .rm { display: flex; gap: 4px; flex-wrap: wrap; align-items: baseline; font-size: 11.5px; color: var(--text-3); }
  .rm .num { margin-left: auto; }
  .chip { font-size: 10.5px; text-transform: capitalize; padding: 1px 6px; border-radius: 5px; background: var(--ink-3); color: var(--text-2); }
  .more { display: inline-flex; gap: 6px; align-items: center; margin-top: 8px; font-size: 12.5px; color: var(--brass-2); }
  .tips p { margin: 8px 0 0; }

  @container record (max-width: 1200px) {
    .main-col { flex: 1 0 100%; }
    .side { position: static; flex: 1 0 100%; align-items: start; }
  }
  @container record (min-width: 850px) and (max-width: 1200px) {
    .side { grid-template-columns: minmax(0, 2fr) minmax(0, 1fr); }
    .recent ul { grid-template-columns: repeat(2, minmax(0, 1fr)); column-gap: 16px; }
  }
  @container record (min-width: 580px) and (max-width: 849px) {
    .side { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  }
  /* A tablet has room for the amounts beside the accounts, with the memo below. */
  @container editor (min-width: 670px) and (max-width: 860px) {
    .grid { grid-template-columns: var(--accounts) 144px 144px; }
    .head .memo-heading, .head .actions-heading { display: none; }
    .row > input { grid-column: 1 / -2; }
    .add { grid-column: 1 / -3; }
    .diff { grid-column: 1 / -1; text-align: right; padding-right: 10px; }
  }
  @container editor (width < 670px) {
    .grid { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }
    .row.head, .dash { display: none; }
    .row { grid-template-columns: repeat(2, minmax(0, 1fr)); column-gap: 8px; padding: 10px; border: 1px solid var(--line-soft); border-radius: var(--r-md); }
    .row > select:only-of-type { grid-column: 1 / -1; }
    .side-label { display: block; margin-bottom: 3px; text-align: right; color: var(--text-2); font-size: 12px; font-weight: 600; }
    .line-details label { max-width: none; }
    .row.foot { padding: 0; border: 0; border-radius: 0; }
    .tot { grid-row: 1; }
    .tot span { display: block; font-size: 12px; color: var(--text-2); font-weight: 500; }
    .add, .diff { grid-column: auto; }
    .diff { text-align: right; }
  }
  @container editor (max-width: 700px) {
    .types { grid-template-columns: repeat(4, minmax(0, 1fr)); }
    .head-fields { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .head-fields .grow { grid-column: 1 / -1; order: -1; }
  }
  @container editor (max-width: 510px) {
    .types { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .head-fields { grid-template-columns: minmax(0, 1fr); }
    .row > select { grid-column: 1 / -1; }
    .line-details label span { width: 78px; }
    .add kbd, .submit kbd { display: none; }
    .submit .btn { width: 100%; }
    .tot { padding-right: 0; font-size: 14px; }
  }
  @container editor (max-width: 345px) {
    .amount-field { grid-column: 1 / -1; display: grid; align-items: center; grid-template-columns: 78px minmax(0, 1fr); gap: 8px; }
    .side-label { text-align: left; margin: 0; }
    .row.foot { grid-template-columns: minmax(0, 1fr); }
    .tot { grid-row: auto; display: flex; justify-content: space-between; gap: 6px; }
    .add { order: 1; }
  }
</style>
