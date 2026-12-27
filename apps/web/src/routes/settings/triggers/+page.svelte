<script lang="ts">
  import { useT } from "$lib/i18n";
  const tx = useT();
  import { enhance } from "$app/forms";
  let { data, form } = $props();
  const f = $derived(form as { id?: string; ok?: boolean; message?: string } | null | undefined);
  const who = (p: string | null) => p ? (data.people.find((x) => x.principal === p)?.name ?? p.slice(p.indexOf(":") + 1)) : "—";
  const STATUS = { active: "On", paused: "Paused", off: "Off" } as const;
</script>

<svelte:head><title>{tx("Policy triggers · Q-Kuber")}</title></svelte:head>

<header class="top">
  <p class="eyebrow">{tx("Administration · Admin")}</p>
  <h1>{tx("Policy triggers")}</h1>
  <nav aria-label={tx("Workspace settings")}><a href="/settings">{tx("Administration overview")}</a> · <a href="/orchestrator">{tx("Orchestrator")}</a> · <a href="/inbox">{tx("Inbox")}</a></nav>
  <p class="muted">{tx("Work the policies say must start by itself. Each run is a task for the person who owns the trigger, checked against their role when it starts; the agent prepares, and a person approves. A trigger never runs as anyone else: if the owner loses access it pauses with the reason. Turning one on starts from the next due date, not past ones.")}</p>
</header>

{#if f?.message}<p class="small banner" class:clay={!f.ok} class:sage={f.ok} role={f.ok ? "status" : "alert"}>{f.message}</p>{/if}

<section class="panel block">
  <div class="panel-body table-scroll">
    <table>
      <thead><tr><th>{tx("Trigger")}</th><th>{tx("When")}</th><th>{tx("Owner")}</th><th>{tx("Status")}</th><th></th></tr></thead>
      <tbody>
        {#each data.triggers as t (t.id)}
          {@const eligible = data.people.filter((p) => t.roles.includes(p.role))}
          <tr class:dim={t.status !== "active"}>
            <td><strong>{t.title}</strong><br /><span class="faint small">{t.policy} · owned by {t.roles.join(" or ")}</span></td>
            <td class="small">
              {#if t.kind === "event"}{tx("When a bank statement is imported for this book")}
              {:else if t.next}Next: {t.next.label}, due {t.next.due}; task on {t.next.runOn}{t.leadDays ? ` (${t.leadDays} days ahead)` : ""}{/if}
              {#if t.lastDue}<br /><span class="faint">Last run for {t.lastDue}{t.lastTask ? " · " : ""}{#if t.lastTask}<a href="/orchestrator#task-{t.lastTask}">{tx("task")}</a>{/if}</span>{/if}
            </td>
            <td class="small">{who(t.owner)}</td>
            <td><span class="pill" class:sage={t.status === "active"} class:clay={t.status === "paused"}>{STATUS[t.status]}</span>
              {#if t.lastError}<p class="faint small" role="note">{t.lastError}</p>{/if}</td>
            <td>
              <form method="POST" action="?/set" class="row" use:enhance>
                <input type="hidden" name="id" value={t.id} />
                <label class="sr" for="owner-{t.id}">Owner of {t.title}</label>
                <select id="owner-{t.id}" name="owner">
                  {#each eligible as p (p.principal)}<option value={p.principal} selected={p.principal === t.owner}>{p.name} ({p.role})</option>{/each}
                </select>
                <button class="btn sm" name="action" value="on" disabled={!eligible.length}>{t.status === "active" ? "Change owner" : "Turn on"}</button>
                {#if t.status === "active"}<button class="btn sm quiet" name="action" value="pause">{tx("Pause")}</button>{/if}
                {#if t.status !== "off"}<button class="btn sm quiet" name="action" value="off">{tx("Turn off")}</button>{/if}
              </form>
              {#if !eligible.length}<p class="faint small">No member with the {t.roles.join(" or ")} role has access to this book.</p>{/if}
            </td>
          </tr>
        {/each}
      </tbody>
    </table>
  </div>
</section>

<section class="panel block" aria-labelledby="notify">
  <div class="panel-body">
    <h2 id="notify">{tx("Notifications")}</h2>
    <p class="muted small">Q-Kuber puts a notification in the Inbox of the person who must act: a task that asks its owner, plans waiting for another approver, work handed to a role. You can also forward them to a chat or alerting webhook. Only the kind of work and a link leave Q-Kuber, never amounts, names or the question itself; each request is signed with the key below (header <code>x-kuber-signature</code>, HMAC-SHA256 of the body).</p>
    {#if data.notify}
      <form method="POST" action="?/webhook" class="row" use:enhance>
        <label class="sr" for="webhook">{tx("Webhook address (https)")}</label>
        <input id="webhook" name="webhook" type="url" inputmode="url" placeholder={data.notify.webhook ?? "https://hooks.example.com/…"} maxlength="500" />
        <button class="btn sm">{tx("Save")}</button>
        {#if data.notify.webhook}<button class="btn sm quiet" name="clear" value="1">{tx("Stop forwarding")}</button>{/if}
      </form>
      <p class="faint small">{data.notify.webhook ? `Forwarding to ${data.notify.webhook}` : "Not forwarded: notifications stay in Q-Kuber."}</p>
      {#if data.notify.signingKey}<details><summary class="small">{tx("Signing key")}</summary><code class="key">{data.notify.signingKey}</code></details>{/if}
    {:else}<p class="faint small">{tx("Notification settings could not be loaded.")}</p>{/if}
  </div>
</section>

<style>
  #webhook { flex: 1; min-width: 260px; padding: 6px 10px; border: 1px solid var(--line); border-radius: var(--r-sm); background: var(--ink-0); color: var(--text); font: inherit; font-size: 12.5px; }
  .key { overflow-wrap: anywhere; font-size: 12px; }
  .top { margin-bottom: 18px; } .top h1 { margin: 4px 0 6px; } .top p { margin: 0; }
  .banner { padding: 10px 14px; border-radius: var(--r-md); border: 1px solid var(--line); margin: 0 0 16px; }
  .banner.clay { background: var(--clay-wash); color: var(--clay); } .banner.sage { background: var(--sage-wash); color: var(--sage); }
  .table-scroll { overflow-x: auto; position: relative; } table { width: 100%; border-collapse: collapse; font-size: 13px; min-width: 760px; }
  th, td { text-align: left; padding: 10px; border-bottom: 1px solid var(--line-soft); vertical-align: top; } th { font-size: 11px; text-transform: uppercase; letter-spacing: 0.04em; color: var(--text-3); }
  tr.dim td:not(:last-child) { opacity: 0.7; }
  .row { display: flex; gap: 6px; flex-wrap: wrap; align-items: center; }
  select { padding: 6px 10px; border: 1px solid var(--line); border-radius: var(--r-sm); background: var(--ink-0); color: var(--text); font: inherit; font-size: 12.5px; }
  .sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
  p.small { margin: 4px 0; }
</style>
