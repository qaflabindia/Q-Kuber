<script lang="ts">
  import BrandImg from "$lib/components/BrandImg.svelte";
  import { page } from "$app/state";
  let {data, children} = $props();
  const studio = $derived(page.url.pathname === "/blog/studio");
  const view = $derived(studio ? page.url.searchParams.get("view") ?? "mine" : "");
</script>

<div class="blog">
  <header>
    <a class="brand" href="/" data-sveltekit-reload><BrandImg size={36} /> Q-Kuber</a>
    <nav aria-label="Blog">
      <a class:on={!studio} href="/blog">Blog</a>
      {#if data.rights}
        <a class:on={view === "mine"} href="/blog/studio?view=mine">My submissions</a>
        {#if data.rights.manage}<a class:on={view === "authors"} href="/blog/studio?view=authors">Authors</a>{/if}
        {#if data.rights.moderate}<a class:on={view === "review"} href="/blog/studio?view=review">Moderation</a>{/if}
        {#if data.rights.write}<a class="btn primary" href="/blog/studio?view=write">Write a post</a>{/if}
        <a class="btn" href="/">Workspace</a>
      {:else}
        <a href="/help">Help</a>
        <a class="btn primary" href={"/signin?next=" + encodeURIComponent(page.url.pathname)}>Sign in</a>
      {/if}
    </nav>
  </header>
  <main id="main">{@render children()}</main>
  <footer><span>Q-Kuber by QAF Lab India</span><a href="/help">Help centre</a></footer>
</div>

<style>
  .blog { width: min(1160px, 100%); margin: auto; padding-inline: clamp(16px, 4vw, 44px); overflow-wrap: anywhere; }
  header, nav, footer, .brand, .blog :global(.actions) { display:flex; align-items:center; gap:16px; flex-wrap:wrap; }
  header, footer { justify-content:space-between; padding-block:22px; color:var(--text-2); }
  header { border-bottom:1px solid var(--line); padding-right:50px; }
  nav { gap:12px 20px; font-size:14px; }
  .brand { color:var(--text); font:26px var(--serif); gap:10px; }
  a.on, a:not(.btn):hover { color:var(--brass-2); }
  main { min-height:65vh; padding-block:clamp(30px, 5vw, 68px); }
  footer { border-top:1px solid var(--line); font-size:14px; }
  .blog :global(.reading) { max-width:760px; margin:auto; }
  .blog :global(.eyebrow) { color:var(--brass-2); }
  .blog :global(.actions) { gap:10px; margin-top:16px; }
  .blog :global(.prose) { white-space:pre-wrap; line-height:1.75; }
  .blog :global(.notice) { border-left:3px solid currentColor; padding:8px 16px; }
  .blog :global(.cover) { width:100%; aspect-ratio:1200 / 630; object-fit:cover; border-radius:var(--r-md); display:block; }
  .blog :global(.paging) { display:flex; gap:18px; margin-top:32px; color:var(--brass-2); }
  @media(max-width:660px) { header { padding-right:0; } nav { width:100%; gap:12px; } }
</style>
