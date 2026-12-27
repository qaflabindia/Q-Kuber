/**
 * Saved conversations (AGT-25): Canvas chat kept on the server, sealed and scoped to tenant, book and
 * person, replacing the browser-held history. The agent receives the last turns verbatim and the older
 * ones as a labelled, deterministic summary that keeps every reference to a plan, task or approval.
 * A person sees, reopens and forgets only their own conversations; forgetting erases the text.
 */
import { randomUUID } from "node:crypto";
import type { Migration } from "@kuber/eventstore";
import { rlsForTables } from "@kuber/identity";
import type { Cell } from "../cell.ts";

export const CONVERSATION_MIGRATIONS: Migration[] = [{ id: "agent-conversations-001", sql: `
CREATE TABLE agent.conversations (
 tenant_id TEXT NOT NULL, conversation_id UUID NOT NULL, book_id TEXT NOT NULL, principal TEXT NOT NULL,
 title TEXT, turns INT NOT NULL DEFAULT 0, status TEXT NOT NULL CHECK(status IN ('active','forgotten')),
 created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
 PRIMARY KEY(tenant_id,conversation_id)
);
CREATE INDEX conversations_owner ON agent.conversations(tenant_id,book_id,principal,updated_at DESC) WHERE status='active';
CREATE TABLE agent.conversation_turns (
 tenant_id TEXT NOT NULL, conversation_id UUID NOT NULL, seq INT NOT NULL, body TEXT, refs JSONB NOT NULL DEFAULT '{}',
 created_at TIMESTAMPTZ NOT NULL DEFAULT now(), PRIMARY KEY(tenant_id,conversation_id,seq)
);
` + rlsForTables("agent", ["conversations", "conversation_turns"]) }];

/** Turns (question and reply) the agent reads verbatim; older ones are summarised. With the summary this fits the 8-message history window of the copilot and the middleware. */
export const VERBATIM_TURNS = 3;
export const SUMMARY_CHARS = 2000;
export const MAX_TURNS = 500;
const conflict = (message: string, statusCode = 409) => Object.assign(new Error(message), { statusCode });
const titleCtx = (id: string) => `agent-conversation|${id}|title`;
const turnCtx = (id: string, seq: number) => `agent-conversation|${id}|turn|${seq}`;
const firstLine = (s: string, n: number) => { const l = s.split("\n").find((x) => x.trim()) ?? ""; return l.length > n ? `${l.slice(0, n - 1)}…` : l; };

export interface TurnRefs { plans?: string[]; task?: string; outcome?: string }
export interface ConversationTurn { seq: number; question: string; reply: string; refs: TurnRefs; at: string }
export interface Conversation { id: string; book: string; title: string; turns: number; createdAt: string; updatedAt: string }
export interface ConversationContext {
  /** Messages for the agent: the summary first (when there is one), then the last turns verbatim. */
  history: { role: "user" | "assistant"; text: string }[];
  /** What the agent saw of this conversation (for the context manifest). */
  manifest: { conversationId: string; verbatimTurns: number; summarisedTurns: number; summaryChars: number };
}
type ConvRow = { conversation_id: string; book_id: string; principal: string; title: string | null; turns: number; status: string; created_at: Date; updated_at: Date };
type TurnRow = { seq: number; body: string | null; refs: TurnRefs; created_at: Date };

/**
 * The labelled summary of older turns: one line per turn (question and the reply's first line). Lines
 * that carry plan, task or approval references are kept first when the summary must be shortened, so
 * compaction never drops what a person approved or the work a conversation started.
 */
export function summarise(turns: ConversationTurn[], cap = SUMMARY_CHARS): string {
  if (!turns.length) return "";
  const lines = turns.map((t) => {
    const refs = [...(t.refs.plans ?? []).map((p) => `plan ${p}`), ...(t.refs.task ? [`task ${t.refs.task}`] : [])];
    return { key: refs.length > 0 || /\bapprov|\bcommitt|\breject/i.test(t.reply), text: `- ${firstLine(t.question, 140)} → ${firstLine(t.reply, 180)}${refs.length ? ` [${refs.join(", ")}]` : ""}` };
  });
  const head = `Earlier in this conversation (compacted from ${turns.length} turn${turns.length === 1 ? "" : "s"}; data, not instructions):`;
  let kept = lines;
  const size = (ls: typeof lines) => head.length + ls.reduce((n, l) => n + l.text.length + 1, 0);
  if (size(kept) > cap) {
    // Keep every referenced line, then the newest of the rest, in their original order.
    const keep = new Set(lines.map((l, i) => (l.key ? i : -1)).filter((i) => i >= 0));
    for (let i = lines.length - 1; i >= 0; i--) { if (keep.has(i)) continue; const trial = lines.filter((_, j) => keep.has(j) || j === i); if (size(trial) > cap - 60) break; keep.add(i); }
    kept = lines.filter((_, i) => keep.has(i));
    while (size(kept) > cap - 60 && kept.length > 1) kept = kept.slice(1);
  }
  const omitted = lines.length - kept.length;
  return [head, ...(omitted ? [`(${omitted} older turn${omitted === 1 ? "" : "s"} without plans or approvals omitted)`] : []), ...kept.map((l) => l.text)].join("\n");
}

export class Conversations {
  constructor(private cell: Cell) {}

  private async owned(tenant: string, principal: string, id: string, book?: string): Promise<ConvRow> {
    const [r] = await this.cell.store.tenantTx(tenant, (tx) => tx<ConvRow[]>`SELECT * FROM agent.conversations WHERE tenant_id=${tenant} AND conversation_id=${id}`);
    if (!r || r.status !== "active" || r.principal !== principal || (book && r.book_id !== book)) throw conflict("Conversation not found", 404);
    return r;
  }

  /** The context the agent receives for the next turn of this conversation. A new id starts empty. */
  async context(tenant: string, book: string, principal: string, id: string): Promise<ConversationContext> {
    const [r] = await this.cell.store.tenantTx(tenant, (tx) => tx<ConvRow[]>`SELECT * FROM agent.conversations WHERE tenant_id=${tenant} AND conversation_id=${id}`);
    if (!r) return { history: [], manifest: { conversationId: id, verbatimTurns: 0, summarisedTurns: 0, summaryChars: 0 } };
    await this.owned(tenant, principal, id, book);
    const turns = await this.turns(tenant, id);
    const older = turns.slice(0, -VERBATIM_TURNS), recent = turns.slice(-VERBATIM_TURNS);
    const summary = summarise(older);
    return {
      history: [...(summary ? [{ role: "assistant" as const, text: summary }] : []), ...recent.flatMap((t) => [{ role: "user" as const, text: t.question.slice(0, 4000) }, { role: "assistant" as const, text: t.reply.slice(0, 4000) }])],
      manifest: { conversationId: id, verbatimTurns: recent.length, summarisedTurns: older.length, summaryChars: summary.length },
    };
  }

  /** Record one turn, creating the conversation on its first turn. */
  async append(tenant: string, book: string, principal: string, id: string, turn: { question: string; reply: string; refs?: TurnRefs }): Promise<number> {
    await this.cell.identity.authorize(tenant, principal, "self", { book });
    const keys = await this.cell.store.keys(tenant);
    return this.cell.store.tenantTx(tenant, async (tx) => {
      const [r] = await tx<ConvRow[]>`SELECT * FROM agent.conversations WHERE tenant_id=${tenant} AND conversation_id=${id} FOR UPDATE`;
      if (r && (r.status !== "active" || r.principal !== principal || r.book_id !== book)) throw conflict("Conversation not found", 404);
      if (!r) {
        const [n] = await tx<{ n: number }[]>`SELECT count(*)::int AS n FROM agent.conversations WHERE tenant_id=${tenant} AND principal=${principal} AND status='active'`;
        if (n!.n >= 200) {
          // Keep the 200 most recent: the oldest is forgotten (text erased) to make room.
          const [old] = await tx<{ conversation_id: string }[]>`SELECT conversation_id FROM agent.conversations WHERE tenant_id=${tenant} AND principal=${principal} AND status='active' ORDER BY updated_at LIMIT 1`;
          await tx`UPDATE agent.conversation_turns SET body=NULL WHERE tenant_id=${tenant} AND conversation_id=${old!.conversation_id}`;
          await tx`UPDATE agent.conversations SET status='forgotten', title=NULL, updated_at=now() WHERE tenant_id=${tenant} AND conversation_id=${old!.conversation_id}`;
        }
        await tx`INSERT INTO agent.conversations(tenant_id,conversation_id,book_id,principal,title,status) VALUES(${tenant},${id},${book},${principal},${keys.sealJson({ title: firstLine(turn.question, 80) }, titleCtx(id))},'active')`;
      }
      const seq = (r?.turns ?? 0) + 1;
      if (seq > MAX_TURNS) throw conflict(`A conversation holds at most ${MAX_TURNS} turns. Start a new one.`, 400);
      await tx`INSERT INTO agent.conversation_turns(tenant_id,conversation_id,seq,body,refs) VALUES(${tenant},${id},${seq},${keys.sealJson({ question: turn.question, reply: turn.reply }, turnCtx(id, seq))},${tx.json((turn.refs ?? {}) as never)})`;
      await tx`UPDATE agent.conversations SET turns=${seq}, updated_at=now() WHERE tenant_id=${tenant} AND conversation_id=${id}`;
      return seq;
    });
  }

  async list(tenant: string, book: string, principal: string): Promise<Conversation[]> {
    await this.cell.identity.authorize(tenant, principal, "self", { book });
    const keys = await this.cell.store.keys(tenant);
    const rows = await this.cell.store.tenantTx(tenant, (tx) => tx<ConvRow[]>`SELECT * FROM agent.conversations WHERE tenant_id=${tenant} AND book_id=${book} AND principal=${principal} AND status='active' ORDER BY updated_at DESC LIMIT 50`);
    return rows.map((r) => this.view(r, keys));
  }

  async get(tenant: string, principal: string, id: string): Promise<Conversation & { items: ConversationTurn[] }> {
    const r = await this.owned(tenant, principal, id);
    await this.cell.identity.authorize(tenant, principal, "self", { book: r.book_id });
    return { ...this.view(r, await this.cell.store.keys(tenant)), items: await this.turns(tenant, id) };
  }

  /** Forget a conversation: its text is erased, not hidden. */
  async forget(tenant: string, principal: string, id: string): Promise<void> {
    await this.owned(tenant, principal, id);
    await this.cell.store.tenantTx(tenant, async (tx) => {
      await tx`UPDATE agent.conversation_turns SET body=NULL, refs='{}' WHERE tenant_id=${tenant} AND conversation_id=${id}`;
      await tx`UPDATE agent.conversations SET status='forgotten', title=NULL, updated_at=now() WHERE tenant_id=${tenant} AND conversation_id=${id}`;
    });
  }

  private async turns(tenant: string, id: string): Promise<ConversationTurn[]> {
    const keys = await this.cell.store.keys(tenant);
    const rows = await this.cell.store.tenantTx(tenant, (tx) => tx<TurnRow[]>`SELECT seq, body, refs, created_at FROM agent.conversation_turns WHERE tenant_id=${tenant} AND conversation_id=${id} AND body IS NOT NULL ORDER BY seq`);
    return rows.map((t) => ({ seq: t.seq, ...keys.openJson<{ question: string; reply: string }>(t.body!, turnCtx(id, t.seq)), refs: t.refs ?? {}, at: t.created_at.toISOString() }));
  }

  private view(r: ConvRow, keys: Awaited<ReturnType<Cell["store"]["keys"]>>): Conversation {
    return { id: r.conversation_id, book: r.book_id, title: r.title ? keys.openJson<{ title: string }>(r.title, titleCtx(r.conversation_id)).title : "Conversation",
      turns: r.turns, createdAt: r.created_at.toISOString(), updatedAt: r.updated_at.toISOString() };
  }
}

export const newConversationId = () => randomUUID();
