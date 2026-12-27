<script lang="ts">
  import { inr } from "$lib/currency.svelte";
  import { useT } from "$lib/i18n";
  const t = useT();
 
 import type {FinanceReview} from "$lib/server/api";
 let {review}:{review:FinanceReview}=$props();
 const signed=(value:string)=>BigInt(value)>0n?'+'+inr(value):inr(value);
</script>
<div class="finance-review">
 <p class="faint">{review.period.from} to {review.period.to} · Compared with {review.comparison.from} to {review.comparison.to}</p>
 <div class="metric-grid" aria-label={t("Monitor financial position")}>
  {#each review.metrics as metric}
   <a class="panel metric" href={metric.href}><span class="eyebrow">{metric.label}</span><strong class="num">{inr(metric.current)}</strong><span class="delta">{signed(metric.change)} vs prior period</span><span class="faint">{metric.basis==='stock'?'Closing balance':'Period total'} →</span></a>
  {/each}
 </div>
 <section class="panel analysis" aria-label={t("Analyse expense movements")}>
  <div class="analysis-head"><div><h3>{t("Expense changes")}</h3></div></div>
  {#if review.expenses.length}
   <div class="table-wrap"><table><thead><tr><th>{t("Account")}</th><th>{t("Comparison")}</th><th>{t("Selected period")}</th><th>{t("Change")}</th><th>{t("Evidence")}</th></tr></thead><tbody>
    {#each review.expenses as account}<tr><td>{account.name}<br/><span class="faint">{account.accountId}</span></td><td class="num">{inr(account.prior)}</td><td class="num">{inr(account.current)}</td><td class="num">{signed(account.change)}</td><td><a class="drill" href={account.href}>{t("View ledger →")}</a></td></tr>{/each}
   </tbody></table></div>
  {:else}<p>{t("No expense movements in these periods.")}</p>{/if}
 </section>
 <p class="faint small">{review.basis} Ledger sequence {review.ledgerSeq} · Read {new Date(review.readAt).toLocaleString('en-IN',{timeZone:'Asia/Kolkata'})} IST. Restricted funds and unrecorded commitments require separate review.</p>
</div>
<style>
 .metric-grid{container:metrics/inline-size;display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,11.5rem),1fr));gap:12px;margin:18px 0}.metric{display:grid;gap:10px;padding:clamp(13px,1vw + 9px,16px);min-width:0;color:var(--text);box-shadow:none}/* Amounts stay on one line: the size follows the screen instead of the number breaking. */.metric strong{font-size:clamp(20px,1rem + 0.7vw,25px);white-space:nowrap;font-variant-numeric:tabular-nums}.metric span{font-size:12px}.delta{color:var(--text-2)}.analysis{padding:16px;margin:16px 0;box-shadow:none}.analysis-head{display:flex;justify-content:space-between;gap:16px;align-items:center}h3{font-family:var(--serif);font-size:24px;margin:4px 0 12px}.table-wrap{overflow-x:auto}table{width:100%;border-collapse:collapse}th,td{text-align:left;padding:14px 10px;border-bottom:1px solid var(--line);font-size:13px}th{color:var(--text-3);font-weight:500}td.num{text-align:right;white-space:nowrap}.faint{color:var(--text-3)}.small{font-size:12px}.drill{white-space:nowrap;color:var(--brass-2)}.analysis-head{flex-wrap:wrap}
</style>
