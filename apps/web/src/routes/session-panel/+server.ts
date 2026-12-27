import { json } from "@sveltejs/kit";
import { api, members, type AgentChange } from "$lib/server/api";
import type { RequestHandler } from "./$types";

/**
 * The Canvas session panel (laksh, 19 Nov 2026, after the Claude app's side panel): token usage, environment, connectors
 * and, for development, code changes, shaped for the chat's mode. `?mode=finance` (the default, also "auto") or
 * `?mode=administration` (development and instance). A section the person may not read is null with a reason; secrets
 * are never included (only whether one is stored).
 */
type Row = { name: string; value: string; ok?: boolean };
type Conn = { name: string; status: "connected" | "fallback" | "off"; detail: string };

export const GET: RequestHandler = async ({ locals, url }) => {
  const s = locals.session!, a = api(s), m = members(s);
  const development = url.searchParams.get("mode") === "administration";
  const [usage, admin, integrations, changes] = await Promise.all([
    m.agentUsage(s.book!).catch(() => null),
    m.adminSettings().catch(() => null),
    m.integrations().catch(() => null),
    development ? a.changes().catch(() => null) : Promise.resolve(null),
  ]);
  const llm = integrations?.llm as { provider?: string; config?: { model?: string } } | null | undefined;
  const effective = (integrations?.effective?.llm ?? null) as unknown;
  const providerName = llm?.provider ? `${llm.provider}${llm.config?.model ? ` · ${llm.config.model}` : ""}` : admin?.llmModel ?? null;
  const allowance = usage?.today.allowance ?? admin?.agentTokensPerDay ?? null;

  const environment: Row[] | null = admin || integrations ? (development ? [
    { name: "Mode", value: "Development & instance" },
    { name: "Development reasons with", value: admin?.developmentUsesProvider ? `The workspace's model provider${providerName ? ` (${providerName})` : ""}` : "The Docker-local model through the coding executor", ok: true },
    { name: "Code changes", value: "Proposed in a sandbox; two people approve before release" },
    { name: "Daily token allowance", value: allowance ? `${allowance.toLocaleString("en-IN")} tokens` : "No limit" },
    { name: "Rounds without progress before asking you", value: String(admin?.agentStallRounds ?? 3) },
  ] : [
    { name: "Mode", value: "Finance" },
    { name: "Model", value: providerName ?? "Not configured", ok: !!providerName },
    { name: "Model source", value: typeof effective === "string" ? effective : "workspace" },
    { name: "Book data may be processed", value: admin?.processingApproval ? `Yes, in ${admin.processingApproval.location.toUpperCase()} (approved by ${admin.processingApproval.by.split(":").pop()})` : "Not approved", ok: !!admin?.processingApproval },
    { name: "Reads scanned documents", value: admin?.llmDocumentsEnabled ? "On" : "Off" },
    { name: "Model classifies transactions", value: admin?.llmClassifyEnabled ? "On" : "Off" },
    { name: "Daily token allowance", value: allowance ? `${allowance.toLocaleString("en-IN")} tokens` : "No limit" },
  ]) : null;

  const conn = (name: string, v: { provider?: string; hasSecret?: boolean } | null | undefined, fallback: boolean): Conn =>
    v?.provider ? { name, status: "connected", detail: `${v.provider}${v.hasSecret ? " · key stored" : ""}` }
      : fallback ? { name, status: "fallback", detail: "Uses the platform's service" } : { name, status: "off", detail: "Not set up" };
  const connectors: Conn[] | null = integrations ? (development
    ? [conn("Model provider", llm, !!integrations.platform?.llmFallback), { name: "Coding executor", status: "connected", detail: admin?.developmentUsesProvider ? "Runs tests and sandboxed commands" : "Runs the Docker-local model, tests and sandboxed commands" }]
    : [conn("Model provider", llm, !!integrations.platform?.llmFallback), conn("Email (mail service)", integrations.mail, !!integrations.platform?.mailFallback),
      conn("Mailbox capture", integrations.mailbox ?? null, false), conn("SMS one-time codes", integrations.otp ?? null, false)]) : null;

  const codeChanges = changes ? changes.slice(0, 20).map((c: AgentChange) => ({ id: c.id, title: c.title, status: c.status, files: c.files.length, test: c.test.state, at: c.createdAt })) : null;
  return json({ mode: development ? "administration" : "finance", usage, environment, connectors, codeChanges,
    why: { usage: usage ? null : "Usage could not be read.", admin: admin ? null : "Environment and connectors need workspace administration rights." } },
    { headers: { "cache-control": "no-store" } });
};
