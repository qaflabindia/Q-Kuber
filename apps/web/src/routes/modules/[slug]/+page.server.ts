/** A finance module that is switched on but still being built: what it will do, what it needs, which requirements track it. */
import { error } from "@sveltejs/kit";
import { FINANCE_MODULES, financeModule, moduleEnabled } from "@kuber/contracts/organisation";
import { members } from "$lib/server/api";
import type { PageServerLoad } from "./$types";

export const load: PageServerLoad = async ({ params, locals }) => {
  const m = FINANCE_MODULES.find((x) => (x.paths as readonly string[]).includes(`/modules/${params.slug}`));
  if (!m) throw error(404, "No such module.");
  const org = await members(locals.session!).organisation().catch(() => null);
  return { module: { ...m, needs: m.needs.map((n) => financeModule(n)!.label) }, enabled: moduleEnabled(org?.profile ?? null, m.id) };
};
