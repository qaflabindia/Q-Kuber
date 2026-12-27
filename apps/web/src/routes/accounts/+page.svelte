<script lang="ts">
  import { inr } from "$lib/currency.svelte";
  import { useT } from "$lib/i18n";
  const tx = useT();
  import { enhance } from "$app/forms";
  import { NATURE_LABEL } from "$lib/format";
  let { data, form } = $props();
  type Nature = "asset" | "liability" | "equity" | "income" | "expense";
  type Account = { account_id:string; name:string; nature:Nature; parent_id:string|null; balance:string; is_group_account?:boolean; is_contra?:boolean;
    subledger_type?:"receivable"|"payable"|null; is_control?:boolean; is_cash_like?:boolean; taxonomy_tag?:string|null };
  let busy = $state(false);
  let accountId = $state(""), name = $state(""), nature = $state<Nature>("asset");
  let type = $state<"group" | "posting">("posting"), parentId = $state(""), subledgerType = $state("");
  let taxonomyTag = $state(""), requireCostCentre = $state(false), requireProfitCentre = $state(false), isContra = $state(false), isCashLike = $state(false);
  let requirementNature = "expense";
  $effect(() => { if (requirementNature !== nature) { requireCostCentre = nature === "expense"; requireProfitCentre = nature === "income"; requirementNature = nature; } });
  const natures: Nature[] = ["asset", "liability", "equity", "income", "expense"];
  const parents = $derived((data.accounts ?? []).filter((a: Account) => a.nature === nature && a.is_group_account));
  const children = $derived.by(() => {
    const map = new Map<string | null, Account[]>();
    for (const a of data.accounts ?? []) {
      const k = a.parent_id ?? null;
      map.set(k, [...(map.get(k) ?? []), a]);
    }
    return map;
  });
  const natural = (a: Account) => (a.nature === "asset" || a.nature === "expense" ? 1n : -1n) * BigInt(a.balance) * (a.is_contra ? -1n : 1n);
  const total = (a: Account, path = new Set<string>()): bigint => {
    if (path.has(a.account_id)) return 0n;
    if (!a.is_group_account) return natural(a);
    const next = new Set(path).add(a.account_id);
    return (children.get(a.account_id) ?? []).reduce((sum, child) => sum + total(child, next), 0n);
  };
  const rows = $derived.by(() => {
    const out: { account: Account; depth: number }[] = [];
    const walk = (parent: string | null, depth: number, path: Set<string>, only?: Nature) => {
      for (const a of children.get(parent) ?? []) {
        if (path.has(a.account_id) || (only && a.nature !== only)) continue;
        out.push({ account: a, depth });
        if (a.is_group_account) walk(a.account_id, depth + 1, new Set(path).add(a.account_id));
      }
    };
    // Top-level accounts once each, grouped by nature in the usual order.
    for (const n of natures) walk(null, 0, new Set(), n);
    return out;
  });
  const submit = () => {
    busy = true;
    return async ({ result, update }: { result: { type: string }; update: (o?: { reset?: boolean }) => Promise<void> }) => {
      busy = false;
      if (result.type === "success") { accountId = ""; name = ""; parentId = ""; taxonomyTag = ""; requireCostCentre = nature === "expense"; requireProfitCentre = nature === "income"; isContra = false; isCashLike = false; subledgerType = ""; }
      await update({ reset: false });
    };
  };
</script>

<svelte:head><title>{tx("Chart of accounts · Q-Kuber")}</title></svelte:head>

<header class="top">
  <div class="eyebrow">Book {data.book} · Master data</div>
  <h1>{tx("Chart of accounts")}</h1>
  <p class="muted">{tx("Create posting accounts and nested reporting groups. Group balances roll up from their child accounts; only posting accounts can receive journal entries.")}</p>
  {#if !data.canAdd}<p class="pill note">{tx("Read-only: your role does not include account.add.")}</p>{/if}
</header>

{#if data.canAdd}
  <section class="panel block">
    <div class="panel-head"><h2>{tx("Create account or reporting group")}</h2></div>
    <div class="panel-body">
      {#if form?.message}<p class="message" class:error={!form?.ok} role={form?.ok ? "status" : "alert"}>{form.message}</p>{/if}
      <form method="POST" action="?/create" class="form" use:enhance={submit}>
        <label>{tx("Record type")}<select name="type" bind:value={type}><option value="posting">{tx("Posting account")}</option><option value="group">{tx("Reporting group / subgroup")}</option></select></label>
        <label>{tx("Account or group id")}<input name="accountId" bind:value={accountId} required maxlength="200" placeholder={tx("AR_DOMESTIC")} /></label>
        <label>{tx("Name")}<input name="name" bind:value={name} required maxlength="200" placeholder={tx("Domestic trade receivables")} /></label>
        <label>{tx("Primary group")}<select name="nature" bind:value={nature}>{#each natures as n}<option value={n}>{NATURE_LABEL[n]}</option>{/each}</select></label>
        <label>{tx("Parent group / subgroup")}<select name="parentId" bind:value={parentId}><option value="">Top level · {NATURE_LABEL[nature]}</option>{#each parents as p}<option value={p.account_id}>{p.name} · {p.account_id}</option>{/each}</select></label>
        {#if type === "posting"}
          <label>{tx("Account role")}<select name="subledgerType" bind:value={subledgerType}><option value="">{tx("General ledger account")}</option><option value="receivable">{tx("Accounts receivable control")}</option><option value="payable">{tx("Accounts payable control")}</option></select></label>
          <label>Statement mapping tag<input name="taxonomyTag" bind:value={taxonomyTag} placeholder={tx("BS.trade_receivables")} /><span class="hint">{tx("Examples: BS.trade_receivables, BS.cash, PL.revenue. Leave blank to inherit from parent.")}</span></label>
          {#if data.centres?.installed["cost-centres"]}<label class="check"><input type="checkbox" name="requireCostCentre" bind:checked={requireCostCentre} /> {tx("Require cost centre on every posting")}</label>{:else}<p class="hint">{tx("Cost centres are not enabled for this book.")}</p>{/if}
          {#if data.centres?.installed["profit-centres"]}<label class="check"><input type="checkbox" name="requireProfitCentre" bind:checked={requireProfitCentre} /> {tx("Require profit centre on every posting")}</label>{:else}<p class="hint">{tx("Profit centres are not enabled for this book.")}</p>{/if}
          <p class="hint span">{tx("Defaults: expenses require a cost centre; income requires a profit centre. Asset and liability accounts can be mapped when relevant, such as business-unit assets or attributed liabilities.")}</p>
          <label class="check"><input type="checkbox" name="isContra" bind:checked={isContra} /> {tx("Contra account · show natural balance as an offset")}</label>
          <label class="check"><input type="checkbox" name="isCashLike" bind:checked={isCashLike} /> {tx("Cash or bank account")}</label>
        {:else}
          <p class="hint span">{tx("Groups are non-posting. Add as many nested reporting subgroups as needed, then create posting accounts under the appropriate subgroup.")}</p>
        {/if}
        <button class="btn primary" disabled={busy}>{busy ? "Saving…" : type === "group" ? "Create group" : "Create account"}</button>
      </form>
    </div>
  </section>
{/if}

<section class="panel">
  <div class="panel-head"><h2>{tx("Account hierarchy")}</h2><span class="faint small">{data.accounts?.length ?? 0} records</span></div>
  <div class="panel-body">
    {#if data.accounts === null}<p class="muted">{tx("Q-Kuber's ledger service isn't reachable right now.")}</p>
    {:else if !data.accounts.length}<p class="muted">{tx("No accounts found for this book.")}</p>
    {:else}
      <div class="table-wrap"><table class="table">
        <thead><tr><th>{tx("Account / group")}</th><th>{tx("Nature")}</th><th>{tx("Classification")}</th><th>{tx("Statement tag")}</th><th class="amount">Balance at {data.asOf ?? "selected date"}</th></tr></thead>
        <tbody>{#each rows as row (row.account.account_id)}
          {@const a = row.account}
          <tr>
            <td><span class="tree" style={`--depth:${row.depth}`}><span class:group={a.is_group_account}>{#if !a.is_group_account}<a href={`/ledger/${encodeURIComponent(a.account_id)}`}>{a.name}</a>{:else}{a.name}{/if}</span><span class="mono faint">{a.account_id}</span></span></td>
            <td>{NATURE_LABEL[a.nature]}</td>
            <td>{#if a.is_group_account}<span class="pill">{tx("Reporting group")}</span>{:else if a.subledger_type === "receivable"}<span class="pill">{tx("AR control · party subledger")}</span>{:else if a.subledger_type === "payable"}<span class="pill">{tx("AP control · party subledger")}</span>{:else if a.is_control}<span class="pill">{tx("Control · party required")}</span>{:else if a.is_contra}<span class="pill">{tx("Contra")}</span>{:else if a.is_cash_like}<span class="pill">{tx("Cash / bank")}</span>{:else}<span class="faint">{tx("Posting account")}</span>{/if}</td>
            <td class="mono">{a.taxonomy_tag ?? "—"}</td>
            <td class="amount">{inr(total(a))}</td>
          </tr>
        {/each}</tbody>
      </table></div>
    {/if}
  </div>
</section>

<style>
  .top{margin-bottom:24px}.top h1{margin:8px 0}.top p{max-width:76ch}.note{height:auto;padding:5px 10px}.block{margin-bottom:24px}.form{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:16px;align-items:end}.form label{display:flex;flex-direction:column;gap:6px;font-size:13px;color:var(--text-2)}.form input,.form select{width:100%}.form .check{flex-direction:row;align-items:center}.check input{width:auto}.hint{font-size:11.5px;color:var(--text-3)}.span{grid-column:1/-1}.message{margin:0;color:var(--text-2)}.error{color:var(--clay)}.small{font-size:12px}.table-wrap{overflow:auto}.table{width:100%;border-collapse:collapse}.table th,.table td{text-align:left;padding:10px 8px;border-bottom:1px solid var(--line)}.table th{font-size:11px;color:var(--text-3);font-weight:600}.tree{display:flex;flex-direction:column;padding-left:calc(var(--depth) * 20px)}.group{font-weight:650}.mono{font:12px ui-monospace,"SF Mono",Menlo,monospace}.amount{text-align:right!important;white-space:nowrap;font-variant-numeric:tabular-nums}.pill{display:inline-block;padding:3px 7px;border-radius:10px;background:var(--ink-3);font-size:11px;color:var(--text-2)}
  @media(max-width:640px){.table th,.table td{padding:8px 6px}.panel-head{align-items:flex-start}}
</style>
