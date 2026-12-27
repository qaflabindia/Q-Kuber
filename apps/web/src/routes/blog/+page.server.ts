import { error } from "@sveltejs/kit";
import { publicBlog } from "$lib/server/api";
import { pageNumber, blogError } from "$lib/server/blog";
import type { PageServerLoad } from "./$types";

export const load: PageServerLoad = async ({url}) => {
  const p = pageNumber(url);
  const {posts, more} = await publicBlog.read(p).catch(blogError);
  if (p > 1 && !posts.length) error(404);
  return {posts, more, p};
};
