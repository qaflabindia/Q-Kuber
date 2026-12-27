import { error, fail, redirect } from "@sveltejs/kit";
import { blog, publicBlog } from "$lib/server/api";
import { link, postId } from "$lib/blog";
import { pageNumber, blogError, problem } from "$lib/server/blog";
import type { Actions, PageServerLoad } from "./$types";

export const load: PageServerLoad = async ({params, url}) => {
  const id = postId(params.slug);
  if (!id) error(404);
  const p = pageNumber(url);
  const {post, posts, more} = await publicBlog.read(p, id).catch(blogError);
  if (!post || (p > 1 && !posts.length)) error(404);
  if (params.slug !== post.slug) redirect(308, link(post) + url.search);
  return {post, comments: posts, more, p};
};

export const actions: Actions = {
  comment: async ({locals, params, request}) => {
    const parentId = postId(params.slug);
    if (!locals.session || !parentId) error(403);
    const body = String((await request.formData()).get("body") ?? "").trim();
    if (!body || body.length > 2000) return fail(400, {problem:"Write a comment of up to 2,000 characters."});
    try { await blog(locals.session).submit({parentId, body}); }
    catch (e) { return problem(e); }
    return {message:"Comment sent for review. It will appear here after approval."};
  },
  remove: async ({locals, request, params}) => {
    if (!locals.session) error(403);
    const f = await request.formData(), id = String(f.get("id"));
    try { await blog(locals.session).moderate(id, "remove", String(f.get("note") ?? "")); }
    catch (e) { return problem(e); }
    if (id === postId(params.slug)) redirect(303, "/blog");
    return {message:"Comment removed."};
  },
  feature: async ({locals, request, params}) => {
    const id = postId(params.slug);
    if (!locals.session || !id) error(403);
    const slot = Number((await request.formData()).get("slot"));
    try { await blog(locals.session).feature(id, slot || null); }
    catch (e) { return problem(e); }
    return {message: slot ? "Featured on the homepage." : "Featured position cleared."};
  },
};
