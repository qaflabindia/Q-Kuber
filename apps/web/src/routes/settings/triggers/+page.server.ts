/**
 * Policy triggers (AGT-23): an Admin turns on the work the policies say must start by itself (GST,
 * TDS, PF/ESI and advance-tax due dates, each period end, a new bank statement) and names the person
 * who owns it. Each run is an ordinary agent task for that person, checked against their role then.
 */
import { error, fail } from "@sveltejs/kit";
import { ApiError, api, members } from "$lib/server/api";
import type { Actions, PageServerLoad } from "./$types";

const unreachable = "Q-Kuber's ledger service isn't reachable.";

export const load: PageServerLoad = async ({ locals }) => {
  const s = locals.session!, m = members(s);
  const me = await m.me().catch((e) => { throw e instanceof ApiError ? error(e.status, e.message) : error(502, unreachable); });
  if (!me.permissions.includes("settings.manage")) throw error(403, "Policy triggers are managed by an Admin.");
  const [triggers, people, notify] = await Promise.all([api(s).triggers(s.book!), m.list(), api(s).notificationSettings().catch(() => null)]);
  return { triggers, notify, people: people.filter((p) => p.status === "active" && (p.books === null || p.books.includes(s.book!))).map((p) => ({ principal: p.principal, role: p.role, name: p.displayName })) };
};

export const actions: Actions = {
  set: async ({ request, locals }) => {
    const f = await request.formData();
    const id = String(f.get("id") ?? ""), action = String(f.get("action") ?? "") as "on" | "pause" | "off", owner = String(f.get("owner") ?? "") || undefined;
    if (!["on", "pause", "off"].includes(action)) return fail(400, { id, message: "Unknown action." });
    try {
      const t = await api(locals.session!).setTrigger(locals.session!.book!, id, { action, owner: action === "on" ? owner : undefined });
      return { id, ok: true, message: `${t.title} ${action === "on" ? `is on, owned by ${t.owner}` : action === "pause" ? "is paused" : "is off"}.` };
    } catch (e) { return fail(e instanceof ApiError ? (e.status >= 500 ? 502 : e.status) : 502, { id, message: e instanceof ApiError ? e.message : unreachable }); }
  },
  webhook: async ({ request, locals }) => {
    const f = await request.formData();
    const url = String(f.get("webhook") ?? "").trim();
    if (!f.get("clear") && !url) return fail(400, { id: "webhook", message: "Enter an https address for the webhook." });
    try {
      const r = await api(locals.session!).setNotificationSettings(f.get("clear") ? null : url);
      return { id: "webhook", ok: true, message: r.webhook ? `Notifications are forwarded to ${r.webhook}.` : "Notifications stay in Q-Kuber; nothing is forwarded." };
    } catch (e) { return fail(e instanceof ApiError ? (e.status >= 500 ? 502 : e.status) : 502, { id: "webhook", message: e instanceof ApiError ? e.message : unreachable }); }
  },
};
