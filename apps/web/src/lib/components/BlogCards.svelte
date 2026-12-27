<script lang="ts">
  import { link, banner, excerpt, dateLabel, type Post } from "$lib/blog";
  let {posts}: {posts: Post[]} = $props();
</script>
<div class="stories">
  {#each posts as post (post.id)}
    <article>
      <a href={link(post)}>
        <img loading="lazy" width="1200" height="630" src={banner(post)} alt="" />
        <div class="byline">{post.byline} · <time datetime={post.date}>{dateLabel(post.date)}</time></div>
        <h3>{post.title}</h3>
        <p>{post.summary || excerpt(post.body)}</p>
      </a>
    </article>
  {/each}
</div>
<style>
  .stories { display:grid; grid-template-columns:repeat(auto-fill,minmax(min(100%,max(270px,29%)),1fr)); gap:36px 26px; }
  article { min-width:0; overflow-wrap:anywhere; }
  a { display:block; }
  img { width:100%; height:auto; aspect-ratio:1200/630; object-fit:cover; display:block; border-radius:var(--r-md); }
  .byline { margin:18px 0 10px; font-size:13px; color:var(--brass-2); }
  h3 { font-size:clamp(23px,2.3vw,30px); line-height:1.16; }
  a:hover h3 { color:var(--brass-2); text-decoration:underline; text-underline-offset:4px; }
  p { margin:10px 0 0; color:var(--text-2); line-height:1.6; }
</style>
