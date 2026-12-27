import { error } from "@sveltejs/kit";
import { publicBlog } from "$lib/server/api";
import { blogError } from "$lib/server/blog";
import { postId } from "$lib/blog";
import type { RequestHandler } from "./$types";

export const GET: RequestHandler = async ({params}) => {
  if (postId(params.slug) !== params.slug) error(404);
  const {jpeg} = await publicBlog.banner(params.slug).catch(blogError);
  return new Response(new Uint8Array(Buffer.from(jpeg, "base64")), {headers: {
    "content-type":"image/jpeg", "cache-control":"no-cache", "content-security-policy":"default-src 'none'",
  }});
};
