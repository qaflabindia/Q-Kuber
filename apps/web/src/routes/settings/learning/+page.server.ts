/**
 * Agent learning (AGT-32..35). The workspace's own closed loop, run inside Q-Kuber:
 * answers people rate and tool calls the agent had to correct become candidate examples; a curator
 * accepts or labels them; an optimiser run (on demand or weekly) compiles a candidate program and
 * scores it against examples it never trained on; the promotion gate blocks a regression; a second
 * System Owner approves the version that passes, and any version can be rolled back. Skills the agent
 * wrote from its own work wait here for an Admin. The core enforces every rule; this page shows the evidence.
 */
import { error, fail } from "@sveltejs/kit";
import { api, ApiError, members, type LearningProgram } from "$lib/server/api";
import type { Actions, PageServerLoad } from "./$types";

const unreachable = "Q-Kuber's ledger service isn't reachable.";
const PROGRAMS: LearningProgram[] = ["next_step", "compose", "classify"];
const program = (v: FormDataEntryValue | null) => PROGRAMS.includes(String(v) as LearningProgram) ? String(v) as LearningProgram : null;

export const load: PageServerLoad = async ({ locals }) => {
  const s = locals.session!, client = api(s);
  const me = await members(s).me().catch((e) => { throw e instanceof ApiError ? error(e.status, e.message) : error(502, unreachable); });
  const system = me.permissions.includes("agent.system"), admin = me.permissions.includes("settings.manage");
  if (!system && !admin) throw error(403, "Agent learning is reviewed by the System Owner and Admins.");
  const [overview, candidates, skills] = await Promise.all([
    client.learning(),
    client.learningExamples("candidate").catch(() => []),
    admin ? client.workspaceSkills().catch(() => null) : Promise.resolve(null),
  ]);
  // The evidence for versions waiting for a decision and the ones in use: scores, gate reasons and the instructions.
  const open = overview.artifacts.filter((a) => a.status === "candidate" || a.status === "blocked" || a.status === "active").slice(0, 6);
  const details = Object.fromEntries((await Promise.all(open.map((a) => client.learningVersion(a.id).catch(() => null)))).filter((a) => !!a).map((a) => [a!.id, a!]));
  return { overview, candidates, skills, details, system, admin, me: me.principal };
};

const problem = (e: unknown, extra: Record<string, unknown> = {}) =>
  fail(e instanceof ApiError ? (e.status >= 500 ? 502 : e.status) : 502, { ...extra, ok: false, message: e instanceof ApiError ? e.message : unreachable });

export const actions: Actions = {
  example: async ({ request, locals }) => {
    const f = await request.formData(), id = String(f.get("id") ?? ""), action = String(f.get("action") ?? "");
    if (action !== "accept" && action !== "reject") return fail(400, { id, ok: false, message: "Choose Accept or Reject." });
    const note = String(f.get("note") ?? "").trim() || undefined;
    let gold: { tool: string; args: Record<string, unknown> } | { action: "final" } | undefined;
    const tool = String(f.get("tool") ?? "").trim();
    if (tool === "final") gold = { action: "final" };
    else if (tool) {
      try { const args = JSON.parse(String(f.get("args") ?? "").trim() || "{}"); if (!args || typeof args !== "object" || Array.isArray(args)) throw new Error(); gold = { tool, args }; }
      catch { return fail(400, { id, ok: false, message: "The arguments must be a JSON object, for example {\"from\":\"2026-04-01\"}." }); }
    }
    const facts = String(f.get("facts") ?? "").split("\n").map((x) => x.trim()).filter(Boolean).slice(0, 12);
    try {
      await api(locals.session!).decideExample(id, { action, ...(gold ? { gold } : {}), ...(facts.length ? { facts } : {}), ...(note ? { note } : {}) });
      return { id, ok: true, message: action === "accept" ? "Example accepted: it joins the next run's training or regression set." : "Example rejected." };
    } catch (e) { return problem(e, { id }); }
  },
  run: async ({ request, locals }) => {
    const f = await request.formData(), p = program(f.get("program")), optimizer = f.get("optimizer") === "miprov2" ? "miprov2" : "gepa";
    if (!p) return fail(400, { ok: false, message: "Choose a program." });
    try { await api(locals.session!).startLearningRun({ program: p, optimizer }); return { ok: true, message: `Run started for ${p}. It trains on accepted examples and is scored on ones it never saw.` }; }
    catch (e) { return problem(e); }
  },
  cancel: async ({ request, locals }) => {
    const id = String((await request.formData()).get("id") ?? "");
    try { await api(locals.session!).cancelLearningRun(id); return { ok: true, message: "Run cancelled." }; } catch (e) { return problem(e); }
  },
  version: async ({ request, locals }) => {
    const f = await request.formData(), id = String(f.get("id") ?? ""), action = String(f.get("action") ?? "");
    const note = String(f.get("note") ?? "").trim();
    if (action !== "approve" && action !== "reject") return fail(400, { id, ok: false, message: "Choose Approve or Reject." });
    if (action === "reject" && note.length < 3) return fail(400, { id, ok: false, message: "Give a reason for rejecting the version." });
    try { await api(locals.session!).decideLearningVersion(id, { action, ...(note ? { note } : {}) }); return { id, ok: true, message: action === "approve" ? "Approved: this version is used from the next call." : "Version rejected." }; }
    catch (e) { return problem(e, { id }); }
  },
  rollback: async ({ request, locals }) => {
    const f = await request.formData(), p = program(f.get("program")), reason = String(f.get("reason") ?? "").trim();
    if (!p || reason.length < 3) return fail(400, { ok: false, message: "Give a reason for the rollback." });
    try { await api(locals.session!).rollbackLearning(p, reason); return { ok: true, message: `${p} rolled back to its previous version.` }; } catch (e) { return problem(e); }
  },
  settings: async ({ request, locals }) => {
    const f = await request.formData(), schedule = f.get("schedule") === "weekly" ? "weekly" : "off";
    const minNewExamples = Math.trunc(Number(f.get("minNewExamples")));
    if (!(minNewExamples >= 3 && minNewExamples <= 1000)) return fail(400, { ok: false, message: "New examples before a weekly run: 3 to 1000." });
    try { await api(locals.session!).setLearningSettings({ schedule, minNewExamples }); return { ok: true, message: "Learning schedule saved." }; } catch (e) { return problem(e); }
  },
  skill: async ({ request, locals }) => {
    const f = await request.formData(), id = String(f.get("id") ?? ""), version = Number(f.get("version")), action = String(f.get("action") ?? "");
    const mode = f.get("mode") === "auto" ? "auto" : "approve", note = String(f.get("note") ?? "").trim();
    if (action !== "approve" && action !== "reject") return fail(400, { id, ok: false, message: "Choose Approve or Reject." });
    if (action === "reject" && note.length < 3) return fail(400, { id, ok: false, message: "Give a reason for rejecting the skill." });
    try { await api(locals.session!).decideWorkspaceSkill(id, version, { action, ...(action === "approve" ? { mode } : {}), ...(note ? { note } : {}) }); return { id, ok: true, message: action === "approve" ? "Skill approved: available from the next task." : "Skill rejected." }; }
    catch (e) { return problem(e, { id }); }
  },
};
