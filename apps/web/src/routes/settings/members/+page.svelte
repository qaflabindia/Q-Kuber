<script lang="ts">
  import { bookSymbol, forBook } from "$lib/currency.svelte";
  import { useT } from "$lib/i18n";
  const t = useT();
  import { enhance } from "$app/forms";
  import { invalidateAll } from "$app/navigation";
  import { page } from "$app/state";
  import { browserSupportsWebAuthn, startRegistration } from "@simplewebauthn/browser";
  import { confirmWithPasskey } from "$lib/stepup";
  import { date } from "$lib/format";
  import Icon from "$lib/components/Icon.svelte";

  let { data, form } = $props();

  // Role model v2 (design 6.3). Memberships from before it show their new role.
  const ROLE_LABEL: Record<string, string> = { superuser: "Superuser", admin: "Admin", system_owner: "System owner", controller: "Controller", treasurer: "Treasurer",
    staff: "Staff", auditor: "Auditor", customer: "Customer", supplier: "Supplier", investor: "Investor", guest: "Guest", agent: "Agent" };
  const ROLE_HINT: Record<string, string> = {
    superuser: "Top authority: approves every plan within its band, period operations, authority changes.",
    admin: "Invites and changes members and non-financial settings; no financial authority.",
    system_owner: "Accountable for the AI system: tool register, prompt approvals, copilot halt.",
    controller: "Posts, prepares period operations and approves plans prepared by others.",
    treasurer: "Prepares and approves treasury plans; verifies bank-detail changes.",
    staff: "Captures statements, prepares plans and creates parties for someone else to approve.",
    auditor: "Reads the books and the member list; changes nothing.",
    customer: "Sees their own invoices, statement and payments; raises a query.",
    supplier: "Sees their own bills and payment status; requests a bank-detail change.",
    investor: "Reads certified reports published to investors.",
    guest: "Reads items shared with them until the share expires.",
  };
  const PARTY_BOUND = new Set(["customer", "supplier"]);
  let invRole = $state("staff");

  let busy = $state<string | null>(null);
  let editing = $state<string | null>(null);
  let confirming = $state<string | null>(null);
  let copied = $state(false);
  // Invitation form
  let invScope = $state<"all" | "some">("all"), invName = $state("");
  // Edit form (one member at a time)
  let editRole = $state(""), editScope = $state<"all" | "some">("all"), editBooks = $state<string[]>([]);

  const active = $derived(data.members.filter((m) => m.status === "active"));
  const revoked = $derived(data.members.filter((m) => m.status !== "active"));
  const allBooks = $derived([...new Set([...data.books, ...data.members.flatMap((m) => m.books ?? [])])]);
  const limitRupees = $derived(data.separation.sodLimitPaise ? (BigInt(data.separation.sodLimitPaise) / 100n).toLocaleString("en-IN") : "");
  const people = $derived(active.filter((m) => m.role !== "agent").length);
  // ORG-10 reporting lines.
  const persons = $derived(data.reporting ? active.filter((m) => m.principal in data.reporting!.reportsTo) : []);
  const nameOf = (p: string | null | undefined) => (p ? active.find((m) => m.principal === p)?.displayName ?? p : "");
  const isHead = (p: string) => data.reporting?.headOfStaff === p;
  let editReportsTo = $state("");

  function startEdit(m: (typeof data.members)[number]) {
    editing = m.principal; confirming = null;
    editRole = m.role; editScope = m.books ? "some" : "all"; editBooks = [...(m.books ?? [])];
    editReportsTo = data.reporting?.explicit[m.principal] ? data.reporting.reportsTo[m.principal] ?? "" : "";
  }
  const act = (key: string, after?: () => void) => () => {
    busy = key;
    return async ({ result, update }: { result: { type: string }; update: (o?: { reset?: boolean }) => Promise<void> }) => {
      busy = null;
      if (result.type === "success") { after?.(); }
      await update({ reset: false });
    };
  };
  async function copy(code: string) {
    try { await navigator.clipboard.writeText(code); copied = true; setTimeout(() => (copied = false), 2500); } catch { copied = false; }
  }
  /** Owners and controllers keep two authenticators (design 16.4): one passkey is a warning. */
  const needsSecond = (m: { role: string; credentials: unknown[] }) => (m.role === "superuser" || m.role === "controller") && m.credentials.length === 1;
  let adding = $state(false), addMsg = $state<{ text: string; ok: boolean } | null>(null);
  /** Register another passkey for yourself: confirm with a current one first (if you have one), then create the new one. */
  async function addPasskey() {
    adding = true; addMsg = null;
    try {
      if (!browserSupportsWebAuthn()) throw new Error("This browser does not support passkeys.");
      if (data.me.passkeys > 0) { const problem = await confirmWithPasskey(); if (problem) throw new Error(problem); }
      const o = await fetch("/signin/passkey/add/options", { method: "POST" });
      if (!o.ok) throw new Error(((await o.json().catch(() => null)) as { message?: string } | null)?.message ?? "Could not start registering a passkey.");
      const { options } = await o.json();
      const response = await startRegistration({ optionsJSON: options });
      const v = await fetch("/signin/passkey/add/verify", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ response }) });
      if (!v.ok) throw new Error(((await v.json().catch(() => null)) as { message?: string } | null)?.message ?? "That passkey was not accepted.");
      addMsg = { text: "Passkey added. You can now sign with either one.", ok: true };
      await invalidateAll();
    } catch (e) {
      addMsg = { text: e instanceof Error && e.name === "NotAllowedError" ? "Cancelled: no passkey was added." : e instanceof Error ? e.message : "Could not add a passkey.", ok: false };
    } finally { adding = false; }
  }
  let pairing = $state(false), pairMsg = $state<{ text: string; ok: boolean } | null>(null);
  let pairCode = $state<{ code: string; expiresAt: string; qrSvg: string } | null>(null);
  /** A device-pairing code for YOUR OWN account (never someone else's): always confirm with your
   * passkey first, exactly like adding another passkey — a stolen session alone must not be able
   * to bind a new persistent credential. */
  async function pairDevice() {
    pairing = true; pairMsg = null; pairCode = null;
    try {
      if (!browserSupportsWebAuthn()) throw new Error("This browser does not support passkeys.");
      const problem = await confirmWithPasskey();
      if (problem) throw new Error(problem);
      const r = await fetch("/settings/devices/pair-code", { method: "POST" });
      if (!r.ok) throw new Error(((await r.json().catch(() => null)) as { message?: string } | null)?.message ?? "Could not create a pairing code.");
      pairCode = (await r.json()) as { code: string; expiresAt: string; qrSvg: string };
    } catch (e) {
      pairMsg = { text: e instanceof Error && e.name === "NotAllowedError" ? "Cancelled: no code was created." : e instanceof Error ? e.message : "Could not create a pairing code.", ok: false };
    } finally { pairing = false; }
  }
  const scopeText = (books: string[] | null) => (books === null ? "Every book" : books.join(", "));
  type Result = { action?: string; principal?: string; message?: string; ok?: boolean };
  /** The last action's message, when it was about this form (and member). */
  const msgFor = (action: string, principal?: string) => {
    const f = form as Result | null | undefined;
    return f?.action === action && (principal === undefined || f.principal === principal) && f.message ? { text: f.message, ok: !!f.ok } : null;
  };
</script>

<svelte:head><title>{t("Members · Q-Kuber")}</title></svelte:head>

<header class="top">
  <div class="eyebrow">Workspace · {data.members[0]?.tenant ?? ""}</div>
  <h1>{t("Members and access")}</h1>
  {#if data.canManageAdmin}<nav aria-label={t("Workspace settings")}><a href="/blog/studio?view=authors">{t("Blog authors")}</a> · <a href="/settings/admin">{t("Admin settings")}</a> · <a href="/settings/skills">{t("Agent skills")}</a> · <a href="/settings/development">{t("Q-Kuber development")}</a> · <a href="/settings/organisation">{t("Organisation settings")}</a></nav>{/if}
  <p class="muted">{t("Who can see and change these books, over which books, and how they sign in. Every change is checked by Q-Kuber's core against your own role.")}</p>
  {#if data.licence && data.licence.seats !== null}
    <p class="small" class:error={data.licence.used + data.licence.reserved >= data.licence.seats}>
      Licence: {data.licence.used} of {data.licence.seats} seats in use{data.licence.reserved ? `, ${data.licence.reserved} held by open invitations` : ""}{data.licence.validUntil ? `, valid until ${data.licence.validUntil}` : ""}.
      Customers, suppliers, investors, guests and agents take no seat. <a href="/settings/licence">{t("Licence and seats")}</a>
    </p>
  {/if}
  {#if !data.canManage}<p class="pill note"><Icon name="shield" size={13} /> {t("Read-only: only a superuser or admin changes members.")}</p>{/if}
  {#each data.me.warnings as w}
    <div class="warn" role="status"><Icon name="alert" size={15} /><span>{w.message}</span>
      <button type="button" class="btn sm" onclick={addPasskey} disabled={adding}><Icon name="key" size={13} /> {adding ? "Waiting for your passkey…" : "Add a passkey"}</button></div>
  {/each}
  {#if addMsg}<p class="small" class:error={!addMsg.ok} role={addMsg.ok ? "status" : "alert"}>{addMsg.text}</p>{/if}
</header>

<section class="panel block" aria-labelledby="pair-h">
  <div class="panel-head"><h2 id="pair-h">{t("Pair a device")}</h2><span class="faint small">{t("The Q-Kuber iOS app, as you — not a separate account")}</span></div>
  <div class="panel-body">
    <p class="small muted">Confirms with your passkey, then gives a code only your own phone can redeem: it pairs to <span class="mono">{data.me.principal}</span>, never anyone else's account.</p>
    {#if pairCode}
      <div class="code-box" role="status" aria-live="polite">
        <div class="eyebrow">{t("One-time pairing code, for this device only")}</div>
        <div class="code-row">
          <code class="code" aria-label={t("Pairing code")}>{pairCode.code}</code>
          <button type="button" class="btn sm" onclick={() => copy(pairCode!.code)}>{copied ? "Copied" : "Copy"}</button>
        </div>
        <p class="small muted">Works once, until {new Date(pairCode.expiresAt).toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit" })} — meant to be scanned right away.</p>
        <div class="qr-pair">
          <div class="qr-svg" aria-hidden="true">{@html pairCode.qrSvg}</div>
          <p class="small muted">On your phone: open the Q-Kuber app, tap <strong>{t("Scan QR code")}</strong> on the pairing screen (or enter workspace <strong>{data.members[0]?.tenant}</strong> and this code by hand).</p>
        </div>
      </div>
    {/if}
    {#if pairMsg}<p class="small" class:error={!pairMsg.ok} role={pairMsg.ok ? "status" : "alert"}>{pairMsg.text}</p>{/if}
    <div class="row-end">
      <button type="button" class="btn primary" onclick={pairDevice} disabled={pairing}><Icon name="key" size={13} /> {pairing ? "Confirming…" : "Pair a device"}</button>
    </div>
  </div>
</section>

{#if data.canManage}
  <section class="panel block" aria-labelledby="invite-h">
    <div class="panel-head"><h2 id="invite-h">{t("Invite someone")}</h2><span class="faint small">{t("They join with a one-time link")}</span></div>
    <div class="panel-body">
      {#if form?.action === "invite" && "invitation" in form && form.invitation}
        {@const inv = form.invitation}
        {@const joinLink = `${page.url.origin}/signin#workspace=${encodeURIComponent(data.members[0]?.tenant ?? "")}&code=${encodeURIComponent(inv.token)}`}
        <div class="code-box" role="status" aria-live="polite">
          <div class="eyebrow">One-time invitation for {form.displayName}</div>
          <div class="code-row">
            <code class="code" aria-label={t("Invitation link")}>{joinLink}</code>
            <button type="button" class="btn sm" onclick={() => copy(joinLink)}>{copied ? "Copied" : "Copy link"}</button>
          </div>
          <p class="small muted">Shown once: Q-Kuber keeps only its hash. It works once, until {date(inv.expiresAt)} ({new Date(inv.expiresAt).toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit" })}).
            Send them the link: it opens the sign-in page ready to join. Or by hand, they choose <strong>{t("Joining a team?")}</strong> and enter workspace <strong>{data.members[0]?.tenant}</strong> and code <span class="mono">{inv.token}</span>.
            They join as <span class="mono">{inv.principal}</span> · {scopeText(inv.books)}.</p>
          {#if "qrSvg" in form && form.qrSvg}
            <div class="qr-pair">
              <div class="qr-svg" aria-hidden="true">{@html form.qrSvg}</div>
              <p class="small muted">{t("Or on a phone: open the Q-Kuber app and scan this to pair it (design 13.10's scan-to-post, from a device instead of the browser) — same code, no typing.")}</p>
            </div>
          {/if}
        </div>
      {/if}
      <form method="POST" action="?/invite" class="invite" use:enhance={act("invite", () => { invName = ""; invScope = "all"; })}>
        <div class="field">
          <label for="inv-name">{t("Name")}</label>
          <input id="inv-name" name="displayName" bind:value={invName} required minlength="2" maxlength="80" autocomplete="off" placeholder={t("Asha Menon")} />
        </div>
        <div class="field">
          <label for="inv-role">{t("Role")}</label>
          <select id="inv-role" name="role" required aria-describedby="inv-role-hint" bind:value={invRole}>
            {#each data.roles as r}<option value={r}>{ROLE_LABEL[r]}</option>{/each}
          </select>
          <span id="inv-role-hint" class="hint faint">{ROLE_HINT[invRole] ?? ""}</span>
        </div>
        {#if PARTY_BOUND.has(invRole)}
          <div class="field">
            <label for="inv-party">{t("Party id")}</label>
            <input id="inv-party" name="partyId" required maxlength="200" autocomplete="off" placeholder={t("C-ACME")} aria-describedby="inv-party-hint" />
            <span id="inv-party-hint" class="hint faint">{t("The party-master record they are bound to: they see only its records.")}</span>
          </div>
        {/if}
        <div class="field">
          <label for="inv-ttl">{t("Code expires in")}</label>
          <select id="inv-ttl" name="ttlHours">
            <option value="24">{t("1 day")}</option><option value="72" selected>{t("3 days")}</option><option value="168">{t("7 days")}</option><option value="336">{t("14 days")}</option>
          </select>
        </div>
        <fieldset class="scope">
          <legend>{t("Books")}</legend>
          <label class="opt"><input type="radio" name="scope" value="all" bind:group={invScope} /> {t("Every book")}</label>
          <label class="opt"><input type="radio" name="scope" value="some" bind:group={invScope} /> {t("Only these books")}</label>
          {#if invScope === "some"}
            <div class="books">{#each allBooks as b}<label class="opt"><input type="checkbox" name="books" value={b} /> {b}</label>{/each}</div>
          {/if}
        </fieldset>
        <div class="row-end">
          {#if msgFor("invite")}<p class="error small" role="alert">{msgFor("invite")?.text}</p>{/if}
          <button class="btn primary" disabled={busy === "invite"}>{busy === "invite" ? "Creating…" : "Create invitation"}</button>
        </div>
      </form>
    </div>
  </section>
{/if}

<section class="block" aria-labelledby="members-h">
  <div class="section-head"><h2 id="members-h">{active.length} {active.length === 1 ? "member" : "members"}</h2><span class="faint small">{people} {people === 1 ? "person" : "people"}</span></div>
  <ul class="list">
    {#each active as m (m.principal)}
      {@const isMe = m.principal === data.me.principal}
      {@const manageable = data.canManage && m.role !== "agent"}
      <li class="panel member">
        <div class="m-head">
          <div class="avatar" aria-hidden="true">{m.displayName[0]?.toUpperCase()}</div>
          <div class="m-id">
            <h3>{m.displayName}{#if isMe}<span class="faint you"> {t("· you")}</span>{/if}</h3>
            <div class="mono faint small">{m.principal}</div>
          </div>
        </div>
        <div class="pills">
          <span class="pill" class:brass={m.role === "superuser"}>{ROLE_LABEL[m.role] ?? m.role}</span>
          <span class="pill"><Icon name="book" size={12} /> {scopeText(m.books)}</span>
          <span class="pill sage"><span class="dot"></span>Active</span>
          {#if m.role !== "agent"}
            <span class="pill" class:clay={!m.credentials.length || needsSecond(m)} title={needsSecond(m) ? "Owners and controllers should register a second passkey" : undefined}><Icon name="key" size={12} /> {m.credentials.length} {m.credentials.length === 1 ? "passkey" : "passkeys"}</span>
            {#if needsSecond(m)}<span class="pill clay"><Icon name="alert" size={12} /> {isMe ? "Register a second passkey" : "Needs a second passkey"}{data.separation.requireTwoAuthenticators ? ": cannot sign approvals" : ""}</span>{/if}
          {:else}
            <span class="pill">{t("Granted by configuration")}</span>
          {/if}
          {#if data.reporting && m.principal in data.reporting.reportsTo}
            {#if isHead(m.principal)}<span class="pill brass">{t("Head of Staff")}</span>
            {:else}<span class="pill">Reports to {nameOf(data.reporting.reportsTo[m.principal])}</span>{/if}
          {/if}
        </div>

        {#if editing === m.principal}
          <form method="POST" action="?/change" class="edit" use:enhance={act(`change:${m.principal}`, () => (editing = null))}>
            <input type="hidden" name="principal" value={m.principal} />
            <div class="field">
              <label for="role-{m.principal}">{t("Role")}</label>
              <select id="role-{m.principal}" name="role" bind:value={editRole} aria-describedby="role-hint-{m.principal}">
                {#each data.roles.filter((r) => !PARTY_BOUND.has(r) || r === m.role) as r}<option value={r}>{ROLE_LABEL[r]}</option>{/each}
              </select>
              <span id="role-hint-{m.principal}" class="hint faint">{ROLE_HINT[editRole] ?? ""}{editRole !== m.role ? " A role change gives them a new principal; they sign in again with the same passkey." : ""}</span>
            </div>
            <fieldset class="scope">
              <legend>{t("Books")}</legend>
              <label class="opt"><input type="radio" name="scope" value="all" bind:group={editScope} /> {t("Every book")}</label>
              <label class="opt"><input type="radio" name="scope" value="some" bind:group={editScope} /> {t("Only these books")}</label>
              {#if editScope === "some"}
                <div class="books">{#each allBooks as b}<label class="opt"><input type="checkbox" name="books" value={b} bind:group={editBooks} /> {b}</label>{/each}</div>
              {/if}
            </fieldset>
            {#if data.reporting && m.principal in data.reporting.reportsTo && !isHead(m.principal)}
              <div class="field">
                <label for="reports-{m.principal}">{t("Reports to")}</label>
                <select id="reports-{m.principal}" name="reportsTo" bind:value={editReportsTo} aria-describedby="reports-hint-{m.principal}">
                  <option value="">{nameOf(data.reporting.headOfStaff)} (Head of Staff)</option>
                  {#each persons.filter((p) => p.principal !== m.principal && !isHead(p.principal)) as p}<option value={p.principal}>{p.displayName}</option>{/each}
                </select>
                <span id="reports-hint-{m.principal}" class="hint faint">{t("Entries they prepare at or above the approval limit are approved up this line.")}</span>
              </div>
            {/if}
            <div class="acts">
              <button type="button" class="btn quiet sm" onclick={() => (editing = null)}>{t("Cancel")}</button>
              <button class="btn primary sm" disabled={busy === `change:${m.principal}`}>{t("Save access")}</button>
            </div>
          </form>
        {:else if manageable}
          <div class="acts">
            <button type="button" class="btn sm" onclick={() => startEdit(m)}><Icon name="edit" size={14} /> {t("Change access")}</button>
            {#if confirming === m.principal}
              <form method="POST" action="?/revoke" use:enhance={act(`revoke:${m.principal}`, () => (confirming = null))} class="confirm">
                <input type="hidden" name="principal" value={m.principal} />
                <span class="small attention">{isMe ? "Revoke your own access?" : `Revoke ${m.displayName}'s access?`}</span>
                <button class="btn sm danger" disabled={busy === `revoke:${m.principal}`}>{t("Revoke")}</button>
                <button type="button" class="btn quiet sm" onclick={() => (confirming = null)}>{t("Keep")}</button>
              </form>
            {:else}
              <button type="button" class="btn quiet sm" onclick={() => { confirming = m.principal; editing = null; }}>{t("Revoke access…")}</button>
            {/if}
          </div>
        {/if}

        {#if isMe && m.role !== "agent" && !data.me.warnings.length}
          <div class="acts"><button type="button" class="btn quiet sm" onclick={addPasskey} disabled={adding}><Icon name="key" size={13} /> {adding ? "Waiting for your passkey…" : "Add another passkey"}</button></div>
        {/if}
        {#if m.credentials.length}
          <details class="keys">
            <summary><Icon name="key" size={13} /> {t("Passkeys")}</summary>
            <ul>
              {#each m.credentials as c (c.credentialId)}
                <li>
                  <div class="k-text">
                    <span class="mono small" title={c.credentialId}>…{c.credentialId.slice(-10)}</span>
                    <span class="faint small">Added {date(c.createdAt)} · {c.lastUsedAt ? `last used ${date(c.lastUsedAt)}` : "never used"}{c.transports.length ? ` · ${c.transports.join(", ")}` : ""}</span>
                  </div>
                  {#if data.canManage}
                    <form method="POST" action="?/revokeCredential" use:enhance={act(`cred:${c.credentialId}`)}>
                      <input type="hidden" name="credentialId" value={c.credentialId} />
                      <input type="hidden" name="principal" value={m.principal} />
                      <button class="btn quiet sm" disabled={busy === `cred:${c.credentialId}`} aria-label="Revoke passkey ending {c.credentialId.slice(-10)} of {m.displayName}">{t("Revoke")}</button>
                    </form>
                  {/if}
                </li>
              {/each}
            </ul>
          </details>
        {/if}
        {#each ["change", "revoke", "revokeCredential"] as a}
          {@const msg = msgFor(a, m.principal)}
          {#if msg}<p class="small" class:error={!msg.ok} role={msg.ok ? "status" : "alert"}>{msg.text}</p>{/if}
        {/each}
      </li>
    {/each}
  </ul>

  {#if revoked.length}
    <details class="revoked">
      <summary>{revoked.length} revoked {revoked.length === 1 ? "principal" : "principals"}</summary>
      <ul>{#each revoked as m (m.principal)}<li><span>{m.displayName}</span> <span class="mono faint small">{m.principal}</span> <span class="pill clay">{t("Revoked")}</span></li>{/each}</ul>
    </details>
  {/if}
</section>

{#if data.reporting}
<section class="panel block" aria-labelledby="org-h">
  <div class="panel-head"><h2 id="org-h">{t("Reporting lines")}</h2><span class="faint small">{t("Who approves whose entries at or above the approval limit")}</span></div>
  <div class="panel-body">
    <p class="muted small lead">{t("Each person reports to a manager; the Head of Staff is at the top and reports to nobody. An entry at or above the approval limit is approved by someone up its preparer's line. The Head of Staff approves their own, and anyone nobody else can approve for does too when self-approval is on; each such approval is recorded for the auditor.")}</p>
    {#if data.canManageAdmin}
      <form method="POST" action="?/headOfStaff" class="sod" use:enhance={act("headOfStaff")}>
        <div class="field">
          <label for="head-of-staff">{t("Head of Staff")}</label>
          <select id="head-of-staff" name="headOfStaff" value={data.reporting.headOfStaff ?? ""}>
            {#each persons as p}<option value={p.principal}>{p.displayName}</option>{/each}
          </select>
          <span class="hint faint">{data.reporting.headOfStaffSet ? "Only one person holds it." : "Not chosen yet: the first superuser stands in until you choose."}</span>
        </div>
        <div class="row-end">
          {#if msgFor("headOfStaff")}{@const msg = msgFor("headOfStaff")!}<p class="small" class:error={!msg.ok} role={msg.ok ? "status" : "alert"}>{msg.text}</p>{/if}
          <button class="btn primary" disabled={busy === "headOfStaff"}>{t("Save")}</button>
        </div>
      </form>
    {:else}
      <dl class="kv"><dt>{t("Head of Staff")}</dt><dd>{nameOf(data.reporting.headOfStaff) || "Not chosen"}</dd></dl>
    {/if}
  </div>
</section>
{/if}

<section class="panel block" aria-labelledby="sod-h">
  <div class="panel-head"><h2 id="sod-h">{t("Separation of duties")}</h2></div>
  <div class="panel-body">
    <p class="muted small lead">{data.separation.requireSecondApprover
      ? "A second approver is required: period operations, and amounts at or above the limit, are approved up the preparer's reporting line, signed with a passkey over exactly what is approved. Below the limit, whoever prepares an entry may approve it."
      : "The person an entry was prepared for, by Q-Kuber or themself, approves it within their role and amount band. No manager or reviewer is needed. At or above the limit they sign with a passkey over exactly what is approved, and each such approval is recorded for the auditor."}</p>
    {#if data.canSettings}
      <form method="POST" action="?/separation" class="sod" use:enhance={act("separation")}>
        <div class="field">
          <label for="sod-limit">{forBook(t("Passkey confirmation from (₹)"))}</label>
          <input id="sod-limit" name="sodLimit" inputmode="decimal" autocomplete="off" value={limitRupees} placeholder={t("Policy default")} aria-describedby="sod-limit-hint" />
          <span id="sod-limit-hint" class="hint faint">At or above this amount the approver signs with a passkey (and, with a second approver required, it goes up the reporting line). It does not limit who may approve or how much: set that per role under <a href="/settings/authority">{t("Approval limits")}</a>. Leave empty to use each policy's own amount.</span>
        </div>
        <label class="opt solo">
          <input type="checkbox" name="requireSecondApprover" checked={!!data.separation.requireSecondApprover} aria-describedby="second-hint" />
          <span>Require a second approver<span id="second-hint" class="hint faint block-hint">{t("Off (default): whoever Q-Kuber prepared a plan for approves it. On: period operations, payment batches and amounts at or above the limit need someone else, up the preparer's reporting line.")}</span></span>
        </label>
        <label class="opt solo">
          <input type="checkbox" name="requireTwoAuthenticators" checked={!!data.separation.requireTwoAuthenticators} aria-describedby="two-hint" />
          <span>Require two passkeys for superusers and controllers<span id="two-hint" class="hint faint block-hint">{t("Their approvals of period operations and large amounts are refused until they register a second passkey, so losing one device never locks the books.")}</span></span>
        </label>
        <label class="opt solo">
          <input type="checkbox" name="emailRecovery" checked={data.separation.emailRecovery !== false} aria-describedby="email-rec-hint" />
          <span>Members can reset their passkey by email<span id="email-rec-hint" class="hint faint block-hint">{t("From the sign-in page, to the recovery email each person confirmed under Your account. The link works once, for 30 minutes, and revokes their other passkeys and devices. Off: only an operator can restore access.")}</span></span>
        </label>
        <label class="opt solo">
          <input type="checkbox" name="selfApproveFallback" checked={data.separation.selfApproveFallback !== false} aria-describedby="fallback-hint" />
          <span>Self-approval when nobody else can<span class="faint"> {t("(with a second approver required)")}</span><span id="fallback-hint" class="hint faint block-hint">{t("The Head of Staff, or a preparer with nobody up their line who may approve, approves their own entry. Each one is recorded for the auditor. Off: the entry waits until someone else may approve it.")}</span></span>
        </label>
        <label class="opt solo">
          <input type="checkbox" name="soloSuperuser" checked={data.separation.soloSuperuser ?? data.separation.soloOwner} aria-describedby="solo-hint" />
          <span>Single-superuser exception<span id="solo-hint" class="hint faint block-hint">{t("While the superuser is the only person in the workspace, they may approve their own plans. It lapses as soon as someone else joins.")}</span></span>
        </label>
        <div class="row-end">
          {#if msgFor("separation")}{@const msg = msgFor("separation")!}<p class="small" class:error={!msg.ok} role={msg.ok ? "status" : "alert"}>{msg.text}</p>{/if}
          <button class="btn primary" disabled={busy === "separation"}>{t("Save")}</button>
        </div>
      </form>
    {:else}
      <dl class="kv">
        <dt>{t("Second approver")}</dt><dd>{data.separation.requireSecondApprover ? "Required" : "Not required"}</dd>
        <dt>{t("Approval limit")}</dt><dd class="num">{limitRupees ? `${bookSymbol()}${limitRupees}` : "Policy default"}</dd>
        <dt>{t("Single-superuser exception")}</dt><dd>{(data.separation.soloSuperuser ?? data.separation.soloOwner) ? "On" : "Off"}</dd>
        <dt>{t("Two passkeys required")}</dt><dd>{data.separation.requireTwoAuthenticators ? "On" : "Off"}</dd>
        <dt>{t("Reset by email")}</dt><dd>{data.separation.emailRecovery !== false ? "On" : "Off"}</dd>
        <dt>{t("Self-approval when nobody else can")}</dt><dd>{data.separation.selfApproveFallback !== false ? "On" : "Off"}</dd>
      </dl>
    {/if}
  </div>
</section>

<style>
  .top { margin-bottom: 28px; }
  .top h1 { margin: 8px 0; }
  .top p { margin: 0; max-width: 64ch; }
  .note { margin-top: 12px !important; height: auto; padding: 4px 10px; }
  .block { margin-bottom: 28px; }
  .panel-head h2, .section-head h2 { font-size: 24px; }
  .section-head { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; margin-bottom: 12px; }
  .small { font-size: 12.5px; }
  .hint { font-size: 12px; }
  .block-hint { display: block; font-weight: 400; margin-top: 2px; }
  .lead { margin: 0 0 16px; max-width: 70ch; }
  .warn { display: flex; gap: 10px; align-items: center; flex-wrap: wrap; margin-top: 12px; padding: 10px 14px; border: 1px solid var(--clay); border-radius: 10px; font-size: 13.5px; }
  .warn :global(svg) { color: var(--clay); flex: none; }
  .mono { font-family: ui-monospace, "SF Mono", Menlo, Consolas, monospace; font-size: 12.5px; overflow-wrap: anywhere; }
  .error { color: var(--clay); margin: 0; }
  p[role="status"] { margin: 0; color: var(--text-2); }
  p.error[role="status"] { color: var(--clay); }

  input[type="checkbox"], input[type="radio"] { width: 18px; height: 18px; min-height: 0; padding: 0; margin: 0; flex: none; accent-color: var(--brass); }

  .invite { display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 16px; align-items: start; }
  .scope { border: 0; margin: 0; padding: 0; display: grid; gap: 8px; min-width: 0; }
  .scope legend { font-size: 12px; color: var(--text-2); font-weight: 600; letter-spacing: 0.02em; padding: 0; margin-bottom: 6px; }
  .opt { display: flex; gap: 10px; align-items: center; font-size: 14px; color: var(--text-2); cursor: pointer; min-height: 32px; }
  .opt.solo { align-items: flex-start; }
  .books { display: flex; flex-wrap: wrap; gap: 4px 16px; padding-left: 28px; }
  .row-end { grid-column: 1 / -1; display: flex; justify-content: flex-end; align-items: center; gap: 12px; flex-wrap: wrap; }

  .code-box { border: 1px solid rgb(var(--brass-rgb) / 0.4); background: var(--brass-wash); border-radius: var(--r-md); padding: 16px; margin-bottom: 20px; display: grid; gap: 10px; }
  .code-box p { margin: 0; }
  .code-row { display: flex; gap: 10px; align-items: center; flex-wrap: wrap; }
  .code { font-family: ui-monospace, "SF Mono", Menlo, Consolas, monospace; font-size: 17px; color: var(--brass-2); letter-spacing: 0.04em;
    background: var(--ink-0); border: 1px solid var(--line); border-radius: var(--r-sm); padding: 8px 12px; overflow-wrap: anywhere; user-select: all; flex: 1; min-width: 0; }
  .qr-pair { display: flex; gap: 14px; align-items: center; padding-top: 6px; border-top: 1px dashed rgb(var(--brass-rgb) / 0.35); }
  .qr-svg { flex: none; background: #fff; border-radius: var(--r-sm); padding: 6px; line-height: 0; }
  .qr-svg :global(svg) { display: block; width: 96px; height: 96px; }
  .qr-pair p { margin: 0; }

  .list { list-style: none; margin: 0; padding: 0; display: grid; gap: 12px; }
  .member { padding: 18px 20px; display: grid; gap: 12px; }
  .m-head { display: flex; gap: 12px; align-items: center; min-width: 0; }
  .m-id { min-width: 0; }
  .m-id h3 { font-family: var(--serif); font-size: 21px; font-weight: 500; line-height: 1.2; }
  .you { font-family: var(--sans); font-size: 13px; }
  .avatar { width: 36px; height: 36px; flex: none; border-radius: 50%; display: grid; place-items: center; background: var(--ink-3);
    color: var(--brass-2); font-family: var(--serif); font-size: 17px; border: 1px solid var(--line); }
  .pills { display: flex; flex-wrap: wrap; gap: 6px; }
  .pills .pill { max-width: 100%; overflow: hidden; text-overflow: ellipsis; }
  .acts { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
  .confirm { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
  .danger { border-color: rgb(var(--clay-rgb) / 0.5); color: var(--clay); }
  .danger:hover { background: var(--clay-wash); border-color: var(--clay); }
  .edit { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 16px; padding-top: 12px; border-top: 1px solid var(--line-soft); }
  .edit .acts { grid-column: 1 / -1; justify-content: flex-end; }

  details summary { cursor: pointer; color: var(--text-2); font-size: 13px; display: inline-flex; gap: 6px; align-items: center; min-height: 30px; border-radius: 4px; }
  details summary:hover { color: var(--text); }
  .keys ul, .revoked ul { list-style: none; margin: 8px 0 0; padding: 0; display: grid; gap: 6px; }
  .keys li { display: flex; justify-content: space-between; gap: 12px; align-items: center; padding: 8px 12px; border: 1px solid var(--line-soft); border-radius: var(--r-md); }
  .k-text { display: grid; min-width: 0; }
  .revoked { margin-top: 16px; }
  .revoked li { display: flex; gap: 10px; align-items: center; flex-wrap: wrap; font-size: 14px; color: var(--text-2); }

  .sod { display: grid; grid-template-columns: minmax(0, 280px) 1fr; gap: 20px; align-items: start; }
  .kv { display: grid; grid-template-columns: auto 1fr; gap: 6px 20px; margin: 0; }
  .kv dt { color: var(--text-2); } .kv dd { margin: 0; }

  @media (max-width: 640px) {
    .panel-head { flex-direction: column; align-items: flex-start; gap: 4px; padding: 16px 16px 10px; }
    .panel-body { padding: 0 16px 16px; }
    .member { padding: 16px; }
    .sod { grid-template-columns: minmax(0, 1fr); }
    .row-end { justify-content: stretch; }
    .row-end .btn { width: 100%; }
    .keys li { flex-direction: column; align-items: flex-start; }
  }
</style>
