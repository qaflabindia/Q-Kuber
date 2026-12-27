<script lang="ts">
  import { useT } from "$lib/i18n";
  const t = useT();
  import { LICENCE_STATE_LABEL, LICENCE_STATE_TONE, licenceNotice, licenceState } from "$lib/licence";
  import { seatsFree } from "@kuber/contracts/organisation";

  let { data } = $props();
  const today = new Date().toISOString().slice(0, 10);
  const lstate = $derived(data.licence ? licenceState(data.licence, today) : null);
  const notice = $derived(data.licence ? licenceNotice(data.licence, today) : null);
  const ROLE: Record<string, string> = { superuser: "Superuser", admin: "Admin", system_owner: "System Owner", controller: "Controller", treasurer: "Treasurer",
    staff: "Staff", auditor: "Auditor", customer: "Customer", supplier: "Supplier", investor: "Investor", guest: "Guest", agent: "Agent" };
</script>

<svelte:head><title>{t("Administration · Q-Kuber")}</title></svelte:head>

<header class="top">
  <p class="eyebrow">Workspace · {ROLE[data.me.role] ?? data.me.role}</p>
  <h1>{t("Administration")}</h1>
  <p class="muted">{t("Who works here and what they may do, the licence, the AI models and tools Q-Kuber's agent may use, and paired devices. Financial authority (who approves what, and up to which amount) stays under Members and access, apart from these settings.")}</p>
</header>

{#if notice}<p class="banner small {notice.tone}" role="status">{notice.text} <a href="/settings/licence">{t("Licence and seats")}</a></p>{/if}

<div class="cards">
  {#if data.can.members}
    <a class="panel card" href="/settings/members">
      <h2>{t("People and access")}</h2>
      <p class="big">{data.members ?? "—"} <span class="faint small">{t("active members")}</span></p>
      {#if data.roles}<p class="small muted">{data.roles.map(([r, n]) => `${n} ${ROLE[r] ?? r}`).join(" · ")}</p>{/if}
      <p class="faint small">{t("Invite people, set roles and book access, separation of duties, passkey recovery and the periodic access review. Roles are deny by default: a role can do only what it lists.")}</p>
    </a>
  {/if}
  {#if data.licence && lstate}
    <a class="panel card" href="/settings/licence">
      <h2>Licence and seats <span class="pill {LICENCE_STATE_TONE[lstate]}">{LICENCE_STATE_LABEL[lstate]}</span></h2>
      <p class="big">{data.licence.used + data.licence.reserved}<span class="faint small">&nbsp;of {data.licence.seats ?? "unlimited"} seats taken or held</span></p>
      <p class="small muted">{data.licence.plan ?? "No plan"}{data.licence.validUntil ? ` · until ${data.licence.validUntil}` : ""}{seatsFree(data.licence) !== null ? ` · ${seatsFree(data.licence)} free` : ""}</p>
      <p class="faint small">{t("Apply a licence key from your Q-Kuber provider and see every licence change.")}</p>
    </a>
  {/if}
  {#if data.ai}
    <a class="panel card" href="/settings/admin">
      <h2>AI and models <span class="pill" class:sage={data.ai.hasAnthropicApiKey && !!data.ai.processingApproval} class:clay={!data.ai.processingApproval}>{data.ai.processingApproval ? "Processing approved" : "Not approved"}</span></h2>
      <p class="small muted">Model key {data.ai.hasAnthropicApiKey ? "configured" : "not set"}{data.ai.llmModel ? ` · ${data.ai.llmModel}` : ""}{data.ai.processingApproval ? ` · data stays in ${data.ai.processingApproval.location}` : ""}</p>
      <p class="small muted">Bill scanning {data.ai.llmDocumentsEnabled ? "on" : "off"} · Statement classification {data.ai.llmClassifyEnabled ? "on" : "off"}</p>
      <p class="faint small">{t("Nothing from the books reaches a model until a key is set and someone approves where it may be processed.")}</p>
    </a>
    <a class="panel card" href="/settings/admin#agent">
      <h2>{t("Agent limits")}</h2>
      <p class="small muted">Daily model token allowance {data.ai.agentTokensPerDay ? data.ai.agentTokensPerDay.toLocaleString("en-IN") : "no limit"} · Rounds without progress {data.ai.agentStallRounds ?? 3}</p>
      <p class="faint small">{t("The agent keeps going until a task's goal is met; these are the only brakes besides needing you.")}</p>
    </a>
  {/if}
  {#if data.tools}
    <a class="panel card" href="/settings/tools">
      <h2>{t("Agent tools")}</h2>
      <p class="big">{data.tools.total - data.tools.off} <span class="faint small">of {data.tools.total} registered tools on here</span></p>
      <p class="faint small">{t("Switch a registered tool off for this workspace, with a reason. Every call is still checked against the person's own role.")}</p>
    </a>
  {/if}
  {#if data.can.settings}
    <a class="panel card" href="/settings/triggers">
      <h2>{t("Policy triggers")}</h2>
      <p class="faint small">{t("Start the agent's work on GST, TDS, PF and advance-tax due dates, at each period end and when a bank statement arrives, owned by the right person.")}</p>
    </a>
  {/if}
  {#if data.can.settings}
    <a class="panel card" href="/settings/skills">
      <h2>{t("Agent skills")}</h2>
      <p class="faint small">{t("Imported skills start in Deny. Choose Approve (ask before each use) or Auto, and decide pending skill requests.")}</p>
    </a>
  {/if}
  {#if data.can.settings || data.can.tools}
    <a class="panel card" href="/settings/learning">
      <h2>{t("Agent learning")}</h2>
      <p class="faint small">{t("Review what the agent learnt from this workspace's work: examples, runs, new versions held back by the regression gate, and skills it wrote. A second person approves each change, and any version can be rolled back.")}</p>
    </a>
  {/if}
  {#if data.devices !== null}
    <a class="panel card" href="/settings/admin#devices-h">
      <h2>{t("Devices")}</h2>
      <p class="big">{data.devices} <span class="faint small">{t("paired devices")}</span></p>
      <p class="faint small">{t("Phones and tablets signed in with a device key. Revoke one that is lost.")}</p>
    </a>
  {/if}
  {#if data.can.settings}
    <a class="panel card" href="/settings/organisation">
      <h2>{t("Organisation")}</h2>
      <p class="faint small">{t("Legal identity, registrations, territory, reporting framework, fiscal year and the finance modules this workspace runs.")}</p>
    </a>
  {/if}
  {#if data.can.instance}
    <a class="panel card" href="/settings/instance">
      <h2>{t("Instance control")}</h2>
      <p class="faint small">{t("The running services of this Q-Kuber deployment, and exact operations approved with your passkey.")}</p>
    </a>
  {/if}
  {#if data.me.platformOperator}
    <a class="panel card op" href="/settings/platform">
      <h2>{t("Platform console")}</h2>
      <p class="faint small">{t("Every workspace on this deployment, its licence and seat use. Set licences for other workspaces.")}</p>
    </a>
  {/if}
</div>

<style>
  .top { margin-bottom: 18px; } .top h1 { margin: 4px 0 6px; } .top p { margin: 0; max-width: 820px; }
  .banner { padding: 10px 14px; border-radius: var(--r-md); border: 1px solid var(--line); margin: 0 0 16px; }
  .banner.brass { background: var(--brass-wash); color: var(--brass-2); } .banner.clay { background: var(--clay-wash); color: var(--clay); }
  .cards { display: grid; grid-template-columns: repeat(auto-fill, minmax(280px, 1fr)); gap: 14px; }
  .card { display: grid; align-content: start; gap: 6px; padding: 18px 20px; color: inherit; text-decoration: none; transition: border-color 0.15s; }
  .card:hover { border-color: var(--line-strong); }
  .card h2 { font-size: 16px; margin: 0 0 4px; display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
  .card p { margin: 0; }
  .big { font-size: 22px; font-weight: 700; }
  .op { border-color: rgb(var(--brass-rgb) / 0.4); }
</style>
