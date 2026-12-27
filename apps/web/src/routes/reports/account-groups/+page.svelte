<script lang="ts">
  import { inr } from "$lib/currency.svelte";
  import { useT } from "$lib/i18n";
  const t = useT();
  import { date, NATURE_LABEL } from "$lib/format";
  let { data } = $props();
  type Row = { account_id:string; name:string; nature:string; parent_id:string|null; balance:string; is_group_account?:boolean; is_contra?:boolean;
    is_control?:boolean; is_cash_like?:boolean; subledger_type?:string|null; taxonomy_tag?:string|null };
  const natures = ["asset", "liability", "equity", "income", "expense"];
  const children = $derived.by(() => {
    const map = new Map<string|null, Row[]>();
    for (const row of data.accounts as Row[]) map.set(row.parent_id, [...(map.get(row.parent_id) ?? []), row]);
    return map;
  });
  const natural = (a: Row) => (a.nature === "asset" || a.nature === "expense" ? 1n : -1n) * BigInt(a.balance) * (a.is_contra ? -1n : 1n);
  const total = (a: Row, path = new Set<string>()): bigint => {
    if (path.has(a.account_id)) return 0n;
    if (!a.is_group_account) return natural(a);
    const next = new Set(path).add(a.account_id);
    return (children.get(a.account_id) ?? []).reduce((sum, child) => sum + total(child, next), 0n);
  };
  const rows = $derived.by(() => {
    const out: {account:Row; depth:number}[] = [];
    const walk = (parent:string|null, depth:number, path:Set<string>, only?:string) => {
      for (const a of children.get(parent) ?? []) {
        if (path.has(a.account_id) || (only && a.nature !== only)) continue;
        out.push({account:a,depth});
        if (a.is_group_account) walk(a.account_id,depth+1,new Set(path).add(a.account_id));
      }
    };
    // Top-level accounts once each, grouped by nature in the usual order.
    for (const n of natures) walk(null,0,new Set(),n);
    return out;
  });
</script>

<svelte:head><title>{t("Account group report · Q-Kuber")}</title></svelte:head>
<header class="top">
  <div><div class="eyebrow">Reports · Book {data.book}</div><h1>{t("Account group report")}</h1>
    <p class="muted">{data.basis === "balance" ? `Balances as of ${date(data.to)}` : `${date(data.from)} – ${date(data.to)} activity`} · amounts roll up through every subgroup.</p>
  </div>
</header>

<form class="filters" method="GET">
  <label>{t("View")}<select name="basis" value={data.basis}><option value="movement">{t("Period movement")}</option><option value="balance">{t("Closing balance")}</option></select></label>
  <label>{t("From")}<input type="date" name="from" value={data.from} /></label>
  <label>{t("To / as of")}<input type="date" name="to" value={data.to} /></label>
  <button class="btn primary">{t("Run report")}</button>
</form>

<section class="panel">
  <div class="panel-head"><h2>{data.basis === "balance" ? "Closing balances" : "Period movement"}</h2><span class="faint small">{t("Nested group totals · INR")}</span></div>
  <div class="panel-body table-wrap">
    {#if !rows.length}<p class="muted">No accounts in this book. Create accounts and reporting groups in <a href="/accounts">{t("Chart of accounts")}</a>.</p>
    {:else}
      <table class="table"><thead><tr><th>{t("Account / group")}</th><th>{t("Nature")}</th><th>{t("Account classification")}</th><th>{t("Statement mapping")}</th><th class="amount">{data.basis === "balance" ? "Balance" : "Movement"}</th></tr></thead>
        <tbody>{#each rows as row (row.account.account_id)}
          {@const a = row.account}
          <tr>
            <td><span class="tree" style={`--depth:${row.depth}`}><span class:group={a.is_group_account}>{#if !a.is_group_account}<a href={`/ledger/${encodeURIComponent(a.account_id)}?from=${data.from}&to=${data.to}`}>{a.name}</a>{:else}{a.name}{/if}</span><span class="mono faint">{a.account_id}</span></span></td>
            <td>{NATURE_LABEL[a.nature] ?? a.nature}</td>
            <td>{#if a.is_group_account}<span class="pill">{t("Reporting group")}</span>{:else if a.subledger_type === "receivable"}<span class="pill">{t("AR control")}</span>{:else if a.subledger_type === "payable"}<span class="pill">{t("AP control")}</span>{:else if a.is_control}<span class="pill">{t("Control")}</span>{:else if a.is_contra}<span class="pill">{t("Contra")}</span>{:else if a.is_cash_like}<span class="pill">{t("Cash / bank")}</span>{:else}<span class="faint">{t("Posting account")}</span>{/if}</td>
            <td class="mono">{a.taxonomy_tag ?? "—"}</td><td class="amount">{inr(total(a))}</td>
          </tr>
        {/each}</tbody>
      </table>
    {/if}
  </div>
</section>

<style>
  .top{margin-bottom:22px}.top h1{margin:8px 0}.filters{display:flex;align-items:end;gap:14px;flex-wrap:wrap;margin-bottom:18px}.filters label{display:grid;gap:6px;font-size:12px;color:var(--text-2)}.filters input,.filters select{min-width:155px}.table-wrap{overflow:auto}.table{width:100%;border-collapse:collapse}.table th,.table td{text-align:left;padding:10px 8px;border-bottom:1px solid var(--line)}.table th{font-size:11px;color:var(--text-3);font-weight:600}.amount{text-align:right!important;white-space:nowrap;font-variant-numeric:tabular-nums}.tree{display:flex;flex-direction:column;padding-left:calc(var(--depth)*20px)}.group{font-weight:650}.mono{font:12px ui-monospace,"SF Mono",Menlo,monospace}.pill{display:inline-block;padding:3px 7px;border-radius:10px;background:var(--ink-3);font-size:11px;color:var(--text-2)}.small{font-size:12px}@media(max-width:640px){.filters{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr)}.filters label:first-child{grid-column:1/-1}}
</style>
