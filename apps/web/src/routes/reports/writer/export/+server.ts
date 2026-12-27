import { error } from "@sveltejs/kit";
import { ApiError, coreBytes } from "$lib/server/api";
import type { RequestHandler } from "./$types";

export const POST: RequestHandler = async ({locals,request}) => {
  const s = locals.session;
  if (!s?.book) error(401,"Choose a book first");
  const f = await request.formData();
  const file = f.get("upload");
  if (file && typeof file !== "string" && file.size > 250000) error(413,"Choose a CSV smaller than 250 KB");
  const strings = Object.fromEntries(["kind","from","to","format","title","account","party","period","reference"].map(k => [k,String(f.get(k) ?? "")]));
  try {
    const r = await coreBytes(s,`/books/${encodeURIComponent(s.book)}/report-writer/export`, { ...strings, columns:f.getAll("column"),
      schedule: file && typeof file !== "string" ? await file.text() : "" });
    return new Response(r.body, {headers:{"content-type":r.contentType,"content-disposition":r.disposition,"x-content-sha256":r.sha256,"cache-control":"private, no-store","x-content-type-options":"nosniff"}});
  } catch(e) {
    if (e instanceof ApiError) error(e.status,e.message);
    throw e;
  }
};
