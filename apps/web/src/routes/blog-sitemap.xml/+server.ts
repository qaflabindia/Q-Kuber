import { publicBlog } from "$lib/server/api";
import { blogError } from "$lib/server/blog";
import type { RequestHandler } from "./$types";

export const GET: RequestHandler = async ({url}) => {
  const posts = await publicBlog.sitemap().catch(blogError);
  const urls = posts.map(p => `<url><loc>${url.origin}/blog/${encodeURIComponent(p.slug)}</loc><lastmod>${p.date}</lastmod></url>`);
  return new Response(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls.join("\n")}</urlset>`,
    { headers: {"content-type":"application/xml; charset=utf-8", "cache-control":"no-cache"} });
};
