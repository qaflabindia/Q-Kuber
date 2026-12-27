<script lang="ts">
  import { useT } from "$lib/i18n";
  const t = useT();
  import { enhance } from "$app/forms";
  import Icon from "$lib/components/Icon.svelte";
  import { date } from "$lib/format";
  import type { AccessReviewItem } from "$lib/server/api";

  let { data, form } = $props();
  const f = $derived(form as { itemId?: string; ok?: boolean; message?: string } | null);
  let busy = $state(false);
  const submit = () => { busy = true; return async ({ update }: { update: (o?: { reset?: boolean }) => Promise<void> }) => { busy = false; await update({ reset: false }); }; };
  const r = $derived(data.report);
  const DECISION: Record<string, string> = { appropriate: "Appropriate", revoke: "Revoke access", investigate: "Investigate", accepted: "Accepted risk" };
  const sections = $derived(r ? [
    { key: "removed", title: "Members removed", items: r.removed },
    { key: "dormant", title: `No sign-in for ${r.dormantDays} days`, items: r.dormant },
    { key: "roles", title: "Role and book-access changes", items: r.roleChanges },
    { key: "changes", title: "Other identity changes", items: r.changes },
  ] : []);
  const describe = (i: AccessReviewItem) => Object.entries(i.detail).filter(([, v]) => v !== null && v !== undefined && typeof v !== "object").map(([k, v]) => `${k}: ${v}`).join(" · ");
  const mine = (i: AccessReviewItem) => i.subject === data.principal || i.actor === data.principal;
</script>

<svelte:head><title>{t("Access review · Q-Kuber")}</title></svelte:head>

<header class="top">
  <div class="eyebrow">{t("Administration")}</div>
  <h1>{t("Access review")}</h1>
  <p class="muted">{t("The periodic review of who can do what: members removed, people who have not signed in, role and book-access changes, and every other change to identity, authority and settings. Record a decision on each item with a note. Nobody reviews a change about themselves or one they made.")}</p>
</header>

<form method="GET" class="filters panel pad">
  <div class="field"><label for="a-since">{t("Changes since")}</label><input id="a-since" type="date" name="since" value={data.since} /></div>
  <div class="field"><label for="a-days">{t("Dormant after (days)")}</label><input id="a-days" type="number" min="1" max="3650" name="dormantDays" value={data.dormantDays} /></div>
  <button class="btn quiet">{t("Show")}</button>
</form>

{#if data.error}<p class="error" role="alert"><Icon name="alert" size={15} /> {data.error}</p>{/if}
{#if r}
  <section class="panel pad summary">
    <div><strong class="num">{r.items}</strong> <span class="small faint">items since {date(r.since.slice(0, 10))}</span></div>
    <div class:bad={r.unreviewed > 0}><strong class="num">{r.unreviewed}</strong> <span class="small faint">{t("without a decision")}</span></div>
  </section>
  {#each sections as sec (sec.key)}
    <section class="panel pad">
      <h2>{sec.title} <span class="faint small">({sec.items.length})</span></h2>
      {#each sec.items as i (i.itemId)}
        <div class="item">
          <div class="row">
            <strong>{i.subject ?? "workspace"}</strong>
            <span class="faint small">{i.type}{i.actor ? ` by ${i.actor}` : ""} · {date(i.at.slice(0, 10))}</span>
            {#if i.disposition}<span class="tag" class:bad={i.disposition.decision === "revoke" || i.disposition.decision === "investigate"}>{DECISION[i.disposition.decision]}</span>{:else}<span class="tag bad">{t("No decision")}</span>{/if}
          </div>
          {#if describe(i)}<p class="small faint">{describe(i)}</p>{/if}
          {#if i.disposition}<p class="small">“{i.disposition.note}” · {i.disposition.reviewer}, {date(i.disposition.decidedAt.slice(0, 10))}</p>{/if}
          {#if f?.itemId === i.itemId && f.message}<p class={f.ok ? "ok small" : "error small"} role={f.ok ? "status" : "alert"}>{f.message}</p>{/if}
          {#if data.canDecide && !mine(i)}
            <form method="POST" action="?/decide" use:enhance={submit} class="decide">
              <input type="hidden" name="itemId" value={i.itemId} />
              <select name="decision" aria-label={t("Decision")}>{#each Object.entries(DECISION) as [k, v] (k)}<option value={k} selected={i.disposition?.decision === k}>{v}</option>{/each}</select>
              <input name="note" aria-label={t("Note")} placeholder={t("Why")} required minlength="3" maxlength="2000" />
              <button class="btn quiet" disabled={busy}>{i.disposition ? "Change decision" : "Record decision"}</button>
            </form>
          {:else if mine(i)}<p class="small faint">{t("Someone else reviews this item: it is about you or a change you made.")}</p>{/if}
        </div>
      {:else}<p class="muted small">{t("Nothing in this period.")}</p>{/each}
    </section>
  {/each}
{/if}

<style>
  .pad { padding: 18px 22px; }
  .panel + .panel, .filters + .panel, .panel + .error { margin-top: 14px; }
  .pad h2 { font-size: 20px; margin-bottom: 8px; }
  .filters { display: flex; flex-wrap: wrap; align-items: flex-end; gap: 12px 16px; }
  .filters .field { flex: 0 1 220px; min-width: 0; }
  .summary { display: flex; gap: 2rem; flex-wrap: wrap; }
  .summary .bad strong { color: var(--danger, #b42318); }
  .item { padding: .6rem 0; border-top: 1px solid var(--line, #eaecf0); overflow-wrap: anywhere; min-width: 0; }
  .decide select, .decide input { min-width: 0; max-width: 100%; }
  .decide input { flex: 1 1 10rem; }
  .item:first-of-type { border-top: 0; }
  .row { display: flex; gap: .6rem; align-items: center; flex-wrap: wrap; }
  .decide { display: flex; gap: .4rem; flex-wrap: wrap; margin-top: .3rem; }
  .tag.bad { background: var(--danger-soft, #fee4e2); color: var(--danger, #b42318); }
</style>
