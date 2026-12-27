/**
 * Drafts the agent prepares through Q-Kuber's own API, as the person (AGT-39). Which requests are
 * allowed is plain text, read at runtime from draft-actions.md: adding a kind of draft is an edit
 * to that file, not code. Every action only creates or edits a draft, or submits it for approval;
 * the hard lines below refuse approvals, postings and payments whatever the file says.
 */
import { readFileSync } from "node:fs";
import { z } from "zod";
import type { Cell } from "../cell.ts";
import type { ToolSpec, Who } from "../tools.ts";

export type ApiWriter = (req: { tenant: string; principal: string; method: "POST" | "PUT" | "PATCH"; path: string; body: unknown }) => Promise<{ status: number; body: string }>;
export interface DraftAction { id: string; method: "POST" | "PUT" | "PATCH"; path: string; what: string }

/** Never an agent action, whatever draft-actions.md lists: deciding, approving, posting, paying, deleting, closing. */
export const NEVER_DRAFT = /\/(decide|approve|approvals?|ratify|commit|post|execute|pay|payments?|close|reopen|delete|revoke|keys?|secrets?|passkeys?|members|settings)(\/|$|\?)/i;
const LINE = /^-\s+([a-z0-9][a-z0-9-]{1,63}):\s+(POST|PUT|PATCH)\s+(\/v1\/tenants\/\{tenant\}\/books\/\{book\}\/[^\s]+)\s+[—-]\s+(.+)$/;

export function draftActions(text?: string): DraftAction[] {
  let src = text;
  if (src === undefined) { try { src = readFileSync(new URL("./draft-actions.md", import.meta.url), "utf8"); } catch { return []; } }
  const out: DraftAction[] = [];
  for (const raw of src.split("\n")) {
    const m = LINE.exec(raw.trim());
    if (!m || NEVER_DRAFT.test(m[3]!)) continue;
    out.push({ id: m[1]!, method: m[2] as DraftAction["method"], path: m[3]!, what: m[4]!.trim() });
  }
  return out;
}

const Id = z.string().regex(/^[A-Za-z0-9_.:-]{1,120}$/, "a draft id");
const Input = z.object({ action: z.string().min(2).max(64), id: Id.optional(), body: z.record(z.string(), z.unknown()).default({}) });

export function draftTools(cell: Cell, who: Who, write: ApiWriter | null, text?: string): ToolSpec[] {
  const actions = draftActions(text);
  if (!write || !actions.length) return [];
  const list = actions.map((a) => `${a.id}: ${a.what}`).join("; ");
  return [{
    name: "kuber_prepare_draft", title: "Prepare a draft for approval",
    description: `Set something up in Q-Kuber as a draft that a person approves, for example a budget for next year built from the figures you worked out. Actions (from draft-actions.md): ${list}. `
      + "Give the action id, the draft id for actions on an existing draft, and the request body. It runs as the person in this book and only creates, edits or submits drafts; nothing is approved, posted or paid. Tell the person what now waits for approval.",
    inputSchema: { type: "object", properties: { action: { type: "string", enum: actions.map((a) => a.id) }, id: { type: "string", description: "The draft's id, for actions on an existing draft (:id)" },
      body: { type: "object", description: "The request body the action needs" } }, required: ["action", "body"] },
    readOnly: false,
    async run(args) {
      const i = Input.parse(args);
      const a = actions.find((x) => x.id === i.action);
      if (!a) throw new Error(`no draft action ${i.action}; the actions are ${actions.map((x) => x.id).join(", ")}`);
      const principal = who.onBehalfOf ?? who.principal;
      await cell.identity.authorize(who.tenant, principal, "plan.prepare", { book: who.book });
      if (a.path.includes(":id") && !i.id) throw new Error(`${a.id} needs the draft's id`);
      const path = a.path.replace("{tenant}", encodeURIComponent(who.tenant)).replace("{book}", encodeURIComponent(who.book)).replace(":id", encodeURIComponent(i.id ?? ""));
      if (NEVER_DRAFT.test(path)) throw new Error("that request is never an agent action");
      const r = await write({ tenant: who.tenant, principal, method: a.method, path, body: i.body });
      const short = r.body.length > 6000 ? `${r.body.slice(0, 6000)}…` : r.body;
      if (r.status >= 400) return { text: JSON.stringify({ action: a.id, status: r.status, refused: short }), isError: true };
      return { text: JSON.stringify({ action: a.id, status: r.status, result: short, note: "A draft: nothing is approved until a person with the authority approves it in Q-Kuber." }) };
    },
  }];
}
