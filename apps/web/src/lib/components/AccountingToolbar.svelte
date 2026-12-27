<script lang="ts">
  import { useT } from "$lib/i18n";
  const t = useT();
  import { page } from "$app/state";
  import { goto } from "$app/navigation";
  import type { AccountingPeriod } from "@kuber/contracts/accounting-period";
  let { context }: {context:AccountingPeriod}=$props();
  let preset=$state("custom"),from=$state(""),to=$state(""),postingDate=$state(""),editing=$state(false);
  const day=(iso:string)=>{const d=new Date(iso+"T00:00:00Z");return Number.isNaN(d.getTime())?iso:new Intl.DateTimeFormat("en-IN",{day:"numeric",month:"short",year:"numeric",timeZone:"UTC"}).format(d);};
  $effect(()=>{preset=context.preset;from=context.from;to=context.to;postingDate=context.postingDate;});
  function apply(event:SubmitEvent) {
    event.preventDefault();const url=new URL(page.url);
    for(const key of ["before","after","from","to"])url.searchParams.delete(key);
    url.searchParams.set("preset",preset);url.searchParams.set("postingDate",postingDate);
    if(preset==="custom"){url.searchParams.set("from",from);url.searchParams.set("to",to);}
    editing=false;goto(url,{invalidateAll:true});
  }
</script>
<section class="accounting" class:editing aria-label={t("Accounting dates and reporting period")}>
  <div class="scope"><strong>{t("Accounting period")}</strong><span>{context.from} → {context.to} · Position reports as of {context.asOf}</span></div>
  <!-- Narrow space: one line with the dates and a Change button; the form opens on request. -->
  <div class="summary">
    <span><strong>{t("Period")}</strong> {day(context.from)} – {day(context.to)}<span class="posting"> · posting {day(context.postingDate)}</span></span>
    <button type="button" class="btn sm" aria-expanded={editing} onclick={()=>editing=!editing}>{editing?"Close":"Change"}</button>
  </div>
  <form onsubmit={apply}>
    <label>{t("Period")}<select bind:value={preset}><option value="ytd">{t("Financial year to date")}</option><option value="mtd">{t("Month to date")}</option><option value="qtd">{t("Fiscal quarter to date")}</option><option value="last_month">{t("Previous month")}</option><option value="last_quarter">{t("Previous fiscal quarter")}</option><option value="fy">{t("Full financial year")}</option><option value="last_fy">{t("Previous financial year")}</option><option value="today">{t("Today")}</option><option value="yesterday">{t("Yesterday")}</option><option value="custom">{t("Custom range")}</option></select></label>
    <label>{t("From")}<input type="date" bind:value={from} disabled={preset!=="custom"} required max={to} /></label>
    <label>{t("To / As of")}<input type="date" bind:value={to} disabled={preset!=="custom"} required min={from} /></label>
    <label>{t("Default posting date")}<input type="date" bind:value={postingDate} required /></label>
    <button class="btn" type="submit">{t("Apply dates")}</button>
  </form>
  {#if context.postingLock}<p class="notice">Posting date is in a {context.postingLock === "closed" ? "certified closed" : context.postingLock+"-locked"} period. The date will not be moved automatically; the posting controls and required approval still apply.</p>{/if}
  {#if page.url.pathname.startsWith("/review")}<p class="note">{t("Review includes all outstanding drafts. Each draft keeps its own posting date.")}</p>{/if}
  {#if page.url.pathname.startsWith("/import")||page.url.pathname.startsWith("/scan")}<p class="note">{t("Imported documents and bank statements retain their source dates. This default does not rewrite imported dates.")}</p>{/if}
  {#if page.url.pathname.startsWith("/close")}<p class="note">{t("The close month below controls certification. Changing report dates does not close or reopen a period.")}</p>{/if}
  <p class="note">Financial year starts 1 {new Intl.DateTimeFormat("en-IN",{month:"long",timeZone:"UTC"}).format(new Date(Date.UTC(2020,context.fiscalYearStartMonth-1,1)))}. Posting date controls recognition in the books; it is separate from the report range and the time an entry is recorded.</p>
  {#if context.postingDate<context.from||context.postingDate>context.to}<p class="notice">{t("The default posting date is outside the report range. New postings on that date will not appear in this period.")}</p>{/if}
</section>
<style>
  .accounting {
    container: accounting / inline-size;
    padding: 10px var(--card-pad);
    margin-bottom: var(--gap);
    border: 1px solid var(--glass-edge);
    border-radius: 18px;
    background: var(--glass);
    box-shadow: inset 0 1px 0 var(--glass-shine), var(--lift);
  }
  .scope, .summary { display: flex; align-items: baseline; flex-wrap: wrap; gap: 4px 12px; font-size: 13px; }
  .scope { margin-bottom: 8px; }
  .scope span, p { font-size: 12px; color: var(--text-3); }
  form { display: grid; grid-template-columns: minmax(12rem, 1.4fr) repeat(3, minmax(9rem, 1fr)) auto; gap: 10px; align-items: end; }
  label { display: grid; gap: 4px; color: var(--text-2); font-size: 12px; font-weight: 600; }
  input, select { min-height: 36px; font-size: 13px; font-weight: 400; padding-block: 6px; }
  p { margin: 6px 0 0; }
  .notice { color: var(--brass-2); }
  .summary { display: none; align-items: center; justify-content: space-between; color: var(--text-2); }
  .summary strong { color: var(--text); font-weight: 600; margin-right: 4px; }
  /* Switch before Apply dates would wrap to a row of its own. */
  @container accounting (max-width: 50rem) {
    .scope { display: none; }
    .summary { display: flex; }
    .accounting:not(.editing) form, .accounting:not(.editing) .note { display: none; }
    .editing form { margin-top: 10px; grid-template-columns: repeat(2, minmax(0, 1fr)); }
    form button { grid-column: 1 / -1; justify-self: end; }
  }
  @container accounting (max-width: 25rem) {
    .posting { display: none; }
    .editing form { grid-template-columns: minmax(0, 1fr); }
  }
</style>
