import { error, fail, redirect } from "@sveltejs/kit";
import { blog, publicBlog } from "$lib/server/api";
import { pageNumber, blogError, problem } from "$lib/server/blog";
import type { Actions, PageServerLoad } from "./$types";

export const load: PageServerLoad = async ({locals, url}) => {
  if (!locals.session) error(401);
  const view = url.searchParams.get("view") ?? "mine", p = pageNumber(url);
  if (!["mine","review","authors","write"].includes(view)) error(404);
  const data = await blog(locals.session).studio(view, p).catch(blogError);
  const featured = view === "review" ? (await publicBlog.read(1, undefined, true).catch(blogError)).posts : [];
  return {...data, view, p, featured};
};

export const actions: Actions = {
  access: async ({locals, request}) => {
    if (!locals.session) error(401);
    const f = await request.formData(), enable = f.get("enable") === "yes";
    try { await blog(locals.session).author(String(f.get("author")), enable); }
    catch (e) { return problem(e); }
    return {message: enable ? "Author access granted." : "Author access revoked. Pending articles were withdrawn."};
  },
  submit: async ({locals, request}) => {
    if (!locals.session) error(401);
    const f = await request.formData();
    const title = String(f.get("title") ?? "").trim(), body = String(f.get("body") ?? "").trim(), banner = String(f.get("banner") ?? "");
    if (!title || !body) return fail(400, {problem:"Add a title and the article text.", title, body});
    try { await blog(locals.session).submit({title, body, summary: String(f.get("summary") ?? ""), alt: String(f.get("alt") ?? ""), ...(banner ? {banner} : {})}); }
    catch (e) { return problem(e, {title, body}); }
    redirect(303, "/blog/studio?view=mine");
  },
  decide: async ({locals, request}) => {
    if (!locals.session) error(401);
    const f = await request.formData(), decision = String(f.get("decision"));
    try { await blog(locals.session).moderate(String(f.get("id")), decision, String(f.get("note") ?? "")); }
    catch (e) { return problem(e); }
    return {message: decision === "publish" ? "Published to the public blog." : "Submission rejected."};
  },
};
