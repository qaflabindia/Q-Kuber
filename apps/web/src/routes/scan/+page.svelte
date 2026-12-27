<script lang="ts">
  import { useT } from "$lib/i18n";
  const t = useT();
  import { enhance } from "$app/forms";
  import Icon from "$lib/components/Icon.svelte";

  let { form } = $props();
  let input: HTMLInputElement;
  let fileName = $state("");
  let over = $state(false);
  let busy = $state(false);
  let msgBusy = $state(false);
  const doc = $derived(form?.kind === "document" ? form : null);
  const msg = $derived(form?.kind === "message" ? form : null);

  function drop(e: DragEvent) {
    e.preventDefault(); over = false;
    const files = e.dataTransfer?.files;
    if (files?.length) { input.files = files; fileName = files[0]!.name; }
  }
</script>

<svelte:head><title>{t("Scan · Q-Kuber")}</title></svelte:head>

<header class="top">
  <div class="eyebrow">{t("Scan")}</div>
  <h1>{t("Scan a business document")}</h1>
  <p class="muted">{t("Capture a purchase or sales invoice, receipt, payment, challan, cheque, return, or expense document. Q-Kuber extracts it, checks the numbers, and queues a staging draft for human review. Nothing posts on its own.")}</p>
</header>

<div class="grid">
  <form method="POST" action="?/document" enctype="multipart/form-data" class="panel up"
    use:enhance={() => { busy = true; return async ({ result, update }) => { busy = false; await update({ reset: result.type === "success" }); if (result.type === "success") fileName = ""; }; }}>
    <label class="drop" class:over class:has={fileName}
      ondragover={(e) => { e.preventDefault(); over = true; }} ondragleave={() => (over = false)} ondrop={drop}>
      <input bind:this={input} type="file" name="file" accept="image/jpeg,image/png,image/webp,application/pdf" required
        onchange={() => (fileName = input.files?.[0]?.name ?? "")} />
      <Icon name="upload" size={30} />
      {#if fileName}
        <strong>{fileName}</strong><span class="faint">{t("Ready to send")}</span>
      {:else}
        <strong>{t("Drop a photo or PDF here")}</strong><span class="faint">{t("or click to choose a file · up to 10 MB")}</span>
      {/if}
    </label>

    <details>
      <summary>{t("Use an existing bill reading")}</summary>
      <label>{t("Reading from the handwritten-bills skill")} <input type="file" name="notes" accept=".json,application/json" /></label>
    </details>

    <div class="row">
      <button class="btn primary" disabled={busy || !fileName}>{busy ? "Reading…" : "Scan"}</button>
    </div>

    {#if doc?.message}<p class="error" role="alert"><Icon name="alert" size={15} /> {doc.message}</p>{/if}
  </form>

  <aside class="side">
    {#if doc?.ok}
      <div class="panel result" role="status">
        <div class="eyebrow">{doc.name}</div>
        {#if doc.duplicate}
          <h2>{t("Already scanned")}</h2>
          <p class="muted">{t("This exact document was uploaded before. Nothing was changed.")}</p>
        {:else}
          <h2>{t("Received")}</h2>
          <p class="muted">{t("Q-Kuber is reading it now — the original is kept either way. A draft appears in Review in a few seconds if it could be turned into one.")}</p>
          <div class="acts">
            <a class="btn primary" href="/review">{t("Go to Review")} <Icon name="arrowRight" size={15} /></a>
            <a class="btn quiet" href="/">{t("Today")}</a>
          </div>
        {/if}
      </div>
    {:else}
      <div class="panel help">
        <h3>{t("What Q-Kuber reads")}</h3>
        <p class="muted">{t("Invoices, receipts, payments, challans, cheques and returns: parties, references, dates, line items, tax, totals and payment instruments.")}</p>
        <h3>{t("What happens next")}</h3>
        <ol class="muted">
          <li>{t("Q-Kuber checks the GSTIN, the line totals and the tax arithmetic — never posts on a failed check.")}</li>
          <li>{t("It proposes the business account and voucher lines from the document, using the same classifier as a bank statement.")}</li>
          <li>{t("You inspect the original, correct any fields or party, then explicitly approve the staged voucher.")}</li>
        </ol>
        <h3>{t("Evidence-only documents")}</h3>
        <p class="muted">{t("GRNs, tax certificates and unrecognised documents are retained for review without a guessed production posting.")}</p>
      </div>
    {/if}
  </aside>
</div>

<section class="panel msg" aria-labelledby="msg-h">
  <div class="msg-head">
    <h2 id="msg-h">{t("Paste a payment message")}</h2>
    <p class="muted">{t("A PhonePe, Google Pay, Paytm, bank SMS or email confirmation. Q-Kuber records it as a provisional entry that moves projected cash; your bank statement still decides. A matching statement line confirms it, and a conflict goes to review.")}</p>
  </div>
  <form method="POST" action="?/message" class="msg-form"
    use:enhance={() => { msgBusy = true; return async ({ result, update }) => { msgBusy = false; await update({ reset: result.type === "success" }); }; }}>
    <div class="field wide">
      <label for="m-text">{t("Message")}</label>
      <textarea id="m-text" name="text" rows="4" required minlength="10" maxlength="10000" autocomplete="off" spellcheck="false"
        placeholder={t("Rs.2,450.00 debited from A/c XX1234 on 14-11-26 to VPA shop@okhdfc. UPI Ref 431812345678.")}
        value={msg && !msg.ok ? (msg.text ?? "") : ""}></textarea>
      <span class="hint faint">{t("One message at a time. Never paste an OTP or a payment request.")}</span>
    </div>
    <div class="field">
      <label for="m-channel">{t("Came as")}</label>
      <select id="m-channel" name="channel"><option value="sms">{t("SMS")}</option><option value="notification">{t("App notification")}</option><option value="email">{t("Email")}</option></select>
    </div>
    <div class="field">
      <label for="m-on">Date on the message <span class="faint">{t("(optional)")}</span></label>
      <input id="m-on" name="on" type="date" />
    </div>
    <div class="row"><button class="btn primary" disabled={msgBusy}>{msgBusy ? "Reading…" : "Record message"}</button></div>
  </form>
  {#if msg?.ok}
    <p class="small" role="status">
      {#if msg.duplicate}{t("Q-Kuber already has this message. Nothing was changed.")}
      {:else if msg.accepted}Recorded as {msg.accepted === 1 ? "a provisional entry" : `${msg.accepted} provisional entries`}. It shows in projected cash until the bank statement confirms it. <a href="/cash">{t("See cash")}</a>
      {:else}{t("Received. Nothing was recorded from it.")}{/if}
    </p>
  {:else if msg?.message}
    <p class="error" role="alert"><Icon name="alert" size={15} /> {msg.message}</p>
  {/if}
</section>

<style>
  .top { margin-bottom: 28px; }
  .top h1 { margin: 8px 0; }
  .top p { margin: 0; max-width: 66ch; }
  .grid { display: grid; grid-template-columns: 1.3fr 1fr; gap: 16px; align-items: start; }
  .up { padding: 22px; display: grid; gap: 18px; }
  .drop { position: relative; display: grid; justify-items: center; gap: 6px; padding: 48px 20px; border: 1.5px dashed var(--line);
    border-radius: 14px; cursor: pointer; text-align: center; transition: border-color .15s var(--ease), background .15s var(--ease); color: var(--text-2); }
  .drop:hover, .drop.over { border-color: var(--brass); background: rgb(var(--brass-rgb) / 0.05); }
  .drop.has { border-style: solid; border-color: rgb(var(--sage-rgb) / .5); }
  .drop :global(svg) { color: var(--brass); margin-bottom: 6px; }
  .drop strong { color: var(--text); font-size: 16px; }
  .drop input { position: absolute; inset: 0; opacity: 0; cursor: pointer; }
  .drop:focus-within { outline: 2px solid var(--brass); outline-offset: 2px; }
  .row { display: flex; gap: 12px; align-items: flex-end; justify-content: flex-end; }
  .result, .help { padding: 22px 24px; }
  .result h2 { margin: 8px 0; }
  .help h3 { font-size: 15px; margin: 0 0 6px; font-family: var(--sans); font-weight: 600; }
  .help p { margin: 0 0 18px; }
  .help ol { margin: 0; padding-left: 18px; display: grid; gap: 6px; }
  .acts { display: flex; gap: 10px; margin-top: 14px; }
  .error { color: var(--clay); margin: 0; display: flex; gap: 6px; align-items: center; }
  .msg { margin-top: 16px; padding: 22px; display: grid; gap: 14px; }
  .msg-head h2 { margin: 0 0 6px; font-size: 18px; }
  .msg-head p { margin: 0; max-width: 72ch; }
  .msg-form { display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 14px; align-items: end; }
  .msg-form .wide { grid-column: 1 / -1; }
  .msg-form textarea { width: 100%; font-family: ui-monospace, "SF Mono", Menlo, Consolas, monospace; font-size: 13px; }
  .hint { font-size: 12px; }
  .small { font-size: 13px; margin: 0; }
  @media (max-width: 980px) { .grid { grid-template-columns: minmax(0, 1fr); } }
</style>
