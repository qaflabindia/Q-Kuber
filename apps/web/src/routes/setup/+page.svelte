<script lang="ts">
  import { forBook } from "$lib/currency.svelte";
  import { useT } from "$lib/i18n";
  const t = useT();
  import { enhance } from "$app/forms";
  import { SETUP_COUNTRIES } from "$lib/setup-countries";
  import LlmProvider from "$lib/components/LlmProvider.svelte";
  import { LEGAL_FORMS, defaultFiscalYearStart } from "@kuber/contracts/organisation";
  let country = $state("IN");
  let fiscalMonth = $state(4);
  let bankBalance = $state("");
  const countryFields = $derived(SETUP_COUNTRIES.find(c => c.code === country)!);
  const needsBank = $derived(bankBalance.trim() !== "" && Number(bankBalance.replace(/,/g, "")) !== 0);
  let { form, data } = $props();
  let updatedIntegrations = $state<typeof data.integrations>(null);
  const integrations = $derived(updatedIntegrations ?? data.integrations);
  let type = $state("freelancer");
  let busy = $state(false);
  const today = $derived(data.today);
  const months=["January","February","March","April","May","June","July","August","September","October","November","December"];
  const kinds = [
    { id: "individual", title: "Just me", body: "Salary, spending, savings and loans." },
    { id: "household", title: "My household", body: "Shared accounts and goals for a family." },
    { id: "freelancer", title: "Me and my practice", body: "Personal money plus fees, invoices and business costs." },
    { id: "company", title: "A company", body: "Receivables, payables, GST and statutory books." },
    { id: "nonprofit", title: "A not-for-profit", body: "Donations, grants, programmes and accumulated funds." },
    { id: "government", title: "A public-sector organisation", body: "Public funds, grants, services and fund balances." },
  ];
</script>

<svelte:head><title>{t("Open your books · Q-Kuber")}</title></svelte:head>

{#snippet openingFields()}
    <fieldset>
      <legend class="eyebrow">Opening balances <span class="opt">{t("Optional")}</span></legend>
      <div class="grid3">
        <div class="field"><label for="bank">{forBook(t("In the bank (₹)"))}</label><input id="bank" name="bank" bind:value={bankBalance} inputmode="decimal" placeholder="1,25,000" /></div>
        <div class="field"><label for="cash">{forBook(t("Cash in hand (₹)"))}</label><input id="cash" name="cash" inputmode="decimal" placeholder="5,000" /></div>
        <div class="field"><label for="loans">{forBook(t("Loans outstanding (₹)"))}</label><input id="loans" name="loans" inputmode="decimal" placeholder="24,00,000" /></div>
      </div>
      {#if needsBank}
        <fieldset class="bank-details">
          <legend class="eyebrow">{t("Opening bank account")}</legend>
          <p class="faint small">{t("The opening balance is in INR. Bank registration currently supports Indian accounts with an IFSC code.")}</p>
          <div class="grid3">
            <div class="field"><label for="bank-name">{t("Bank name")}</label><input id="bank-name" name="bankName" required maxlength="200" /></div>
            <div class="field"><label for="account-number">{t("Account number")}</label><input id="account-number" name="accountNumber" required inputmode="numeric" autocomplete="off" /></div>
            <div class="field"><label for="ifsc">{t("IFSC code")}</label><input id="ifsc" name="ifsc" required pattern={"[A-Za-z]{4}0[A-Za-z0-9]{6}"} maxlength="11" placeholder={t("HDFC0001234")} /></div>
          </div>
        </fieldset>
      {/if}
      <div class="field as-of"><label for="asOf">{t("As of")}</label><input id="asOf" name="asOf" type="date" value={today} /></div>
      <p class="faint small">{t("These figures are enough for a balance sheet on day one. Statements you import later fill in the detail.")}</p>
    </fieldset>
{/snippet}

<div class="wrap">
{#if data.resume}
  <div class="intro">
    <div class="eyebrow">Welcome, {data.session?.name}</div>
    <h1>{t("Finish setting up.")}</h1>
    <p class="muted">{t("The books are open for")} <strong>{data.resume.name}</strong>. {t("Add the opening balances, or skip this and add them any time before your first entry.")}</p>
  </div>

  <form method="POST" class="panel form" use:enhance={() => { busy = true; return async ({ update }) => { busy = false; await update({ reset: false }); }; }}>
    {@render openingFields()}
    {#if form?.message}<p class="error" role="alert">{form.message}</p>{/if}
    <div class="actions"><a class="btn" href="/">{t("Skip for now")}</a><button class="btn primary" disabled={busy}>{busy ? "Saving…" : "Save and open my books"}</button></div>
  </form>
{:else}
  <div class="intro">
    <div class="eyebrow">Welcome, {data.session?.name}</div>
    <h1>{t("Let's open your books.")}</h1>
    <p class="muted">{t("Set the accounting calendar before posting. Opening balances and current-period activity are kept separate.")}</p>
  </div>

  <form method="POST" class="panel form" use:enhance={() => { busy = true; return async ({ update }) => { busy = false; await update({ reset: false }); }; }}>
    <fieldset>
      <legend class="eyebrow">{t("Who are these books for?")}</legend>
      <div class="kinds">
        {#each kinds as k}
          <label class="kind" class:on={type === k.id}>
            <input type="radio" name="type" value={k.id} bind:group={type} />
            <span class="k-title">{k.title}</span>
            <span class="k-body faint">{k.body}</span>
          </label>
        {/each}
      </div>
    </fieldset>

    <fieldset>
      <legend class="eyebrow">{t("Entity details")}</legend>
      <div class="grid3">
        <div class="field"><label for="country">{t("Country")}</label><select id="country" name="country" bind:value={country} onchange={() => fiscalMonth = defaultFiscalYearStart(country)}>{#each SETUP_COUNTRIES as c}<option value={c.code}>{c.name}</option>{/each}</select></div>
        {#if country === "other"}<div class="field"><label for="country-code">{t("Two-letter country code")}</label><input id="country-code" name="countryCode" required pattern={"[A-Za-z]{2}"} maxlength="2" placeholder={t("NZ")} /></div>{/if}
        <div class="field"><label for="legal-name">{type === "individual" || type === "household" ? "Name for these books" : "Legal entity name"}</label><input id="legal-name" name="legalName" required minlength="2" maxlength="200" autocomplete="organization" /></div>
        {#if type === "company"}<div class="field"><label for="activity">{t("Company activity")}</label><select id="activity" name="orgType"><option value="service">{t("Services")}</option><option value="trading">{t("Trading")}</option><option value="manufacturing">{t("Manufacturing")}</option></select></div>{/if}
      </div>
      {#if type !== "individual" && type !== "household"}
        <div class="grid3">
          <div class="field"><label for="legal-form">{t("Legal form")}</label><select id="legal-form" name="legalForm" required><option value="">{t("Choose legal form")}</option>{#each LEGAL_FORMS as legalForm}<option value={legalForm}>{legalForm.replaceAll("_", " ")}</option>{/each}</select></div>
          <div class="field"><label for="incorporated">{t("Formation date (optional)")}</label><input id="incorporated" name="incorporatedOn" type="date" /></div>
        </div>
        {#key country}
          <div class="grid3">
            <div class="field"><label for="registration">{countryFields.company} (optional)</label><input id="registration" name="companyNumber" maxlength="200" /></div>
            <div class="field"><label for="tax-id">{countryFields.tax} (optional)</label><input id="tax-id" name="taxId" maxlength="200" /></div>
            <div class="field"><label for="indirect-tax">{countryFields.indirect} (optional)</label><input id="indirect-tax" name="indirectTax" maxlength="200" /></div>
            {#if country === "IN"}<div class="field"><label for="tan">{t("TAN (optional)")}</label><input id="tan" name="tan" maxlength="10" /></div>{/if}
          </div>
        {/key}
        <div class="field"><label for="address">{t("Registered address")}</label><input id="address" name="address" required autocomplete="street-address" /></div>
        <div class="grid3">
          <div class="field"><label for="city">{t("City")}</label><input id="city" name="city" required autocomplete="address-level2" /></div>
          <div class="field"><label for="state">{t("State / region")}</label><input id="state" name="state" required autocomplete="address-level1" /></div>
          <div class="field"><label for="postal-code">{country === "IN" ? "PIN code" : country === "US" ? "ZIP code" : "Postal code"} (optional)</label><input id="postal-code" name="postalCode" autocomplete="postal-code" /></div>
        </div>
        <div class="field"><label for="email">{t("Entity email (optional)")}</label><input id="email" name="email" type="email" autocomplete="email" /></div>
      {/if}
    </fieldset>

    <fieldset><legend class="eyebrow">{t("Accounting calendar")}</legend><div class="field"><label for="fy">{t("Financial year starts")}</label><select id="fy" name="fiscalYearStartMonth" bind:value={fiscalMonth}>{#each months as month,index}<option value={index+1}>1 {month}</option>{/each}</select></div></fieldset>
    {@render openingFields()}

    {#if form?.message}<p class="error" role="alert">{form.message}</p>{/if}
    {#if form?.sameFirm}
      <div class="same-firm" role="alert">
        <p><strong>{t("You already have a workspace for")} {form.sameFirm}.</strong> {t("Sign in to that one instead.")}</p>
        <div class="same-actions">
          <button class="btn primary" type="submit" form="leave">{t("Sign in instead")}</button>
          <button class="btn" type="submit" name="anyway" value="yes" disabled={busy}>{t("Set up anyway")}</button>
        </div>
      </div>
    {/if}
    <div class="actions"><button class="btn primary" disabled={busy}>{busy ? "Opening…" : "Open my books"}</button></div>
  </form>
  <form id="leave" method="POST" action="/signin?/signout" hidden></form>
{/if}
  {#if integrations}
    <div class="setup-provider">
      <p class="muted">{t("Optional. You can also configure a model provider and approve processing later in Settings → Admin.")}</p>
      <LlmProvider view={integrations} onchange={(view) => (updatedIntegrations = view)} />
    </div>
  {/if}
</div>

<style>
  .wrap { max-width: 880px; margin: 0 auto; padding: 72px 24px; }
  .intro { margin-bottom: 32px; }
  .setup-provider { margin-top: 32px; }
  .intro h1 { margin: 8px 0 12px; font-size: 48px; }
  .form { padding: 32px; display: grid; gap: 32px; }
  fieldset { border: 0; padding: 0; margin: 0; display: grid; gap: 16px; }
  legend { margin-bottom: 14px; }
  .opt { text-transform: none; letter-spacing: 0; font-weight: 500; margin-left: 6px; color: var(--text-3); }
  .kinds { display: grid; grid-template-columns: repeat(2, 1fr); gap: 12px; }
  .kind { position: relative; display: grid; gap: 4px; padding: 16px 18px; border: 1px solid var(--line); border-radius: var(--r-md);
    cursor: pointer; transition: border-color 0.15s var(--ease), background 0.15s var(--ease); }
  .kind:hover { border-color: var(--line-strong); }
  .kind.on { border-color: var(--brass); background: var(--brass-wash); }
  .kind input { position: absolute; opacity: 0; pointer-events: none; }
  .kind:has(input:focus-visible) { outline: 2px solid var(--focus); outline-offset: 2px; }
  .k-title { font-family: var(--serif); font-size: 20px; }
  .k-body { font-size: 13.5px; }
  .grid3 { display: grid; grid-template-columns: repeat(3, 1fr); gap: 14px; }
  .as-of { max-width: 220px; }
  .small { font-size: 12.5px; margin: 0; }
  .actions { display: flex; justify-content: flex-end; gap: 10px; }
  .error { color: var(--clay); margin: 0; }
  .same-firm { display: grid; gap: 12px; padding: 16px 18px; border: 1px solid var(--brass); border-radius: var(--r-md); background: var(--brass-wash); }
  .same-firm p { margin: 0; overflow-wrap: anywhere; }
  .same-actions { display: flex; flex-wrap: wrap; gap: 10px; }
  @media (max-width: 700px) { .kinds, .grid3 { grid-template-columns: minmax(0, 1fr); } }
</style>
