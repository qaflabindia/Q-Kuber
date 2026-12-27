import { loadFinReport } from "$lib/server/fin-report";
import type { PageServerLoad } from "./$types";

export const load: PageServerLoad = ({ locals, url }) => loadFinReport(locals, url, "cashFlow");
