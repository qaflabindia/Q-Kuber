<script lang="ts">
  import { inr } from "$lib/currency.svelte";
  import { useT } from "$lib/i18n";
  const tx = useT();
  import { enhance } from "$app/forms";
  import { invalidateAll } from "$app/navigation";
  import { QUEUE_LABEL } from "$lib/review-queues";
  import { REASONS } from "$lib/reasons";
  import { date, humanReason, levelLabel, prettyNarration } from "$lib/format";
  import AccountSelect from "$lib/components/AccountSelect.svelte";
  import Icon from "$lib/components/Icon.svelte";
  import SignPrompt from "$lib/components/SignPrompt.svelte";
  import { Signer, signedSubmit } from "$lib/sign.svelte";

  let { data, form } = $props();

  let focused = $state(0);
  let choice = $state<Record<string, string>>({});
  let rejecting = $state<string | null>(null);
  let busy = $state<string | null>(null);
  let retrying = $state(false);
  async function retry() { retrying = true; try { await invalidateAll(); } finally { retrying = false; } }

  // Seed each card with Q-Kuber's suggestion before the DOM renders; a <select> bound to an undefined
  // value would otherwise silently adopt its first option (which once approved a ₹75,000 unknown payee).
  $effect.pre(() => {
    for (const d of data.drafts) if (!(d.draft_id in choice)) choice[d.draft_id] = d.proposal.accountId;
  });

  const cards: HTMLElement[] = [];
  function onKey(e: KeyboardEvent) {
    const t = e.target as HTMLElement;
    if (["INPUT", "SELECT", "TEXTAREA"].includes(t.tagName) || e.metaKey || e.ctrlKey) return;
    const n = data.drafts.length;
    if (!n) return;
    if (e.key === "j" || e.key === "ArrowDown") { focused = Math.min(n - 1, focused + 1); cards[focused]?.focus(); e.preventDefault(); }
    if (e.key === "k" || e.key === "ArrowUp") { focused = Math.max(0, focused - 1); cards[focused]?.focus(); e.preventDefault(); }
    if (e.key === "a" && choice[data.drafts[focused]?.draft_id ?? ""] !== "SUSPENSE") { (cards[focused]?.querySelector("form.approve button") as HTMLButtonElement | null)?.click(); }
    if (e.key === "r") { rejecting = data.drafts[focused]?.draft_id ?? null; e.preventDefault(); }
  }
  const pct = (c: number) => `${Math.round(c * 100)}% sure`;
  const act = (id: string) => () => { busy = id; return async ({ update }: { update: () => Promise<void> }) => { busy = null; rejecting = null; await update(); }; };
  const controlAccounts = $derived(new Set(data.accounts.filter((a) => a.is_control).map((a) => a.account_id)));
  const totalToReview = $derived(data.drafts.length + data.documentDrafts.length);
  const accountName = (id: string) => data.accounts.find((a) => a.account_id === id)?.name ?? id;
  // Party chosen (or not yet) for each control-account line, per document draft: `${draftId}:${lineIndex}`.
  let docParty = $state<Record<string, string>>({});
  // Approving above the approval limit is signed with a passkey, after the summary of exactly what it posts is shown.
  const signer = new Signer();
  const approveSubmit = (id: string) => signedSubmit(signer, (f) => ({ action: "draft.approve", draftId: id, accountId: String(f.get("accountId") ?? "") || undefined }),
    () => { busy = id; }, async ({ update }) => { busy = null; rejecting = null; await update(); });
</script>

<svelte:window onkeydown={onKey} />
<svelte:head><title>{tx("Review · Q-Kuber")}</title></svelte:head>

<header class="top">
  <div>
    <div class="eyebrow">{tx("Review")}</div>
    <h1>{totalToReview ? `${totalToReview} ${totalToReview === 1 ? "entry" : "entries"} to look at` : data.failed.length ? "Couldn't load the review queue" : "All clear"}</h1>
    <p class="muted">{tx("Q-Kuber drafted these but wasn't allowed, or wasn't sure enough, to post them on its own. Your answers teach it.")}</p>
  </div>
  {#if data.drafts.length}
    <div class="keys faint"><span class="kbd">J</span><span class="kbd">K</span> move · <span class="kbd">A</span> approve · <span class="kbd">R</span> reject</div>
  {/if}
</header>

{#if data.failed.length}
  <div class="panel queue-failed" role="alert">
    <Icon name="alert" size={22} />
    <div>
      <h2>{data.failed.length === 2 ? "Neither queue could be loaded" : `${QUEUE_LABEL[data.failed[0]!]} couldn't be loaded`}</h2>
      <p class="muted">
        Q-Kuber's ledger service didn't answer for: {data.failed.map((q) => QUEUE_LABEL[q]).join(" and ")}.
        {#if totalToReview}{tx("What did load is shown below.")}{/if} Entries may still be waiting there.
      </p>
    </div>
    <button type="button" class="btn" onclick={retry} disabled={retrying}>{retrying ? "Retrying…" : "Retry"}</button>
  </div>
{/if}

{#if data.documentDrafts.length}
  <section class="docs">
    <div class="section-eyebrow">{tx("Scanned documents")}</div>
    <div class="list">
      {#each data.documentDrafts as dd (dd.draftId)}
        {@const x = dd.extraction}
        {@const failed = dd.checks.filter((c) => !c.ok)}
        {@const blocked = failed.some((c) => c.blocking)}
        <article class="card panel doc-card">
          <div class="meta">
            <span class="faint num">{x.docDate ? date(x.docDate) : "no date read"}</span>
            <span class="pill {blocked ? 'clay' : 'brass'}"><span class="dot"></span>{blocked ? "Needs attention" : "Ready to review"}</span>
            <span class="faint small">{pct(dd.overallConfidence)}</span>
          </div>
          <div class="main-row">
            <div class="what">
              <h2>{x.vendor?.name ?? "Vendor not read"}{x.docNumber ? ` · ${x.docNumber}` : ""}</h2>
              <div class="faint small">{x.vendor?.gstin ?? "No GSTIN read"} · {x.documentType.replaceAll("_", " ")} · channel: {dd.proposal.voucherType}</div>
              <div class="faint small">{x.reference ?? x.challanNumber ?? x.chequeNumber ?? x.docNumber ?? "No reference read"}{x.paymentMethod ? ` · ${x.paymentMethod}` : ""}{x.direction ? ` · ${x.direction === "in" ? "money in" : "money out"}` : ""}</div>
            </div>
            <div class="doc-thumb">
              <a href="/documents/{dd.docId}/original" target="_blank" rel="noopener">
                <img src="/documents/{dd.docId}/original" alt={tx("Scanned document")} onerror={(e) => ((e.currentTarget as HTMLImageElement).style.display = "none")} />
                <span class="faint small">{tx("Open original")} <Icon name="arrowRight" size={12} /></span>
              </a>
            </div>
          </div>

          <div class="why">
            {#each failed as c}<p class:block={c.blocking}><Icon name="alert" size={15} /> {c.label}{c.detail ? ` — ${c.detail}` : ""}</p>{/each}
          </div>

          <div class="scroll"><table class="table mini">
            <thead><tr><th>{tx("Account")}</th><th>{tx("Party")}</th><th class="r">{tx("Debit")}</th><th class="r">{tx("Credit")}</th></tr></thead>
            <tbody>
              {#each dd.proposal.lines as l, i}
                {@const dr = BigInt(l.amount) > 0n}
                <tr>
                  <td>{accountName(l.accountId)}</td>
                  <td>
                    {#if controlAccounts.has(l.accountId)}
                      <select aria-label="Party, line {i + 1}" value={docParty[`${dd.draftId}:${i}`] ?? ""}
                        onchange={(e) => (docParty[`${dd.draftId}:${i}`] = e.currentTarget.value)}>
                        <option value="">{data.parties.length ? "Choose party…" : "No parties registered"}</option>
                        {#each data.parties as p}<option value={p.partyId} disabled={p.hold}>{p.name}{p.hold ? " (payment hold)" : ""}</option>{/each}
                      </select>
                    {:else}<span class="muted">—</span>{/if}
                  </td>
                  <td class="r num">{dr ? inr(l.amount) : ""}</td>
                  <td class="r num">{dr ? "" : inr((-BigInt(l.amount)).toString())}</td>
                </tr>
              {/each}
            </tbody>
          </table></div>
          {#if controlAccounts.has("CREDITORS") && dd.proposal.lines.some((l) => l.accountId === "CREDITORS") && !data.parties.length}
            <p class="faint small">No parties registered yet — <a href="/parties">{tx("add the vendor")}</a> before approving.</p>
          {/if}

          <div class="controls">
            <form method="POST" action="?/rejectDocument" class="reject" use:enhance={act(dd.draftId)}>
              <input type="hidden" name="id" value={dd.draftId} />
              <input name="reason" placeholder={tx("Why? e.g. not a bill, duplicate")} aria-label={tx("Reason for rejecting")} />
              <button class="btn quiet" disabled={busy === dd.draftId}>{tx("Reject")}</button>
            </form>
            <form method="POST" action="?/approveDocument" class="approve" use:enhance={act(dd.draftId)}>
              <input type="hidden" name="id" value={dd.draftId} />
              {#each dd.proposal.lines as l, i}
                {#if controlAccounts.has(l.accountId)}<input type="hidden" name="party-{i}" value={docParty[`${dd.draftId}:${i}`] ?? ""} />{/if}
              {/each}
              <button class="btn primary" disabled={busy === dd.draftId || blocked ||
                dd.proposal.lines.some((l, i) => controlAccounts.has(l.accountId) && !docParty[`${dd.draftId}:${i}`])}>
                <Icon name="check" size={15} /> {tx("Approve and post")}
              </button>
            </form>
          </div>
          {#if form?.id === dd.draftId && form?.message}<p class="error small" role="alert">{form.message}</p>{/if}
        </article>
      {/each}
    </div>
  </section>
{/if}

{#if !data.drafts.length && !data.documentDrafts.length && !data.failed.length}
  <div class="panel done">
    <Icon name="check" size={28} />
    <div>
      <h2>{tx("Nothing needs you.")}</h2>
      <p class="muted">{tx("New entries appear here when a statement arrives and Q-Kuber needs your judgement.")}</p>
    </div>
  </div>
{/if}

<div class="list">
  {#each data.drafts as d, i (d.draft_id)}
    {@const p = prettyNarration(d.proposal.narration)}
    {@const unknown = d.proposal.accountId === "SUSPENSE"}
    <article class="card panel" id={d.draft_id} tabindex="-1" bind:this={cards[i]} class:focused={focused === i}
      onfocusin={() => (focused = i)} aria-label={p.title}>
      <div class="meta">
        <span class="faint num">{date(d.proposal.txnDate)}</span>
        {#if d.status === "rejected_by_gl"}<span class="pill clay"><span class="dot"></span>Not posted</span>
        {:else if d.status === "awaiting_approval"}<span class="pill clay"><span class="dot"></span>Needs approval</span>
        {:else}<span class="pill brass"><span class="dot"></span>{levelLabel(d.decision.level)}</span>{/if}
        {#if d.proposal.provisional}<span class="pill">{tx("Awaiting statement")}</span>{/if}
      </div>

      <div class="main-row">
        <div class="what">
          <h2>{p.title}</h2>
          <div class="faint small">{p.detail}</div>
        </div>
        <div class="amt num" class:in={d.proposal.direction === "in"}>
          {d.proposal.direction === "in" ? "+" : "−"}{inr(d.proposal.amount).replace("−", "")}
        </div>
      </div>

      <div class="why">
        {#if d.gl_rejection}<p><Icon name="alert" size={15} /> The ledger refused this entry: {d.gl_rejection}</p>{/if}
        {#if unknown}
          <p><Icon name="alert" size={15} /> {tx("Q-Kuber hasn't seen this counterparty before and found no rule for it.")}</p>
        {:else}
          <p><span class="faint">{tx("Suggests")}</span> <strong>{data.accounts.find((a) => a.account_id === d.proposal.accountId)?.name ?? d.proposal.accountId}</strong>
            <span class="faint">· {pct(d.proposal.confidence)} · {d.proposal.classifiedBy}</span></p>
        {/if}
        {#each [...new Set(d.decision.reasons.map(humanReason))] as r}<p class="faint small reason">{r}</p>{/each}
      </div>

      <div class="controls">
        <form method="POST" action="?/approve" class="approve" use:enhance={approveSubmit(d.draft_id)}>
          <input type="hidden" name="id" value={d.draft_id} />
          <div class="field grow">
            <label for="acc-{d.draft_id}">{tx("Record as")}</label>
            <AccountSelect id="acc-{d.draft_id}" accounts={data.accounts} bind:value={choice[d.draft_id]!} direction={d.proposal.direction} />
          </div>
          {#if choice[d.draft_id] !== d.proposal.accountId}
            <select name="code" aria-label={tx("Why change it")} class="reason">{#each REASONS as [code, label]}<option value={code} selected={code === "wrong_account"}>{label}</option>{/each}</select>
          {/if}
          <button class="btn primary" disabled={busy === d.draft_id || choice[d.draft_id] === "SUSPENSE"}>
            <Icon name="check" size={15} /> {choice[d.draft_id] !== d.proposal.accountId ? "Approve as changed" : "Approve"}
          </button>
        </form>
        {#if rejecting === d.draft_id}
          <form method="POST" action="?/reject" class="reject" use:enhance={act(d.draft_id)}>
            <input type="hidden" name="id" value={d.draft_id} />
            <select name="code" aria-label={tx("Reason code")} class="reason">{#each REASONS as [code, label]}<option value={code} selected={code === "duplicate"}>{label}</option>{/each}</select>
            <input name="reason" placeholder={tx("Why? e.g. duplicate, not mine")} aria-label={tx("Reason for rejecting")} />
            <button class="btn">{tx("Reject")}</button>
            <button type="button" class="btn quiet" onclick={() => (rejecting = null)}>{tx("Cancel")}</button>
          </form>
        {:else}
          <button class="btn quiet" onclick={() => (rejecting = d.draft_id)}>{tx("Not a transaction")}</button>
        {/if}
      </div>
      {#if busy === d.draft_id}<SignPrompt {signer} />{/if}
      {#if busy === d.draft_id && signer.message}<p class="error small" role="status">{signer.message}</p>{/if}
      {#if form?.id === d.draft_id && form?.message}<p class="error small" role="alert">{form.message}</p>{/if}
    </article>
  {/each}
</div>

<style>
  .top { display: flex; justify-content: space-between; align-items: flex-end; gap: 24px; margin-bottom: 28px; }
  .top h1 { margin: 8px 0 8px; }
  .top p { margin: 0; max-width: 62ch; }
  .keys { display: flex; gap: 6px; align-items: center; font-size: 12.5px; white-space: nowrap; }
  .list { display: grid; gap: 14px; }
  .card { padding: 22px 24px; display: grid; gap: 16px; transition: border-color 0.15s var(--ease); outline: none; }
  .card.focused { border-color: rgb(var(--brass-rgb) / 0.45); }
  .meta { display: flex; gap: 10px; align-items: center; font-size: 13px; }
  .main-row { display: flex; justify-content: space-between; gap: 24px; align-items: flex-start; }
  .what h2 { font-size: 26px; }
  .amt { font-family: var(--serif); font-size: 30px; white-space: nowrap; font-variation-settings: "opsz" 48; }
  .amt.in { color: var(--sage); }
  .why { border-left: 2px solid var(--line); padding-left: 14px; display: grid; gap: 2px; }
  .why p { margin: 0; display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
  .why :global(svg) { color: var(--clay); }
  .reason::before { content: "·"; margin-right: 2px; }
  .small { font-size: 12.5px; }
  .controls { display: flex; gap: 12px; align-items: flex-end; flex-wrap: wrap; }
  .approve { display: flex; gap: 10px; align-items: flex-end; flex: 1; min-width: 320px; }
  .grow { flex: 1; max-width: 360px; }
  .reject { display: flex; gap: 8px; align-items: center; }
  .reject input { width: 260px; }
  .done { display: flex; gap: 18px; align-items: center; padding: 28px; }
  .queue-failed { display: flex; gap: 14px; align-items: center; padding: 18px 22px; margin-bottom: 16px; border-left: 3px solid var(--clay); }
  .queue-failed > div { flex: 1; }
  .queue-failed h2 { font-size: 1rem; margin: 0 0 4px; }
  .queue-failed p { margin: 0; }
  .done :global(svg) { color: var(--sage); }
  .done p { margin: 4px 0 0; }
  .error { color: var(--clay); margin: 0; }

  .docs { margin-bottom: 28px; }
  .section-eyebrow { font-size: 11px; letter-spacing: 0.14em; text-transform: uppercase; color: var(--text-3); font-weight: 600; margin-bottom: 10px; }
  .why p.block { color: var(--clay); }
  .doc-thumb { flex: none; text-align: right; }
  .doc-thumb img { max-width: 96px; max-height: 96px; border-radius: 8px; border: 1px solid var(--line-soft); display: block; margin-bottom: 4px; object-fit: cover; }
  .doc-thumb a { color: var(--text-2); text-decoration: none; display: inline-flex; align-items: center; gap: 4px; }
  .doc-thumb a:hover { color: var(--brass-2); }
  .scroll { overflow-x: auto; }
  .table th { text-align: left; }
</style>
