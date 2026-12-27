import { error } from "@sveltejs/kit";
import { api, type ReportingStepRecord } from "$lib/server/api";
import type { PageServerLoad } from "./$types";

const iso = (s: string | null) => !!s && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(new Date(`${s}T00:00:00.000Z`).getTime());

export const load: PageServerLoad = async ({ locals, url }) => {
  const session = locals.session!;
  const groups = await api(session).groups();
  const groupId = url.searchParams.get("group") ?? groups[0]?.groupId ?? "";
  const periodEnd = url.searchParams.get("periodEnd") ?? locals.accounting!.to;
  if (!groupId) return { groups, groupId, periodEnd, steps: [] as { record: ReportingStepRecord; step: null; verified: boolean }[] };
  if (!iso(periodEnd)) error(400, "Choose a valid reporting date.");
  const records = await api(session).reportingSteps(groupId, periodEnd);
  const steps = await Promise.all(records.map((record) => api(session).reportingStep(groupId, record.stepId)));
  return { groups, groupId, periodEnd, steps };
};

