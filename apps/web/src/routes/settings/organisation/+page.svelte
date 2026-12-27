<script lang="ts">
  import { useT } from "$lib/i18n";
  const tx = useT();
  import { enhance } from "$app/forms";
  import { date } from "$lib/format";
  import {
    BRAND_FONTS, BRAND_STYLES, DEFAULT_REPORT_BRAND, FINANCE_MODULES, LEGAL_FORMS, ORG_TYPES, TYPE_DEFAULT_MODULES, frameworksFor, suggestFramework, defaultFiscalYearStart, statementTitles,
    seatsFree, type OrgType,
  } from "@kuber/contracts/organisation";

  let { data, form } = $props();

  type Draft = typeof data.draft;
  const saved = $derived((form as { saved?: typeof data.organisation } | null)?.saved ?? data.organisation);
  const start: Draft = (form as { profile?: Draft } | null)?.profile ?? data.draft;

  const brand = $derived(saved?.profile.reportBrand ?? DEFAULT_REPORT_BRAND);
  let orgType = $state<OrgType>(start.identity.orgType);
  let territory = $state<string>(start.reporting.territory);
  let framework = $state<string>(start.reporting.framework);
  let fiscalYearStartMonth = $state<number>(start.reporting.fiscalYearStartMonth);
  let modules = $state<string[]>([...(start.modules ?? [])]);
  let busy = $state(false);

  const frameworks = $derived(frameworksFor(territory || "IN"));
  const typeInfo = $derived(ORG_TYPES.find((t) => t.id === orgType)!);
  const titles = $derived(statementTitles(orgType));
  const India = $derived(territory.toUpperCase() === "IN");
  const nfp = $derived(orgType === "nonprofit" || orgType === "government");
  const locked = $derived(!data.canEdit);
  const structureLocked = $derived(!data.canChangeStructure);

  const onTerritory = () => {
    if (!frameworksFor(territory).includes(framework as never)) framework = suggestFramework(territory);
    if (!saved) fiscalYearStartMonth = defaultFiscalYearStart(territory);
  };
  const useTypeDefaults = () => { modules = [...TYPE_DEFAULT_MODULES[orgType]]; };
  const toggle = (id: string, on: boolean) => { modules = on ? [...new Set([...modules, id])] : modules.filter((m) => m !== id); };
  const missing = (id: string) => (FINANCE_MODULES.find((m) => m.id === id)?.needs ?? []).filter((n) => !modules.includes(n));
  const label = (id: string) => FINANCE_MODULES.find((m) => m.id === id)?.label ?? id;
  const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
  const FORM_LABEL: Record<string, string> = { proprietorship: "Proprietorship", partnership: "Partnership", llp: "LLP", private_limited: "Private limited company",
    public_limited: "Public limited company", one_person_company: "One person company", section_8_company: "Section 8 company", trust: "Trust", society: "Society",
    huf: "HUF", cooperative: "Co-operative society", government: "Government body", limited_company: "Limited company (UK)", plc: "PLC", corporation: "Corporation",
    llc: "LLC", charity: "Charity", individual: "Individual", other: "Other" };
  const gstText = start.registration?.gstins?.map((g) => `${g.state}: ${g.gstin}`).join("\n") ?? "";
  const peopleText = start.contact?.people?.map((p) => [p.name, p.role, p.identifier].filter(Boolean).join(" | ")).join("\n") ?? "";
  const reg = start.registration ?? { gstins: [], nonprofit: {} };
  const np = reg.nonprofit ?? {};
  const c = start.contact ?? { registeredAddress: {}, businessAddress: {}, people: [] };
  const msg = $derived(form as { message?: string; ok?: boolean } | null);
</script>

<svelte:head><title>{tx("Organisation settings · Q-Kuber")}</title></svelte:head>

<header class="top">
  <div class="eyebrow">{tx("Workspace")}</div>
  <h1>{tx("Organisation settings")}</h1>
  <p class="muted">{tx("Who the organisation is, where it reports, and which finance modules it runs. Reports take their layout from the framework and their titles from the organisation type.")}</p>
  {#if saved}<p class="faint small">Version {saved.version} · saved by {saved.updatedBy} on {date(saved.updatedAt)}</p>
  {:else}<p class="small notice">{tx("Not set up yet. Until you save, every module Q-Kuber already has stays on, as before.")}</p>{/if}
</header>

{#if data.licence}
  <section class="panel block licence" aria-labelledby="lic-h">
    <h2 id="lic-h">{tx("Licence")}</h2>
    <div class="status-grid">
      <div class="status-item"><span class="label">{tx("Seats")}</span><span class="value">{data.licence.seats ?? "No limit"}</span></div>
      <div class="status-item"><span class="label">{tx("In use")}</span><span class="value">{data.licence.used}</span></div>
      <div class="status-item"><span class="label">{tx("Held by open invitations")}</span><span class="value">{data.licence.reserved}</span></div>
      <div class="status-item"><span class="label">{tx("Free")}</span><span class="value">{seatsFree(data.licence) ?? "—"}</span></div>
      {#if data.licence.plan}<div class="status-item"><span class="label">{tx("Plan")}</span><span class="value">{data.licence.plan}</span></div>{/if}
      {#if data.licence.validUntil}<div class="status-item"><span class="label">{tx("Valid until")}</span><span class="value">{data.licence.validUntil}</span></div>{/if}
    </div>
    <p class="faint small">Each person in an internal role takes a seat. Customers, suppliers, investors, guests and agents do not. Your Q-Kuber provider issues the licence: apply its key, and see every change, under <a href="/settings/licence">{tx("Licence and seats")}</a>.</p>
  </section>
{/if}

{#if msg?.message}<p class="small banner" class:error={!msg.ok} role={msg.ok ? "status" : "alert"}>{msg.message}</p>{/if}

<form method="POST" enctype="multipart/form-data" action="?/save" class="org" use:enhance={() => { busy = true; return async ({ update }) => { busy = false; await update({ reset: false }); }; }}>
  <input type="hidden" name="version" value={saved?.version ?? 0} />
  <fieldset disabled={locked}>

  <section class="panel block" aria-labelledby="id-h">
    <h2 id="id-h">{tx("Identity")}</h2>
    <div class="grid">
      <label class="field wide">{tx("Legal name")}<input name="legalName" required minlength="2" value={start.identity.legalName} /></label>
      <label class="field">{tx("Trade name")}<input name="tradeName" value={start.identity.tradeName ?? ""} /></label>
      <label class="field">Organisation type
        <select name="orgType" bind:value={orgType} disabled={structureLocked}>
          {#each ORG_TYPES as t (t.id)}<option value={t.id}>{t.label}</option>{/each}
        </select>
        <span class="hint faint">{typeInfo.description}</span>
      </label>
      {#if structureLocked}<input type="hidden" name="orgType" value={orgType} />{/if}
      <label class="field">{tx("Legal form")}
        <select name="legalForm" value={start.identity.legalForm ?? ""}>
          <option value="">{tx("Not given")}</option>
          {#each LEGAL_FORMS as f (f)}<option value={f}>{FORM_LABEL[f] ?? f}</option>{/each}
        </select>
      </label>
      <label class="field">{tx("Industry")}<input name="industry" value={start.identity.industry ?? ""} /></label>
      <label class="field">Industry code ({India ? "NIC" : "SIC"})<input name="industryCode" value={start.identity.industryCode ?? ""} /></label>
      <label class="field">{tx("Date of incorporation")}<input type="date" name="incorporatedOn" value={start.identity.incorporatedOn ?? ""} /></label>
    </div>
  </section>

  <section class="panel block" aria-labelledby="brand-h">
    <h2 id="brand-h">{tx("Report branding")}</h2>
    <fieldset disabled={!data.canEditBrand}>
      <div class="grid">
        {#if brand.logoPng}<img src={'data:image/png;base64,' + brand.logoPng} alt={tx("Current report logo")} width="100" style="object-fit:contain;max-height:64px" />{/if}
        <label class="field">Brand logo<input type="file" name="brandLogo" accept="image/png" /><span class="hint faint">{tx("PNG up to 128 KiB and 2048 pixels per side.")}</span></label>
        {#if brand.logoPng}<label><input type="checkbox" name="removeLogo" /> {tx("Remove logo")}</label>{/if}
        <label class="field">{tx("Report style")}<select name="brandStyle" value={brand.style}>{#each BRAND_STYLES as style}<option value={style}>{style}</option>{/each}</select></label>
        {#each brand.accents as accent, i}<label class="field">Accent {i + 1}<input type="color" name="accent" value={accent} /></label>{/each}
        <label class="field">{tx("Heading font")}<select name="headingFont" value={brand.headingFont}>{#each BRAND_FONTS as font}<option>{font}</option>{/each}</select></label>
        <label class="field">{tx("Body font")}<select name="bodyFont" value={brand.bodyFont}>{#each BRAND_FONTS as font}<option>{font}</option>{/each}</select></label>
        <label class="field wide">{tx("Report footer")}<input name="brandFooter" maxlength="160" value={brand.footer} /></label>
        <label class="field wide">MCP brand editor<input name="brandEditor" maxlength="100" placeholder={tx("agent:report-writer")} value={saved?.profile.reportBrandEditor ?? ""} />
          <span class="hint faint">{tx("An agent with this principal and an active MCP grant can update branding for this workspace. Leave blank to disable agent edits.")}</span></label>
      </div>
    </fieldset>
  </section>

  <section class="panel block" aria-labelledby="rep-h">
    <h2 id="rep-h">{tx("Reporting")}</h2>
    <div class="grid">
      <label class="field">Territory (country code)
        <input name="territory" bind:value={territory} oninput={onTerritory} maxlength="2" pattern="[A-Za-z]{'{'}2{'}'}" required disabled={structureLocked} />
        <span class="hint faint">{tx("IN India, GB United Kingdom, IE Ireland, US United States; any other country reports under IFRS.")}</span>
      </label>
      {#if structureLocked}<input type="hidden" name="territory" value={territory} />{/if}
      <label class="field">{tx("Reporting framework")}
        <select name="framework" bind:value={framework} disabled={structureLocked}>
          {#each frameworks as fw (fw)}<option value={fw}>{fw}</option>{/each}
        </select>
        {#if data.framework}
          <span class="hint faint">Book {data.book}: {data.framework.framework}{data.framework.locked ? " (locked: a period is locked or closed)" : ""}</span>
        {/if}
      </label>
      {#if structureLocked}<input type="hidden" name="framework" value={framework} />{/if}
      <label class="field">{tx("Fiscal year starts")}
        <select name="fiscalYearStartMonth" bind:value={fiscalYearStartMonth} disabled={structureLocked}>
          {#each MONTHS as m, i (m)}<option value={i + 1}>{m}</option>{/each}
        </select>
        {#if data.framework}
          <span class="hint faint">Book {data.book}: starts in {MONTHS[data.framework.fiscalYearStartMonth - 1]}{data.framework.locked ? " (locked: a period is locked or closed, so it keeps this year)" : ""}</span>
        {/if}
      </label>
      {#if structureLocked}<input type="hidden" name="fiscalYearStartMonth" value={fiscalYearStartMonth} />{/if}
      <label class="field">{tx("Books begin on")}<input type="date" name="booksBeginOn" value={start.reporting.booksBeginOn ?? ""} /></label>
      <label class="field">{tx("Size class")}
        <select name="sizeClass" value={start.reporting.sizeClass ?? ""}>
          <option value="">{tx("Not given")}</option><option value="micro">{tx("Micro")}</option><option value="small">{tx("Small")}</option><option value="medium">{tx("Medium")}</option><option value="large">{tx("Large")}</option>
        </select>
      </label>
      <label class="field">{tx("Audit")}
        <select name="audit" value={start.reporting.audit ?? ""}>
          <option value="">{tx("Not given")}</option><option value="statutory">{tx("Statutory audit")}</option><option value="tax">{tx("Tax audit")}</option>
          <option value="statutory_and_tax">{tx("Statutory and tax audit")}</option><option value="none">{tx("No audit")}</option>
        </select>
      </label>
      <label class="field">{tx("Amounts shown in")}
        <select name="rounding" value={start.reporting.rounding ?? "units"}>
          <option value="units">{tx("Units")}</option><option value="thousands">{tx("Thousands")}</option><option value="lakhs">{tx("Lakhs")}</option><option value="crores">{tx("Crores")}</option><option value="millions">{tx("Millions")}</option>
        </select>
      </label>
      <label class="field">{tx("Number grouping")}
        <select name="numberFormat" value={start.reporting.numberFormat ?? "indian"}>
          <option value="indian">{tx("Indian (1,00,000)")}</option><option value="international">{tx("International (100,000)")}</option>
        </select>
      </label>
    </div>
    <p class="hint faint">Statements for this type are titled {titles.balanceSheet} and {titles.profitAndLoss}.</p>
  </section>

  <section class="panel block" aria-labelledby="mod-h">
    <div class="head-row"><h2 id="mod-h">{tx("Finance modules")}</h2>
      {#if !structureLocked}<button type="button" class="btn sm" onclick={useTypeDefaults}>Use the defaults for {typeInfo.label}</button>{/if}</div>
    <p class="hint faint">{tx("Not every organisation needs every module. A module you switch on also switches on what it needs. Turning a module off hides its screens; entries already posted stay in the books and the reports.")}</p>
    <ul class="modules">
      {#each FINANCE_MODULES as m (m.id)}
        <li class:on={modules.includes(m.id)}>
          <label class="opt">
            <input type="checkbox" name="modules" value={m.id} checked={modules.includes(m.id)} disabled={structureLocked}
              onchange={(e) => toggle(m.id, (e.currentTarget as HTMLInputElement).checked)} />
            <span><strong>{m.label}</strong>{#if m.status === "planned"} <span class="pill">{tx("Being built")}</span>{/if}
              <span class="d small muted">{m.description}</span>
              {#if m.needs.length}<span class="small faint">Needs {m.needs.map(label).join(" and ")}{#if modules.includes(m.id) && missing(m.id).length}{tx(": will be switched on")}{/if}.</span>{/if}
            </span>
          </label>
          {#if structureLocked && modules.includes(m.id)}<input type="hidden" name="modules" value={m.id} />{/if}
        </li>
      {/each}
    </ul>
  </section>

  <section class="panel block" aria-labelledby="regn-h">
    <h2 id="regn-h">{tx("Registrations")}</h2>
    <div class="grid">
      <label class="field">{India ? "CIN / LLPIN" : "Company number"}<input name="companyNumber" value={reg.companyNumber ?? ""} /></label>
      <label class="field">{India ? "PAN" : territory === "GB" ? "UTR" : territory === "US" ? "EIN" : "Tax ID"}<input name="taxId" value={reg.taxId ?? ""} /></label>
      {#if India}
        <label class="field">{tx("TAN")}<input name="tan" value={reg.tan ?? ""} /></label>
        <label class="field">{tx("GST scheme")}
          <select name="gstScheme" value={reg.gstScheme ?? ""}><option value="">{tx("Not given")}</option><option value="regular">{tx("Regular")}</option><option value="composition">{tx("Composition")}</option></select>
        </label>
        <label class="field">{tx("Udyam (MSME) number")}<input name="msmeNumber" value={reg.msmeNumber ?? ""} /></label>
        <label class="field wide">{tx("GSTINs, one per line as \"State: GSTIN\"")}<textarea name="gstins" rows="3">{gstText}</textarea></label>
      {:else}
        <label class="field">{tx("VAT / sales tax number")}<input name="vatNumber" value={reg.vatNumber ?? ""} /></label>
      {/if}
      {#if nfp}
        {#if India}
          <label class="field">{tx("12A / 12AB")}<input name="reg12A" value={np.reg12A ?? ""} /></label>
          <label class="field">{tx("80G")}<input name="reg80G" value={np.reg80G ?? ""} /></label>
          <label class="field">{tx("FCRA")}<input name="fcra" value={np.fcra ?? ""} /></label>
          <label class="field">{tx("CSR-1")}<input name="csr1" value={np.csr1 ?? ""} /></label>
        {:else}
          <label class="field">{tx("Charity number")}<input name="charityNumber" value={np.charityNumber ?? ""} /></label>
        {/if}
      {/if}
    </div>
  </section>

  <section class="panel block" aria-labelledby="ct-h">
    <h2 id="ct-h">{tx("Addresses and contacts")}</h2>
    {#each [["registered", "Registered address", c.registeredAddress], ["business", "Principal place of business", c.businessAddress]] as [p, title, a] (p)}
      <h3 class="small">{title}</h3>
      <div class="grid">
        <label class="field wide">{tx("Line 1")}<input name="{p}.line1" value={(a as Record<string, string>)?.line1 ?? ""} /></label>
        <label class="field wide">{tx("Line 2")}<input name="{p}.line2" value={(a as Record<string, string>)?.line2 ?? ""} /></label>
        <label class="field">{tx("City")}<input name="{p}.city" value={(a as Record<string, string>)?.city ?? ""} /></label>
        <label class="field">State{India ? " (sets the GST place of supply)" : ""}<input name="{p}.state" value={(a as Record<string, string>)?.state ?? ""} /></label>
        <label class="field">{tx("Postal code")}<input name="{p}.postalCode" value={(a as Record<string, string>)?.postalCode ?? ""} /></label>
        <label class="field">{tx("Country")}<input name="{p}.country" value={(a as Record<string, string>)?.country ?? ""} /></label>
      </div>
    {/each}
    <div class="grid">
      <label class="field">{tx("Phone")}<input name="phone" value={c.phone ?? ""} /></label>
      <label class="field">{tx("Email")}<input type="email" name="email" value={c.email ?? ""} /></label>
      <label class="field">{tx("Website")}<input name="website" value={c.website ?? ""} /></label>
      <label class="field wide">{tx("Key people, one per line as \"Name | Role | ID\" (directors with DIN, partners, trustees, auditor)")}<textarea name="people" rows="3">{peopleText}</textarea></label>
    </div>
  </section>
  </fieldset>

  {#if data.canEdit}
    <div class="row-end">
      {#if structureLocked}<span class="faint small">{tx("Only a superuser or controller can change the type, territory, framework, fiscal year or modules.")}</span>{/if}
      <button class="btn primary" disabled={busy}>{busy ? "Saving…" : "Save organisation settings"}</button>
    </div>
  {/if}
</form>

<style>
  .top { margin-bottom: 18px; }
  .top h1 { margin: 4px 0 6px; }
  .top p { margin: 0 0 4px; }
  .notice { color: var(--brass); }
  .block { padding: 16px 18px; margin-bottom: 14px; }
  .block h2 { margin: 0 0 12px; font-size: 16px; }
  .block h3 { margin: 12px 0 6px; color: var(--text-2); }
  .head-row { display: flex; justify-content: space-between; align-items: baseline; gap: 12px; flex-wrap: wrap; }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 12px; }
  .field { display: grid; gap: 5px; font-size: 12.5px; font-weight: 600; color: var(--text-2); min-width: 0; }
  .field.wide { grid-column: 1 / -1; }
  .field input, .field select, .field textarea { padding: 9px 11px; border: 1px solid var(--line); border-radius: var(--r-sm); background: var(--ink-0); color: var(--text); font: inherit; font-weight: 400; min-width: 0; }
  .hint { font-size: 11.5px; font-weight: 400; }
  fieldset { border: 0; margin: 0; padding: 0; min-width: 0; }
  .modules { list-style: none; margin: 10px 0 0; padding: 0; display: grid; gap: 8px; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); }
  .modules li { border: 1px solid var(--line-soft); border-radius: var(--r-md); padding: 10px 12px; }
  .modules li.on { border-color: var(--brass); }
  .opt { display: flex; align-items: flex-start; gap: 10px; font-size: 13px; }
  .opt input[type="checkbox"] { width: 18px; height: 18px; margin-top: 2px; flex: none; accent-color: var(--brass); }
  .opt .d { display: block; margin: 2px 0; }
  .pill { font-size: 10.5px; font-weight: 700; padding: 2px 8px; border-radius: 999px; background: var(--ink-3); color: var(--text-2); }
  .status-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(140px, 1fr)); gap: 10px; margin-bottom: 8px; }
  .status-item { display: flex; flex-direction: column; gap: 2px; }
  .status-item .label { font-size: 11px; font-weight: 700; letter-spacing: 0.04em; text-transform: uppercase; color: var(--text-3); }
  .status-item .value { font-size: 18px; font-weight: 600; }
  .banner { padding: 10px 14px; border-radius: var(--r-sm); background: var(--sage-wash); color: var(--sage); }
  .banner.error { background: var(--clay-wash); color: var(--clay); }
  .row-end { display: flex; justify-content: flex-end; align-items: center; gap: 12px; flex-wrap: wrap; margin: 6px 0 24px; }
</style>
