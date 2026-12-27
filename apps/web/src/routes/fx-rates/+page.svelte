<script lang="ts">
  import { useT } from "$lib/i18n";
  const tx = useT();
  import { enhance } from "$app/forms";
  import Icon from "$lib/components/Icon.svelte";
  import { date } from "$lib/format";

  let { data, form } = $props();
  const f = $derived(form as { done?: string; message?: string } | null);
  let busy = $state(false);
  const submit = () => { busy = true; return async ({ update }: { update: (o?: { reset?: boolean }) => Promise<void> }) => { busy = false; await update({ reset: false }); }; };
  const t = $derived(data.table);
  const policy = $derived(t?.policy ?? { pivots: ["USD", "EUR"], maxAgeDays: 4, trustedFeeds: ["ECB"] });
  const TYPE: Record<string, string> = { spot: "Spot", average: "Average", closing: "Closing" };
  const status = (r: { approved: boolean; rejected: string | null; supersededBy: string | null }) =>
    r.rejected ? `Rejected: ${r.rejected}` : r.supersededBy ? "Superseded" : r.approved ? "Approved" : "Awaiting approval";
  const gapPairs = $derived((data.gaps?.pairs ?? []).filter((g) => g.missingSpot.length || g.missingClosing.length || g.missingAverage.length || g.stale || g.closingFromSpot.length));
  const short = (d: string[]) => d.length > 6 ? `${d.slice(0, 6).map(date).join(", ")} and ${d.length - 6} more` : d.map(date).join(", ");
  let tab = $state<"record" | "import" | "policy">("record");
  const TABS = [["record", "Record a rate"], ["import", "Import a file"], ["policy", "Policy"]] as const;
</script>

<svelte:head><title>{tx("Exchange rates · Q-Kuber")}</title></svelte:head>

<header class="top">
  <div class="eyebrow">{tx("Cash & close")}</div>
  <h1>{tx("Exchange rates")}</h1>
  <p class="muted">{tx("Every foreign-currency transaction takes its rate from this table, and each line keeps the original currency and rate and the reporting currency and rate. A rate is used only once a second person approves it (rates from a trusted feed are approved as they arrive). A posting with no approved rate is refused until the rate is added.")}</p>
</header>

{#if f?.message}<p class="error" role="alert"><Icon name="alert" size={15} /> {f.message}</p>{/if}
{#if f?.done}<p class="ok" role="status"><Icon name="check" size={15} /> {f.done}</p>{/if}

<section class="panel pad">
  <div class="row"><h2>{tx("Currencies of each book")}</h2></div>
  <div class="scroll"><table class="table">
    <thead><tr><th>{tx("Book")}</th><th>{tx("Functional currency")}</th><th>{tx("Reporting currency")}</th><th>{tx("Changes")}</th></tr></thead>
    <tbody>{#each data.books as b (b.bookId)}
      <tr><td>{b.bookId}</td><td class="num">{b.functionalCurrency}</td><td class="num">{b.reportingCurrency}</td>
        <td class="small">{#each b.changes as c (c.from)}<div>{c.previous} → {c.currency} from {date(c.from)}</div>{:else}<span class="faint">{tx("None")}</span>{/each}</td></tr>
    {:else}<tr><td colspan="4" class="muted">{tx("No books.")}</td></tr>{/each}</tbody>
  </table></div>
  {#if data.books.length}
    <form method="POST" action="?/reporting" use:enhance={submit} class="formgrid">
      <div class="field"><label for="rc-book">{tx("Book")}</label><select id="rc-book" name="book">{#each data.books as b (b.bookId)}<option value={b.bookId}>{b.bookId}</option>{/each}</select></div>
      <div class="field"><label for="rc-ccy">{tx("Report in")}</label><input id="rc-ccy" name="currency" required maxlength="3" placeholder={tx("USD")} /></div>
      <div class="field"><label for="rc-from">{tx("From")}</label><input id="rc-from" type="date" name="from" required value={data.today} /></div>
      <div class="field full"><label for="rc-why">{tx("Reason")}</label><input id="rc-why" name="reason" required minlength="3" placeholder={tx("group reports in US dollars")} /></div>
      <div class="full"><button class="btn quiet" disabled={busy}>{tx("Change reporting currency")}</button> <span class="faint small">{tx("Takes effect after the last closed period and the last journal; earlier entries keep the currency they were posted in.")}</span></div>
    </form>
  {/if}
</section>

{#if data.pending.length}
  <section class="panel pad">
    <h2>Awaiting approval ({data.pending.length})</h2>
    <form method="POST" action="?/approve" use:enhance={submit} id="approve"></form>
    <div class="scroll"><table class="table">
      <thead><tr><th></th><th>{tx("Date")}</th><th>{tx("Pair")}</th><th>{tx("Type")}</th><th class="r">{tx("Rate")}</th><th>{tx("Source")}</th><th>{tx("By")}</th><th></th></tr></thead>
      <tbody>{#each data.pending as r (r.rateId)}
        <tr><td><input type="checkbox" name="rateId" value={r.rateId} form="approve" disabled={r.by === data.me} aria-label="Approve {r.base}/{r.quote} {r.date}" /></td>
          <td>{date(r.date)}</td><td class="num">{r.base}/{r.quote}</td><td class="small">{TYPE[r.type]}</td><td class="r num">{r.rate}</td><td class="small">{r.source}{r.supersedes ? " · replaces an approved rate" : ""}</td><td class="small">{r.by}</td>
          <td><form method="POST" action="?/reject" use:enhance={submit} class="mini"><input type="hidden" name="rateId" value={r.rateId} />
            <input name="reason" required minlength="3" placeholder={tx("reason")} aria-label={tx("Reason")} /><button class="btn quiet sm" disabled={busy}>{tx("Reject")}</button></form></td></tr>
      {/each}</tbody>
    </table></div>
    <p><button class="btn primary" form="approve" disabled={busy}>{tx("Approve ticked rates")}</button> <span class="faint small">{tx("You cannot approve a rate you recorded.")}</span></p>
  </section>
{/if}

<section class="panel pad">
  <div class="row"><h2>Gaps, {date(data.gaps?.from ?? data.from)} to {date(data.gaps?.to ?? data.to)}</h2>
    <form method="POST" action="?/ecb" use:enhance={submit}><button class="btn quiet sm" disabled={busy}><Icon name="import" size={14} /> {tx("Fetch ECB rates now")}</button></form></div>
  {#if !data.gaps}<p class="error"><Icon name="alert" size={15} /> {tx("Gaps could not be worked out.")}</p>
  {:else if !data.gaps.pairs.length}<p class="muted">{tx("No book uses a foreign currency yet.")}</p>
  {:else if !gapPairs.length}<p class="ok"><Icon name="check" size={14} /> {tx("Every pair the books use has its rates for the period.")}</p>
  {:else}
    <ul class="gaps">{#each gapPairs as g (`${g.from}/${g.to}`)}
      <li><strong class="num">{g.from}/{g.to}</strong>
        {#if g.stale}<span class="late"> latest spot rate {g.latest ? date(g.latest) : "never"}, older than {policy.maxAgeDays} day(s)</span>{/if}
        {#if g.missingSpot.length}<div class="small">No spot rate: {short(g.missingSpot)}</div>{/if}
        {#if g.missingClosing.length}<div class="small">No closing rate: {short(g.missingClosing)}</div>{/if}
        {#if g.closingFromSpot.length}<div class="small faint">Month end using the spot rate: {short(g.closingFromSpot)}</div>{/if}
        {#if g.missingAverage.length}<div class="small">No average rate for {g.missingAverage.join(", ")}</div>{/if}</li>
    {/each}</ul>
  {/if}
</section>

<section class="panel pad">
  <div class="tabs" role="tablist">{#each TABS as [k, l] (k)}<button type="button" role="tab" aria-selected={tab === k} class:on={tab === k} onclick={() => (tab = k)}>{l}</button>{/each}</div>
  {#if tab === "record"}
    <form method="POST" action="?/record" use:enhance={submit} class="formgrid">
      <div class="field"><label for="r-date">{tx("Date")}</label><input id="r-date" type="date" name="date" required value={data.today} /></div>
      <div class="field"><label for="r-base">{tx("One unit of")}</label><input id="r-base" name="base" required maxlength="3" placeholder={tx("USD")} /></div>
      <div class="field"><label for="r-quote">{tx("In")}</label><input id="r-quote" name="quote" required maxlength="3" placeholder={tx("INR")} /></div>
      <div class="field"><label for="r-rate">{tx("Rate")}</label><input id="r-rate" name="rate" required inputmode="decimal" placeholder="83.4512" /></div>
      <div class="field"><label for="r-type">{tx("Type")}</label><select id="r-type" name="type"><option value="spot">{tx("Spot")}</option><option value="closing">{tx("Closing (month end)")}</option><option value="average">{tx("Average (month)")}</option></select></div>
      <div class="field"><label for="r-src">{tx("Source")}</label><input id="r-src" name="source" required minlength="2" placeholder={tx("RBI reference rate")} /></div>
      <div class="full"><button class="btn primary" disabled={busy}>{tx("Record rate")}</button> <span class="faint small">{tx("Up to 10 decimals. A new rate for the same pair, date and type replaces the old one once approved; entries already posted keep their rate.")}</span></div>
    </form>
  {:else if tab === "import"}
    <form method="POST" action="?/import" use:enhance={submit} enctype="multipart/form-data" class="formgrid">
      <div class="field"><label for="i-fmt">{tx("Format")}</label><select id="i-fmt" name="format"><option value="csv">{tx("CSV (date, base, quote, rate, type)")}</option><option value="ecb">{tx("ECB reference rates (XML)")}</option></select></div>
      <div class="field"><label for="i-src">{tx("Source")}</label><input id="i-src" name="source" placeholder={tx("bank rate sheet")} /></div>
      <div class="field full"><label for="i-file">{tx("File")}</label><input id="i-file" type="file" name="file" accept=".csv,.xml,.txt" /></div>
      <div class="field full"><label for="i-text">{tx("Or paste")}</label><textarea id="i-text" name="text" rows="4" placeholder={tx("date,base,quote,rate,type 2026-10-30,USD,INR,83.45,spot")}></textarea></div>
      <div class="full"><button class="btn primary" disabled={busy}>{tx("Import")}</button> <span class="faint small">{tx("Bad rows are listed and left out, never guessed.")}</span></div>
    </form>
  {:else}
    <form method="POST" action="?/policy" use:enhance={submit} class="formgrid">
      <div class="field"><label for="p-piv">{tx("Cross through")}</label><input id="p-piv" name="pivots" value={policy.pivots.join(", ")} /></div>
      <div class="field"><label for="p-age">{tx("Use a spot rate up to (days old)")}</label><input id="p-age" name="maxAgeDays" type="number" min="0" max="31" value={policy.maxAgeDays} /></div>
      <div class="field"><label for="p-feeds">{tx("Trusted feeds (approved on arrival)")}</label><input id="p-feeds" name="trustedFeeds" value={policy.trustedFeeds.join(", ")} /></div>
      <div class="full"><button class="btn quiet" disabled={busy}>{tx("Save policy")}</button> <span class="faint small">{tx("A spot rate older than this, for weekends and holidays, is not used; the posting is refused instead.")}</span></div>
    </form>
  {/if}
</section>

<section class="panel pad">
  <form method="GET" class="filters">
    <div class="field"><label for="f-base">{tx("Currency")}</label><input id="f-base" name="base" value={data.base ?? ""} maxlength="3" /></div>
    <div class="field"><label for="f-quote">{tx("Against")}</label><input id="f-quote" name="quote" value={data.quote ?? ""} maxlength="3" /></div>
    <div class="field"><label for="f-from">{tx("From")}</label><input id="f-from" type="date" name="from" value={data.from} /></div>
    <div class="field"><label for="f-to">{tx("To")}</label><input id="f-to" type="date" name="to" value={data.to} /></div>
    <button class="btn quiet">{tx("Show")}</button>
  </form>
  <h2>Rates table{t ? ` (${t.total})` : ""}</h2>
  {#if !t}<p class="error"><Icon name="alert" size={15} /> {tx("The rates table could not be loaded.")}</p>
  {:else}
    <div class="scroll"><table class="table">
      <thead><tr><th>{tx("Date")}</th><th>{tx("Pair")}</th><th>{tx("Type")}</th><th class="r">{tx("Rate")}</th><th>{tx("Source")}</th><th>{tx("Status")}</th><th>{tx("Recorded by")}</th><th>{tx("Approved by")}</th></tr></thead>
      <tbody>{#each t.rates as r (r.rateId)}
        <tr class:late={!!r.rejected} class:faint={!!r.supersededBy}><td>{date(r.date)}</td><td class="num">{r.base}/{r.quote}</td><td class="small">{TYPE[r.type]}</td><td class="r num">{r.rate}</td>
          <td class="small">{r.source}</td><td class="small">{status(r)}</td><td class="small">{r.by}</td><td class="small">{r.approvedBy ?? ""}</td></tr>
      {:else}<tr><td colspan="8" class="muted">{tx("No rates in the period.")}</td></tr>{/each}</tbody>
    </table></div>
  {/if}
</section>

<style>
  .top { margin-bottom: 20px; }
  .top h1 { margin: 8px 0; }
  .top p { margin: 0; max-width: 72ch; }
  .pad { padding: 20px 22px; }
  .panel { margin-bottom: 16px; }
  .filters { display: flex; gap: 12px; align-items: end; flex-wrap: wrap; margin-bottom: 12px; }
  .filters input { max-width: 9rem; }
  .scroll { overflow-x: auto; }
  .row { display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap; }
  .r { text-align: right; }
  .mini { display: flex; gap: 6px; flex-wrap: wrap; align-items: center; margin: 0; }
  .mini input { max-width: 9rem; }
  .gaps { margin: 8px 0 0; padding: 0; list-style: none; }
  .gaps li { padding: 8px 0; border-bottom: 1px solid var(--line); }
  .late { color: var(--clay); }
  .tabs { display: flex; gap: 6px; flex-wrap: wrap; }
  .tabs button { background: none; border: 1px solid var(--line); border-radius: 999px; padding: 4px 12px; cursor: pointer; color: inherit; font: inherit; }
  .tabs button.on { border-color: var(--text); font-weight: 600; }
  .formgrid { display: grid; grid-template-columns: repeat(auto-fit, minmax(10rem, 1fr)); gap: 12px 14px; margin-top: 12px; }
  .formgrid .full { grid-column: 1 / -1; }
  tr.late td { color: var(--clay); }
  .ok { color: var(--sage); display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
  .error { color: var(--clay); display: flex; gap: 6px; align-items: center; }
</style>
