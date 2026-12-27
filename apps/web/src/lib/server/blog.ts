import { error, fail } from "@sveltejs/kit";
import { ApiError } from "./api";

export function blogError(e: unknown): never {
  if (e instanceof ApiError && e.status < 500) error(e.status, e.message);
  error(503, "The blog is temporarily unavailable.");
}
export function problem(e: unknown, fields = {}) {
  return fail(e instanceof ApiError ? e.status : 503, {
    ...fields, problem: e instanceof ApiError && e.status < 500 ? e.message : "Could not save. Try again shortly.",
  });
}
export function pageNumber(url: URL) {
  const p = Number(url.searchParams.get("p") ?? 1);
  if (!Number.isInteger(p) || p < 1 || p > 100000) error(404, "Page not found");
  return p;
}
