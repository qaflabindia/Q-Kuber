<script lang="ts">
  import {enhance} from "$app/forms";
  import {dateLabel, link} from "$lib/blog";
  import Banner from "./Banner.svelte";
  let {data, form} = $props();
  const names: Record<string,string> = {mine:"My submissions", review:"Superbook moderation", authors:"Blog authors", write:"Write a post"};
  let title = $state(""), busy = $state(false), saving = $state(false);
</script>
<svelte:head><title>{names[data.view]} | Q-Kuber Blog</title></svelte:head>
<div class="reading">
  <p class="eyebrow">Q-Kuber Blog</p>
  <h1>{names[data.view]}</h1>
  {#if form?.problem}<p class="attention notice" role="alert">{form.problem}</p>{/if}
  {#if form?.message}<p class="in notice" role="status">{form.message}</p>{/if}
  {#if data.view === "authors"}
    <p class="muted">Choose who can submit articles from this workspace. Superbook approval is required before anything goes public. Revoking access withdraws pending articles.</p>
    {#each data.authors as a (a.principal)}
      <form class="person" method="POST" action="?/access" use:enhance>
        <input type="hidden" name="author" value={a.principal} />
        <div><strong>{a.name}</strong><div class="muted">{a.principal}</div></div>
        <button class="btn" name="enable" value={a.enabled ? "no" : "yes"}>{a.enabled ? "Revoke access" : "Allow posts"}</button>
      </form>
    {:else}<p>No eligible members.</p>{/each}
  {:else if data.view === "write"}
    <p>After Superbook approval, anyone on the web can read this post under the name <strong>{data.rights.byline}</strong>. Keep client and workspace information private.</p>
    <form class="editor" method="POST" action="?/submit" use:enhance={() => {
      saving = true;
      return async ({update})=>{saving=false; await update({reset:false});};
    }}>
      <label>Title<input name="title" bind:value={title} maxlength="160" required placeholder="Give readers a clear headline" /></label>
      <label>Short summary (optional)
        <textarea name="summary" maxlength="160" rows="2" placeholder="Describe the article for search results, social previews and the homepage."></textarea>
      </label>
      <div><Banner {title} bind:busy /></div>
      <label>Article<textarea name="body" required rows="14" maxlength="20000" placeholder="Write your article here. Use blank lines to separate paragraphs."></textarea></label>
      <div><button class="btn primary" disabled={busy || saving}>{saving ? "Submitting…" : "Submit for review"}</button></div>
    </form>
  {:else}
    {#if data.view === "review"}
      <section class="panel pad">
        <h2>Homepage selections</h2>
        <p class="muted">Open a published article to assign or clear a position. Empty positions use the latest articles.</p>
        {#each [1,2,3] as n}
          {@const choice = data.featured.find(post => post.slot === n)}
          <p>{n}. {#if choice}<a href={link(choice)}>{choice.title}</a>{:else}Automatic{/if}</p>
        {/each}
      </section>
      <h2>Waiting for review</h2>
      <p class="muted">Check the byline, text and banner before publishing. Everything you approve will be public.</p>
    {:else if !data.rights.write}
      <p class="muted">Your workspace admin can enable article submissions. You can follow your comments here.</p>
    {/if}
    {#each data.posts as post (post.id)}
      <article>
        <div class="eyebrow">{post.parentId ? "Comment" : "Article"} · {post.status}</div>
        {#if post.title}<h2>{post.title}</h2>{/if}
        <p class="muted">{post.byline} · {dateLabel(post.date)} {post.workspace ? " · " + post.workspace : ""}</p>
        {#if post.summary}<p><strong>Summary</strong> · {post.summary}</p>{/if}
        {#if post.alt}<p><strong>Image description</strong> · {post.alt}</p>{/if}
        {#if post.preview}<img class="cover" alt="Submitted banner" src={"data:image/jpeg;base64," + post.preview} />{/if}
        <p class="prose">{post.body}</p>
        {#if post.note}<p class="notice">Moderator feedback — {post.note}</p>{/if}
        {#if post.parentId || post.status === "published"}<a href={link(post)} target="_blank" rel="noopener">Open article ↗</a>{/if}
        {#if data.view === "review"}
          <form method="POST" action="?/decide" use:enhance>
            <input type="hidden" name="id" value={post.id} />
            <input name="note" aria-label="Private note to the author" placeholder="Private note to the author (optional)" maxlength="500" />
            <div class="actions">
              <button class="btn primary" name="decision" value="publish">Approve and publish</button>
              <button class="btn" name="decision" value="reject">Reject</button>
            </div>
          </form>
        {/if}
      </article>
    {:else}<p class="panel pad">{data.view === "review" ? "No submissions waiting for review." : "No submissions yet."}</p>{/each}
    <nav class="paging" aria-label="Submission pages">
      {#if data.p > 1}<a href={"?view="+data.view+"&p="+(data.p-1)}>← Previous</a>{/if}
      {#if data.more}<a href={"?view="+data.view+"&p="+(data.p+1)}>Next →</a>{/if}
    </nav>
  {/if}
</div>
<style>
  h1 { margin-bottom:28px; }
  h2 { margin-top:12px; }
  article, .person { border-top:1px solid var(--line); padding:24px 0; }
  .person { display:flex; justify-content:space-between; gap:14px; align-items:center; flex-wrap:wrap; }
  .editor { display:grid; gap:24px; margin-top:32px; }
  input, textarea { margin-top:8px; }
  textarea { line-height:1.6; }
  article form { margin-top:16px; }
  a { color:var(--brass-2); text-decoration:underline; }
</style>
