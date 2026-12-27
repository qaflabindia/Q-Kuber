<script lang="ts">
  import {page} from "$app/state";
  import {banner, link, excerpt, dateLabel} from "$lib/blog";
  let {data, form} = $props();
  const post = $derived(data.post);
  const canonical = $derived(page.url.origin + link(post));
  const image = $derived(page.url.origin + banner(post));
  const description = $derived(post.summary || excerpt(post.body));
  const ld = $derived(JSON.stringify({
    "@context":"https://schema.org", "@type":"BlogPosting", mainEntityOfPage:canonical, url:canonical,
    headline:post.title, description, image:[image], datePublished:post.date,
    author:{"@type":"Person", name:post.byline}, publisher:{"@type":"Organization", name:"Q-Kuber", url:page.url.origin + "/"},
  }).replace(/</g,"\\u003c"));
</script>
<svelte:head>
  <title>{post.title} | Q-Kuber Blog</title>
  <link rel="canonical" href={canonical} />
  <meta name="description" content={description} />
  <meta name="robots" content="max-image-preview:large" />
  <meta property="og:type" content="article" />
  <meta property="og:url" content={canonical} />
  <meta property="og:title" content={post.title} />
  <meta property="og:description" content={description} />
  <meta property="og:image" content={image} />
  <meta property="og:image:width" content="1200" />
  <meta property="og:image:height" content={post.hasBanner ? "630" : "627"} />
  <meta property="og:image:alt" content={post.alt || post.title} />
  <meta property="article:published_time" content={post.date} />
  <meta name="twitter:title" content={post.title} />
  <meta name="twitter:description" content={description} />
  <meta name="twitter:image" content={image} />
  <meta name="twitter:image:alt" content={post.alt || post.title} />
  {@html `<script type="application/ld+json">${ld}</` + "script>"}
</svelte:head>

{#snippet remove(id: string, item: string)}
  {#if data.rights?.moderate}
    <details>
      <summary>Remove {item}</summary>
      <form method="POST" action="?/remove" class="actions">
        <input type="hidden" name="id" value={id} />
        <input name="note" aria-label="Reason for removal" maxlength="500" placeholder="Optional note to the author" />
        <button class="btn">Confirm removal</button>
      </form>
    </details>
  {/if}
{/snippet}

<div class="reading">
  <article>
    <a class="eyebrow" href="/blog">← Q-Kuber Blog</a>
    <h1>{post.title}</h1>
    <p class="muted">{post.byline} · <time datetime={post.date}>{dateLabel(post.date)}</time> · {Math.max(1, Math.ceil(post.body.split(/\s+/).length / 220))} min read</p>
    {#if post.summary}<p class="standfirst">{post.summary}</p>{/if}
    <img class="cover" src={banner(post)} alt={post.alt || ""} width="1200" height="630" />
    <div class="prose">{post.body}</div>
  </article>
  {#if data.rights?.moderate}
    <aside class="panel pad">
      <strong>Superbook moderation</strong>
      <form method="POST" action="?/feature" class="actions">
        <select name="slot" aria-label="Homepage position" value={String(post.slot ?? 0)}>
          <option value="0">No featured position</option>
          {#each [1,2,3] as n}<option value={String(n)}>Homepage position {n}</option>{/each}
        </select>
        <button class="btn">Save position</button>
        <a href="/blog/studio?view=review">View selections</a>
      </form>
      {@render remove(post.id, "article")}
    </aside>
  {/if}
  <section id="comments">
    {#if form?.message}<p class="notice in" role="status">{form.message}</p>{/if}
    {#if form?.problem}<p class="notice attention" role="alert">{form.problem}</p>{/if}
    <h2>Comments</h2>
    {#if data.rights?.comment}
      <form method="POST" action="?/comment#comments">
        <label>Comment as <strong>{data.rights.byline}</strong>
          <textarea name="body" rows="3" maxlength="2000" required placeholder="Join the discussion"></textarea>
        </label>
        <p class="muted">Your name and comment will be public after review. Leave out private or client information.</p>
        <button class="btn primary">Submit for review</button>
      </form>
    {:else if data.session}
      <p>Use a personal account to comment.</p>
    {:else}
      <a class="btn" href={"/signin?next=" + encodeURIComponent(link(post))}>Sign in to comment</a>
    {/if}
    {#each data.comments as c (c.id)}
      <div class="comment" id={c.id}>
        <strong>{c.byline}</strong> · <time class="muted" datetime={c.date}>{dateLabel(c.date)}</time>
        <p class="prose">{c.body}</p>
        {@render remove(c.id, "comment")}
      </div>
    {:else}<p class="muted">No comments yet.</p>{/each}
    <nav class="paging" aria-label="Comment pages">
      {#if data.p > 1}<a href={link(post) + "?p=" + (data.p - 1) + "#comments"}>Newer comments</a>{/if}
      {#if data.more}<a href={link(post) + "?p=" + (data.p + 1) + "#comments"}>Older comments</a>{/if}
    </nav>
  </section>
</div>
<style>
  h1 { font-size:clamp(36px,5vw,56px); margin:24px 0 12px; }
  .standfirst { font: 24px/1.45 var(--serif); color:var(--text-2); }
  article .prose { font-size:clamp(17px,2vw,19px); margin-bottom:38px; }
  img.cover { margin-block:28px; height:auto; }
  section, .comment { border-top:1px solid var(--line); margin-top:32px; padding-top:24px; }
  h2 { margin-bottom:20px; font-size:30px; }
  summary, aside a { cursor:pointer; color:var(--brass-2); }
  details { margin-top:12px; }
  select { width:auto; max-width:100%; }
  textarea { margin-top:8px; display:block; }
</style>
