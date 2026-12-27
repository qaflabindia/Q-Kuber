<script lang="ts">
  import { forBook, inr, money } from "$lib/currency.svelte";
  import { useT } from "$lib/i18n";
  const tx = useT();
  import { enhance } from "$app/forms";
  import { date } from "$lib/format";
  import type { OpenItemView, PartyLedgerView, PaymentBatchView, Plan, SubledgerView } from "$lib/server/api";
  import { voucherLabel } from "$lib/voucher";
  import Icon from "./Icon.svelte";
  import PlanCard from "./PlanCard.svelte";

  type Data = { side: "payable" | "receivable"; asOf: string; party: string; view: SubledgerView | null; parties: { id: string; name: string }[];
    batches: PaymentBatchView[]; banks: { id: string; name: string }[]; ledger: PartyLedgerView | null; ledgerFrom: string; today: string; me: string | null };
  type Form = { plan?: Plan; done?: string; message?: string; file?: { filename: string; file: string; exportNo: number; reExport: boolean; fileHash: string } } | null;
  let { data, form }: { data: Data; form: Form } = $props();

  const payable = $derived(data.side === "payable");
  const v = $derived(data.view);
  const BUCKETS = ["not_due", "1-30", "31-60", "61-90", "91-180", "180+"];
  const LABEL: Record<string, string> = { not_due: "Not due", "1-30": "1–30", "31-60": "31–60", "61-90": "61–90", "91-180": "91–180", "180+": "Over 180" };
  let busy = $state(false);
  let open = $state<string | null>(null);   // the item whose action panel is open
  const submit = () => { busy = true; return async ({ update }: { update: (o?: { reset?: boolean }) => Promise<void> }) => { busy = false; open = null; await update({ reset: false }); }; };
  const partyNames = $derived(new Map(data.parties.map((p) => [p.id, p.name])));
  const name = (id: string) => partyNames.get(id) ?? id;
  const ledgerHref = (party: string, offset = 0) => `?${new URLSearchParams({
    party, asOf: data.asOf, ledgerFrom: data.ledgerFrom, ...(offset ? { ledgerOffset: String(offset) } : {}),
  })}#party-ledger`;
  const drCr = (amount: string, currency: string) => {
    const n = BigInt(amount);
    return money(n < 0n ? -n : n, currency) + (n < 0n ? " Cr" : n > 0n ? " Dr" : "");
  };
  const partyItems = $derived((v?.items ?? []).filter((i) => !data.party || i.partyId === data.party));
  const heldCash = $derived((v?.unapplied ?? []).filter((u) => u.held && (!data.party || u.partyId === data.party)));
  const download = (f: NonNullable<Form>["file"]) => (f ? `data:text/csv;charset=utf-8,${encodeURIComponent(f.file)}` : "");
  const status = (i: OpenItemView) => (i.status === "partly_settled" ? "part paid" : "open");
  // FIN-AP-05: where a batch stands on the way from approval to settlement.
  const STEPS = ["approved", "submitted", "acknowledged", "settled"] as const;
  const STEP_LABEL: Record<(typeof STEPS)[number], string> = { approved: "Approved", submitted: "Sent to bank", acknowledged: "Bank accepted", settled: "Settled from statement" };
  const stepAt = (b: PaymentBatchView) => (b.status === "unknown" ? 1 : b.status === "rejected" || b.status === "voided" ? -1 : b.status === "settled" ? 4 : STEPS.indexOf(b.status as (typeof STEPS)[number]));
</script>

<header class="top">
  <div class="eyebrow">{payable ? "Payables" : "Receivables"}</div>
  <h1>{payable ? "Supplier bills and payments" : "Customer invoices and collections"}</h1>
  <p class="muted">{payable
    ? "Every bill from the ledger with what is still open, aged by due date. Disputes and payment holds never hide a balance. Payments go out in batches a second person approves."
    : "Every invoice from the ledger with what is still open, aged by due date. A short receipt clears an invoice only with a supported difference; unexplained cash is held for investigation."}</p>
</header>

<form method="GET" class="filters panel pad">
  <div class="field"><label for="f-asof">{tx("As of")}</label><input id="f-asof" type="date" name="asOf" value={data.asOf} /></div>
  <div class="field"><label for="f-party">{payable ? "Supplier" : "Customer"}</label>
    <select id="f-party" name="party"><option value="">{tx("All")}</option>{#each data.parties as p (p.id)}<option value={p.id} selected={p.id === data.party}>{p.name}</option>{/each}</select></div>
  {#if data.party}
    <div class="field"><label for="f-ledger-from">{tx("Ledger from")}</label><input id="f-ledger-from" type="date" name="ledgerFrom" value={data.ledgerFrom} /></div>
  {/if}
  <button class="btn quiet">{tx("Show")}</button>
</form>

<section class="panel pad" id="party-ledger" aria-labelledby="party-ledger-title">
  <h2 id="party-ledger-title">{payable ? "Supplier" : "Customer"} ledger{data.party ? ` · ${name(data.party)}` : ""}</h2>
  {#if !data.party}
    <p class="muted">Choose a {payable ? "supplier" : "customer"} above to see their posted transactions and running balance.</p>
  {:else if data.ledgerFrom > data.asOf}
    <p class="error" role="alert">{tx("Choose a ledger start on or before the as-of date.")}</p>
  {:else if !data.ledger}
    <p class="error" role="alert">{tx("The party ledger could not be loaded.")}</p>
  {:else}
    {@const ledger = data.ledger}
    <p class="muted">{date(ledger.from)} – {date(ledger.to)} · {ledger.currency}</p>
    <div class="scroll"><table class="table">
      <thead><tr><th>{tx("Date")}</th><th>{tx("Transaction")}</th><th>{tx("Control account")}</th><th class="r">{tx("Debit")}</th><th class="r">{tx("Credit")}</th><th class="r">{tx("Balance")}</th></tr></thead>
      <tbody>
        {#if ledger.offset === 0}<tr><th colspan="5" scope="row">{tx("Opening balance")}</th><td class="r num">{drCr(ledger.opening, ledger.currency)}</td></tr>{/if}
        {#each ledger.rows as entry (`${entry.journalId}:${entry.lineNo}`)}
          <tr>
            <td class="num">{date(entry.date)}</td>
            <td><a href="/journals?period=day&on={entry.date}&focus={encodeURIComponent(entry.journalId)}">{entry.docNo ?? entry.narration}</a>
              <div class="faint small">{voucherLabel(entry.voucherType)}{entry.docNo ? ` · ${entry.narration}` : ""}</div>
            </td>
            <td>{entry.accountName}</td>
            <td class="r num">{entry.debit === "0" ? "" : money(entry.debit, ledger.currency)}</td>
            <td class="r num">{entry.credit === "0" ? "" : money(entry.credit, ledger.currency)}</td>
            <td class="r num">{drCr(entry.balance, ledger.currency)}</td>
          </tr>
        {:else}<tr><td colspan="6" class="muted">{tx("No postings on this page.")}</td></tr>{/each}
      </tbody>
      <tfoot><tr><th colspan="3" scope="row">{tx("Period totals and closing balance")}</th><td class="r num">{money(ledger.debits, ledger.currency)}</td>
        <td class="r num">{money(ledger.credits, ledger.currency)}</td><td class="r num strong">{drCr(ledger.closing, ledger.currency)}</td></tr></tfoot>
    </table></div>
    {#if ledger.previous !== null || ledger.next !== null}
      <nav class="mini" aria-label={tx("Party ledger pages")}>
        {#if ledger.previous !== null}<a href={ledgerHref(data.party, ledger.previous)}>{tx("Previous")}</a>{/if}
        {#if ledger.next !== null}<a href={ledgerHref(data.party, ledger.next)}>{tx("Next")}</a>{/if}
      </nav>
    {/if}
  {/if}
</section>

{#if form?.message}<p class="error" role="alert"><Icon name="alert" size={15} /> {form.message}</p>{/if}
{#if form?.done}<p class="ok" role="status"><Icon name="check" size={15} /> {form.done}</p>{/if}
{#if form?.plan}<div class="plan"><PlanCard plan={form.plan} /></div>{/if}

{#if !v}
  <div class="panel pad"><p class="error"><Icon name="alert" size={15} /> The {payable ? "payables" : "receivables"} could not be loaded.</p></div>
{:else}
  <section class="panel pad">
    <h2>Ageing at {date(v.asOf)}</h2>
    <div class="scroll"><table class="table">
      <thead><tr><th>{payable ? "Supplier" : "Customer"}</th>{#each BUCKETS as b}<th class="r">{LABEL[b]}</th>{/each}<th class="r">{tx("Total")}</th><th class="r">{tx("Disputed")}</th><th class="r">{tx("Held")}</th><th class="r">{payable ? "Advances" : "Unapplied"}</th></tr></thead>
      <tbody>
        {#each v.ageing.rows as r (r.partyId)}
          <tr><td><a href={ledgerHref(r.partyId)}>{name(r.partyId)}</a></td>{#each BUCKETS as b}<td class="r num">{BigInt(r.buckets[b] ?? "0") ? inr(r.buckets[b]!) : ""}</td>{/each}
            <td class="r num strong">{inr(r.total)}</td><td class="r num">{BigInt(r.disputed) ? inr(r.disputed) : ""}</td><td class="r num">{BigInt(r.held) ? inr(r.held) : ""}</td><td class="r num">{BigInt(r.unapplied) ? inr(r.unapplied) : ""}</td></tr>
        {:else}<tr><td colspan="11" class="faint">{tx("Nothing open.")}</td></tr>{/each}
      </tbody>
      {#if v.ageing.rows.length}<tfoot><tr><th>{tx("Total")}</th>{#each BUCKETS as b}<th class="r num">{inr(v.ageing.totals.buckets[b] ?? "0")}</th>{/each}<th class="r num">{inr(v.ageing.totals.total)}</th>
        <th class="r num">{inr(v.ageing.totals.disputed)}</th><th class="r num">{inr(v.ageing.totals.held)}</th><th class="r num">{inr(v.ageing.totals.unapplied)}</th></tr></tfoot>{/if}
    </table></div>
  </section>

  <section class="panel pad">
    <h2>Open {payable ? "bills" : "invoices"}{data.party ? ` of ${name(data.party)}` : ""}</h2>
    <div class="scroll"><table class="table">
      <thead><tr><th>{tx("Document")}</th><th>{payable ? "Supplier" : "Customer"}</th><th>{tx("Date")}</th><th>{tx("Due")}</th><th class="r">{tx("Amount")}</th><th class="r">{tx("Open")}</th><th>{tx("Status")}</th><th></th></tr></thead>
      <tbody>
        {#each partyItems as i (i.itemId)}
          <tr class:late={i.daysOverdue > 0}>
            <td>{i.docNo ?? i.narration}{#if i.tax.length}<div class="faint small">tax {i.tax.map((t) => `${t.name} ${inr(t.amount)}`).join(", ")}</div>{/if}</td>
            <td>{i.partyName ?? i.partyId}{#if i.msme} <span class="tag">{tx("MSME")}</span>{/if}</td>
            <td class="num">{date(i.date)}</td><td class="num">{date(i.dueDate)}{#if i.daysOverdue > 0}<div class="faint small">{i.daysOverdue} days over</div>{/if}</td>
            <td class="r num">{inr(i.inrAmount)}</td><td class="r num strong">{inr(i.inrOpen)}</td>
            <td>{status(i)}{#if BigInt(i.disputed)} <span class="tag bad">disputed {inr(i.disputed)}</span>{/if}{#if i.held} <span class="tag bad">{tx("payment hold")}</span>{/if}
              {#if BigInt(i.reserved)} <span class="tag">in a batch {inr(i.reserved)}</span>{/if}{#if i.remindersFrozen} <span class="tag">{tx("reminders frozen")}</span>{/if}</td>
            <td><button type="button" class="btn quiet sm" onclick={() => (open = open === i.itemId ? null : i.itemId)} aria-expanded={open === i.itemId}>{tx("Actions")}</button></td>
          </tr>
          {#if open === i.itemId}
            <tr class="drawer"><td colspan="8">
              <div class="acts">
                <form method="POST" action="?/dispute" use:enhance={submit} class="mini">
                  <input type="hidden" name="itemId" value={i.itemId} />
                  <input name="amount" placeholder={forBook(tx("Amount (₹, empty = all)"))} inputmode="decimal" aria-label={tx("Disputed amount")} />
                  <input name="reason" required minlength="3" placeholder={tx("Why it is disputed")} aria-label={tx("Reason")} />
                  <button class="btn quiet sm" disabled={busy}>{tx("Dispute")}</button>
                </form>
                <form method="POST" action="?/note" use:enhance={submit} class="mini">
                  <input type="hidden" name="itemId" value={i.itemId} /><input type="hidden" name="partyId" value={i.partyId} />
                  <select name="kind" aria-label={tx("Kind")}>{#if !payable}<option value="reminder">{tx("Reminder sent")}</option><option value="promise">{tx("Promise to pay")}</option>{/if}<option value="action">{tx("Note")}</option>
                    <option value="freeze_reminders">{tx("Freeze reminders")}</option><option value="unfreeze_reminders">{tx("Unfreeze reminders")}</option></select>
                  <input name="note" required minlength="3" placeholder={tx("What happened")} aria-label={tx("Note")} />
                  {#if !payable}<input name="amount" placeholder={forBook(tx("₹ promised"))} inputmode="decimal" aria-label={tx("Promised amount")} /><input name="promisedFor" type="date" aria-label={tx("Promised for")} />{/if}
                  <button class="btn quiet sm" disabled={busy}>{tx("Record")}</button>
                </form>
                {#if !payable}
                  <form method="POST" action="?/writeoff" use:enhance={submit} class="mini">
                    <input type="hidden" name="itemId" value={i.itemId} />
                    <select name="kind" aria-label={tx("Write-off kind")}><option value="write_off">{tx("Write off")}</option><option value="waiver">{tx("Waive")}</option></select>
                    <input name="amount" placeholder={forBook(tx("₹ (empty = all open)"))} inputmode="decimal" aria-label={tx("Amount")} />
                    <input name="reason" required minlength="5" placeholder={tx("Reason")} aria-label={tx("Reason")} />
                    <input name="evidence" required minlength="3" placeholder={tx("Approval or evidence")} aria-label={tx("Evidence")} />
                    <button class="btn quiet sm" disabled={busy}>{tx("Prepare")}</button>
                  </form>
                {/if}
              </div>
            </td></tr>
          {/if}
        {:else}<tr><td colspan="8" class="faint">{tx("Nothing open.")}</td></tr>{/each}
      </tbody>
    </table></div>
  </section>

  <div class="grid">
    {#if payable}
      <section class="panel pad">
        <h2>{tx("Pay suppliers")}</h2>
        <p class="faint small">{tx("Proposes bills due by the date: MSME suppliers first (45-day limit), then the earliest due, within the bank balance not already in an earlier batch. Disputed amounts, held suppliers and suppliers without released bank details are left out with the reason.")}</p>
        <form method="POST" action="?/propose" use:enhance={submit} class="formgrid">
          <div class="field"><label for="p-bank">{tx("Pay from")}</label><select id="p-bank" name="bankAccount">{#each data.banks as b (b.id)}<option value={b.id}>{b.name}</option>{/each}</select></div>
          <div class="field"><label for="p-on">{tx("Value date")}</label><input id="p-on" type="date" name="payOn" value={data.today} /></div>
          <div class="field"><label for="p-due">{tx("Bills due by")}</label><input id="p-due" type="date" name="dueBy" value={data.today} /></div>
          <div class="field"><label for="p-limit">{forBook(tx("At most (₹)"))}</label><input id="p-limit" name="limit" inputmode="decimal" placeholder={tx("the free bank balance")} /></div>
          <div class="full"><button class="btn primary" disabled={busy}>{tx("Prepare payment batch")}</button></div>
        </form>

        <h3>{tx("Payment batches")}</h3>
        {#each data.batches as b (b.batchId)}
          <div class="batch">
            <div class="row"><strong>{b.items.length} payment(s), {inr(b.total)}</strong><span class="tag" class:bad={b.status === "voided" || b.status === "rejected" || b.status === "unknown"}>{b.status === "unknown" ? "outcome unknown" : b.status}</span></div>
            <div class="faint small">value date {date(b.payOn)} · from {b.bankGlAccountId} · prepared by {b.preparedBy}, approved by {b.approvedBy}{b.bankReference ? ` · bank reference ${b.bankReference}` : ""}
              {b.exports.length ? ` · exported ${b.exports.length}×` : ""}</div>
            <ol class="steps" aria-label={tx("Payment status")}>
              {#each STEPS as st, n (st)}<li class:done={stepAt(b) > n} class:now={stepAt(b) === n}>{STEP_LABEL[st]}</li>{/each}
            </ol>
            {#if b.status === "unknown"}<p class="bad small">Outcome unknown{b.unknownNote ? `: ${b.unknownNote}` : ""}. Ask the bank what happened to submission <span class="mono">{b.submissions.at(-1)?.submissionRef}</span> before anything else; nothing can be submitted again until then.</p>{/if}
            {#if b.status === "acknowledged"}<p class="faint small">{tx("Accepted by the bank. The bills stay open until the bank statement shows the payment; then settle it.")}</p>{/if}
            {#if b.status === "rejected"}<p class="faint small">Rejected by the bank{b.rejectReason ? `: ${b.rejectReason}` : ""}. The amounts are free to pay again.</p>{/if}
            {#if b.inquiries.length}<p class="faint small">{tx("Inquiries:")} {#each b.inquiries as q, n (n)}{n ? "; " : ""}{q.inquiryRef} ({q.finding.replace("_", " ")}, by {q.by}){/each}</p>{/if}
            {#if b.returns.length}<p class="faint small">{tx("Returned:")} {#each b.returns as r, n (r.itemId)}{n ? "; " : ""}{name(b.items.find((x) => x.itemId === r.itemId)?.partyId ?? "")} {inr(r.amount)} ({r.reason}){/each}</p>{/if}
            <div class="acts">
              {#if b.status === "approved"}
                <form method="POST" action="?/export" use:enhance={submit}><input type="hidden" name="batchId" value={b.batchId} /><button class="btn quiet sm" disabled={busy}>{b.exports.length ? "Export again (marked as re-export)" : "Export bank file"}</button></form>
                {#if b.exports.length && !b.submissions.some((x) => x.exportNo === b.exports.at(-1)?.exportNo)}
                  <form method="POST" action="?/submit" use:enhance={submit} class="mini"><input type="hidden" name="batchId" value={b.batchId} />
                    <select name="channel" aria-label={tx("How it was sent")}><option value="bank_portal">{tx("Bank portal")}</option><option value="host_to_host">{tx("Host-to-host")}</option><option value="api">{tx("Bank API")}</option></select>
                    <input name="submissionRef" required minlength="3" placeholder={tx("Upload / submission reference")} aria-label={tx("Submission reference")} /><button class="btn quiet sm" disabled={busy}>{tx("Submitted")}</button></form>
                {/if}
                {#if !b.submissions.length}
                  <form method="POST" action="?/void" use:enhance={submit} class="mini"><input type="hidden" name="batchId" value={b.batchId} />
                    <input name="reason" required minlength="3" placeholder={tx("Why void it")} aria-label={tx("Reason")} /><button class="btn quiet sm" disabled={busy}>{tx("Void")}</button></form>
                {/if}
              {:else if b.status === "submitted"}
                <form method="POST" action="?/release" use:enhance={submit} class="mini"><input type="hidden" name="batchId" value={b.batchId} />
                  <input name="bankReference" required minlength="3" placeholder={tx("Bank / UTR reference")} aria-label={tx("Bank reference")} /><button class="btn quiet sm" disabled={busy}>{tx("Bank accepted")}</button></form>
                <form method="POST" action="?/unknown" use:enhance={submit} class="mini"><input type="hidden" name="batchId" value={b.batchId} />
                  <input name="note" required minlength="3" placeholder={tx("What happened (e.g. portal timed out)")} aria-label={tx("What happened")} /><button class="btn quiet sm" disabled={busy}>{tx("No answer")}</button></form>
              {/if}
              {#if b.status === "unknown" || b.status === "submitted"}
                <form method="POST" action="?/inquiry" use:enhance={submit} class="mini"><input type="hidden" name="batchId" value={b.batchId} />
                  <input name="inquiryRef" required minlength="3" placeholder={tx("Bank ticket / who answered")} aria-label={tx("Inquiry reference")} />
                  <select name="finding" aria-label={tx("What the bank said")}><option value="received">{tx("Bank has it")}</option><option value="not_received">{tx("Bank has no record")}</option><option value="rejected">{tx("Bank rejected it")}</option></select>
                  <input name="bankReference" placeholder={tx("Bank reference (if any)")} aria-label={tx("Bank reference")} />
                  <input name="note" required minlength="3" placeholder={tx("What the bank said")} aria-label={tx("What the bank said")} /><button class="btn quiet sm" disabled={busy}>{tx("Record inquiry")}</button></form>
              {/if}
              {#if b.status === "submitted" || b.status === "acknowledged"}
                <form method="POST" action="?/reject" use:enhance={submit} class="mini"><input type="hidden" name="batchId" value={b.batchId} />
                  <input name="reason" required minlength="3" placeholder={tx("Bank's rejection reason")} aria-label={tx("Rejection reason")} /><button class="btn quiet sm" disabled={busy}>{tx("Bank rejected")}</button></form>
              {/if}
              {#if b.status === "acknowledged"}
                <form method="POST" action="?/settle" use:enhance={submit}><input type="hidden" name="batchId" value={b.batchId} /><button class="btn quiet sm" disabled={busy}>{tx("Settle from statement")}</button></form>
              {/if}
              {#if b.status === "settled" && !b.legacy}
                <form method="POST" action="?/returned" use:enhance={submit} class="mini"><input type="hidden" name="batchId" value={b.batchId} />
                  <select name="itemId" aria-label={tx("Payment returned")}>{#each b.items.filter((x) => !b.returns.some((r) => r.itemId === x.itemId)) as it (it.itemId)}<option value={it.itemId}>{name(it.partyId)} {inr(it.amount)}</option>{/each}</select>
                  <input name="statementTxnId" required placeholder={tx("Statement line id")} aria-label={tx("Statement line")} />
                  <input name="reason" required minlength="3" placeholder={tx("Return reason")} aria-label={tx("Return reason")} /><button class="btn quiet sm" disabled={busy}>{tx("Payment returned")}</button></form>
              {/if}
            </div>
          </div>
        {:else}<p class="faint">{tx("No payment batches yet.")}</p>{/each}
        {#if form?.file}
          <p class="ok"><Icon name="check" size={15} /> Export {form.file.exportNo}{form.file.reExport ? " (re-export)" : ""} · hash <span class="mono">{form.file.fileHash.slice(0, 16)}</span>
            <a class="btn quiet sm" href={download(form.file)} download={form.file.filename}>{tx("Download")}</a></p>
        {/if}
      </section>
    {:else}
      <section class="panel pad">
        <h2>{tx("Record a receipt")}</h2>
        {#if !data.party}
          <p class="faint">{tx("Choose a customer above to allocate a receipt to their invoices.")}</p>
        {:else}
          <form method="POST" action="?/receipt" use:enhance={submit} class="formgrid">
            <input type="hidden" name="partyId" value={data.party} />
            <div class="field"><label for="r-amt">{forBook(tx("Amount received (₹)"))}</label><input id="r-amt" name="amount" required inputmode="decimal" /></div>
            <div class="field"><label for="r-date">{tx("Date")}</label><input id="r-date" type="date" name="date" value={data.today} /></div>
            <div class="field"><label for="r-bank">{tx("Into")}</label><select id="r-bank" name="bankAccount">{#each data.banks as b (b.id)}<option value={b.id}>{b.name}</option>{/each}</select></div>
            <div class="field"><label for="r-ref">{tx("Reference")}</label><input id="r-ref" name="reference" required placeholder={tx("UTR or remittance advice")} /></div>
            <div class="full scroll"><table class="table">
              <thead><tr><th>{tx("Invoice")}</th><th class="r">{tx("Open")}</th><th>{forBook(tx("Allocate (₹)"))}</th><th>{forBook(tx("Difference (₹)"))}</th><th>{tx("Kind")}</th><th>{tx("Support")}</th></tr></thead>
              <tbody>{#each partyItems as i (i.itemId)}<tr>
                <td>{i.docNo ?? i.narration}<input type="hidden" name="itemId" value={i.itemId} /></td><td class="r num">{inr(i.inrOpen)}</td>
                <td><input name="alloc:{i.itemId}" inputmode="decimal" aria-label="Allocate to {i.docNo}" /></td>
                <td><input name="diff:{i.itemId}" inputmode="decimal" aria-label="Supported difference on {i.docNo}" /></td>
                <td><select name="kind:{i.itemId}" aria-label={tx("Kind of difference")}><option value="tds">{tx("TDS deducted")}</option><option value="bank_charges">{tx("Bank charges")}</option><option value="discount">{tx("Agreed discount")}</option><option value="exchange">{tx("Exchange difference")}</option></select></td>
                <td><input name="evidence:{i.itemId}" placeholder={tx("certificate, advice, agreement")} aria-label={tx("Evidence")} /></td>
              </tr>{/each}</tbody>
            </table></div>
            <div class="field"><label for="r-rem">{tx("What is not allocated")}</label><select id="r-rem" name="remainder"><option value="hold">{tx("Hold as unapplied cash for investigation")}</option><option value="on_account">{tx("Keep on account (settles the oldest invoices)")}</option></select></div>
            <div class="full"><button class="btn primary" disabled={busy}>{tx("Prepare receipt")}</button></div>
          </form>
          {#if heldCash.length}
            <h3>Unapplied cash held: {inr(heldCash.reduce((a, u) => a + BigInt(u.inr), 0n).toString())}</h3>
            <form method="POST" action="?/apply" use:enhance={submit} class="formgrid">
              <input type="hidden" name="partyId" value={data.party} />
              {#each partyItems as i (i.itemId)}<div class="field"><label for="ap-{i.itemId}">{i.docNo ?? i.narration} (open {inr(i.inrOpen)})</label><input type="hidden" name="itemId" value={i.itemId} /><input id="ap-{i.itemId}" name="alloc:{i.itemId}" inputmode="decimal" /></div>{/each}
              <div class="full"><button class="btn quiet" disabled={busy}>{tx("Prepare application")}</button></div>
            </form>
          {/if}
        {/if}
      </section>
    {/if}

    <aside class="side">
      {#if v.possibleDuplicates.length}
        <section class="panel pad">
          <h3>{tx("Possible duplicates")}</h3>
          {#each v.possibleDuplicates as d (d.a + d.b)}
            <form method="POST" action="?/distinct" use:enhance={submit} class="dup">
              <p class="small">{name(d.partyId)} · {inr(d.amount)} · {d.reason}</p>
              <input type="hidden" name="a" value={d.a} /><input type="hidden" name="b" value={d.b} />
              <input name="reason" required minlength="3" placeholder={tx("Why they are different documents")} aria-label={tx("Reason")} />
              <button class="btn quiet sm" disabled={busy}>{tx("Different documents")}</button>
            </form>
          {/each}
        </section>
      {/if}
      {#if v.disputes.some((d) => d.status === "open")}
        <section class="panel pad">
          <h3>{tx("Open disputes")}</h3>
          {#each v.disputes.filter((d) => d.status === "open") as d (d.caseId)}
            <form method="POST" action="?/resolveDispute" use:enhance={submit} class="dup">
              <p class="small">{name(d.partyId)} · {inr(d.amount)} · {d.reason}</p>
              <input type="hidden" name="caseId" value={d.caseId} /><input name="resolution" required minlength="3" placeholder={tx("How it was settled")} aria-label={tx("Resolution")} />
              <button class="btn quiet sm" disabled={busy}>{tx("Resolve")}</button>
            </form>
          {/each}
        </section>
      {/if}
      <section class="panel pad">
        <h3>{payable ? "Supplier" : "Customer"} statement</h3>
        {#if v.cases.length}
          {#each v.cases as c (c.caseId)}
            <form method="POST" action="?/resolveCase" use:enhance={submit} class="dup">
              <p class="small"><span class="tag bad">{c.kind.replaceAll("_", " ")}</span> {name(c.partyId)} · {c.docNo ?? "balance"} · theirs {c.statementAmount ? inr(c.statementAmount) : "—"}, ours {c.bookAmount ? inr(c.bookAmount) : "—"}</p>
              <input type="hidden" name="caseId" value={c.caseId} /><input name="resolution" required minlength="3" placeholder={tx("Resolution")} aria-label={tx("Resolution")} />
              <button class="btn quiet sm" disabled={busy}>{tx("Close case")}</button>
            </form>
          {/each}
        {/if}
        {#if data.party}
          <form method="POST" action="?/statement" use:enhance={submit} class="stmt">
            <input type="hidden" name="partyId" value={data.party} />
            <div class="field"><label for="s-asof">{tx("Statement date")}</label><input id="s-asof" type="date" name="asOf" required value={data.asOf} /></div>
            <div class="field"><label for="s-bal">{forBook(tx("Closing balance on it (₹)"))}</label><input id="s-bal" name="balance" required inputmode="decimal" /></div>
            <div class="field"><label for="s-lines">{tx("Lines: document, date, amount, kind")}</label><textarea id="s-lines" name="lines" rows="5" placeholder={tx("INV/2026/42, 2026-08-01, 11800, invoice CN/7, 2026-09-20, -1180, credit")}></textarea></div>
            <button class="btn quiet sm" disabled={busy}>{tx("Reconcile by document")}</button>
          </form>
        {:else}<p class="faint small">Choose a {payable ? "supplier" : "customer"} above to reconcile their statement document by document.</p>{/if}
      </section>
      {#if !payable}
        <section class="panel pad">
          <h3>{tx("Credit-loss allowance")}</h3>
          <p class="faint small">{tx("Under Ind AS, IFRS and US GAAP enter loss rates by bucket (a provision matrix); under AS and FRS 102 provide only for invoices with evidence of impairment.")}</p>
          <form method="POST" action="?/ecl" use:enhance={submit} class="formgrid">
            <div class="field full"><label for="e-asof">{tx("At")}</label><input id="e-asof" type="date" name="asOf" value={data.asOf} /></div>
            {#each BUCKETS as b}<div class="field"><label for="e-{b}">{LABEL[b]} %</label><input id="e-{b}" name="rate:{b}" inputmode="decimal" /></div>{/each}
            <div class="field full"><label for="e-basis">{tx("Basis of the rates")}</label><input id="e-basis" name="basis" placeholder={tx("loss history and outlook")} /></div>
            <div class="full"><button class="btn quiet sm" disabled={busy}>{tx("Prepare allowance")}</button></div>
          </form>
        </section>
      {/if}
    </aside>
  </div>
{/if}

<style>
  .top { margin-bottom: 20px; }
  .top h1 { margin: 8px 0; }
  .top p { margin: 0; max-width: 72ch; }
  .pad { padding: 20px 22px; }
  .panel { margin-bottom: 16px; }
  .filters { display: flex; gap: 12px; align-items: end; flex-wrap: wrap; }
  .scroll { overflow-x: auto; }
  .grid { display: grid; grid-template-columns: 1.5fr 1fr; gap: 16px; align-items: start; }
  .side { display: grid; gap: 0; }
  .row { display: flex; justify-content: space-between; align-items: center; gap: 12px; }
  .r { text-align: right; }
  .acts { display: flex; gap: 10px; flex-wrap: wrap; margin-top: 8px; }
  .mini { display: flex; gap: 6px; flex-wrap: wrap; align-items: center; }
  .formgrid { display: grid; grid-template-columns: repeat(auto-fit, minmax(11rem, 1fr)); gap: 12px 14px; margin-top: 12px; }
  .formgrid .full, .formgrid .scroll { grid-column: 1 / -1; }
  .batch { padding: 10px 0; border-bottom: 1px solid var(--line); }
  .steps { display: flex; gap: 6px; flex-wrap: wrap; list-style: none; padding: 0; margin: 8px 0 4px; font-size: 12px; }
  .steps li { padding: 1px 8px; border-radius: 999px; border: 1px solid var(--line); color: var(--text-2); }
  .steps li.done { color: var(--sage); border-color: var(--sage); }
  .steps li.now { color: var(--text); border-color: var(--text); font-weight: 600; }
  .dup, .stmt { display: grid; gap: 6px; padding: 8px 0; border-bottom: 1px solid var(--line); }
  .dup p { margin: 0; }
  .tag { font-size: 12px; padding: 1px 8px; border-radius: 999px; border: 1px solid var(--line); color: var(--text-2); white-space: nowrap; }
  .tag.bad, .bad { color: var(--clay); border-color: var(--clay); }
  tr.late td:nth-child(4) { color: var(--clay); }
  tr.drawer td { background: var(--paper-2, transparent); }
  h3 { font-size: 15px; font-family: var(--sans); font-weight: 600; margin: 4px 0 8px; }
  .ok { color: var(--sage); display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
  .error { color: var(--clay); display: flex; gap: 6px; align-items: center; }
  .plan { margin-bottom: 16px; }
  @media (max-width: 980px) { .grid { grid-template-columns: minmax(0, 1fr); } }
</style>
