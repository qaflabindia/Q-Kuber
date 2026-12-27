<script lang="ts">
  import { useT } from "$lib/i18n";
  const tx = useT();
  import BrandImg from "$lib/components/BrandImg.svelte";
  /** ORG-07: the page a recovery-email confirmation link opens. The code is in the fragment, never sent as part of the URL. */
  import { onMount } from "svelte";
  let phase = $state<"working" | "done" | "failed">("working"), message = $state(""), workspace = $state("");

  onMount(async () => {
    const f = new URLSearchParams(location.hash.slice(1));
    workspace = f.get("workspace") ?? "";
    const code = f.get("code") ?? "";
    history.replaceState(null, "", location.pathname);
    try {
      const r = await fetch("/signin/confirm-email/confirm", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ workspace, code }) });
      const j = await r.json().catch(() => null);
      if (!r.ok) { phase = "failed"; message = j?.message ?? "This confirmation link can't be used."; return; }
      phase = "done"; message = `${j.email} is now your recovery email. If you ever lose your passkeys, ask for a reset link on the sign-in page.`;
    } catch { phase = "failed"; message = "Q-Kuber isn't reachable right now. Try the link again in a moment."; }
  });
</script>

<svelte:head><title>{tx("Confirm recovery email · Q-Kuber")}</title></svelte:head>

<main class="wrap">
  <section class="card panel">
    <div class="brand"><BrandImg size={36} /><span>{tx("Q-Kuber")}</span></div>
    <div class="eyebrow">Recovery email{workspace ? ` · ${workspace}` : ""}</div>
    <h1>{phase === "working" ? "Confirming…" : phase === "done" ? "Confirmed" : "Not confirmed"}</h1>
    {#if message}<p class:error={phase === "failed"} class:muted={phase !== "failed"} role={phase === "failed" ? "alert" : undefined}>{message}</p>{/if}
    {#if phase !== "working"}<a class="btn primary full" href="/">{tx("Open Q-Kuber")}</a>{/if}
  </section>
</main>

<style>
  .wrap { min-height: 100vh; display: grid; place-items: center; padding: 32px 16px; background: var(--ink-0); }
  .card { padding: 36px; max-width: 460px; width: 100%; display: grid; gap: 14px; }
  .brand { display: flex; align-items: center; gap: 10px; font-family: var(--serif); font-size: 24px; margin-bottom: 12px; }
  h1 { font-size: 30px; margin: 0; }
  p { margin: 0; }
  .full { width: 100%; height: 44px; display: grid; place-items: center; }
  .error { color: var(--clay); font-size: 14px; }
</style>
