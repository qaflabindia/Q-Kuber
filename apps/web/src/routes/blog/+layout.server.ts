import { blog } from "$lib/server/api";
import type { LayoutServerLoad } from "./$types";

export const load: LayoutServerLoad = async ({locals, setHeaders}) => {
  setHeaders({"cache-control":"private, no-store"});
  return {rights: locals.session ? await blog(locals.session).access().catch(() => null) : null};
};
