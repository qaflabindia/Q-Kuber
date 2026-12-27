import { z } from "zod";
import { Id, Principal } from "./events.ts";
import { MinorString } from "./money.ts";

/**
 * Zero Trust Execution (ZTE): the protection layer between the Q-Kuber agent workflow and the GASTI ledger (laksh's paper
 * "Zero Trust Execution (ZTE)", 8 Dec 2026). The agent reasons and proposes freely; ZTE checks each proposed action before it
 * has an effect, answers permit, deny or escalate, and records every decision and every potential breach as a GASTI receipt
 * on the same chain as the agent's own receipts. ZTE never switches a feature off: it blocks only the action that fails.
 *
 * Operator-selected workspaces share the same policy in the API and background workers. KUBER_ZTE_TENANTS is a comma list:
 * a workspace id turns ZTE on for it, `*` turns it on for every workspace (so a new workspace starts protected), and
 * `-<id>` keeps one workspace out (an opt-out wins over `*` and over its own id).
 */
export function zteEnabled(tenant: string, setting = process.env.KUBER_ZTE_TENANTS ?? ""): boolean {
  const scope = setting.split(",").map(id => id.trim()).filter(Boolean);
  if (scope.includes("-" + tenant)) return false;
  return scope.includes("*") || scope.includes(tenant);
}

/**
 * Assurance tiers (paper table 5), by the action's actual effect, never by the tool's name or the model's confidence:
 * R0 minimal (public information), R1 controlled (restricted internal records, egress), R2 reversible (staged plans,
 * isolated sandbox work), R3 high impact (committing, standing changes, plugins), R4 irreversible or critical.
 */
export const ZteRisk = z.enum(["R0", "R1", "R2", "R3", "R4"]);
export type ZteRisk = z.infer<typeof ZteRisk>;
export const riskRank = (r: ZteRisk) => Number(r.slice(1));
export const higherRisk = (a: ZteRisk, b: ZteRisk): ZteRisk => (riskRank(a) >= riskRank(b) ? a : b);

/** The guard's policy; recorded with each decision so a later policy never re-labels earlier evidence. */
export const ZTE_GUARD_POLICY_VERSION = "zte-guard/2";
/** A decision is not a reusable approval: the contract expires shortly after it is made. */
export const ZTE_CONTRACT_TTL_MS = 30_000;
/** A person's approval of an escalated action holds for this long, for that exact action, once. */
export const ZTE_APPROVAL_TTL_MS = 3_600_000;
/** Denials of the same action in one turn or task after which ZTE treats the attempts as a critical breach. */
export const ZTE_REPEAT_LIMIT = 3;

/** The chain ZTE records on: the agent turn's own GASTI chain, where its tool receipts already are. */
export const agentTurnStream = (tenant: string, turnId: string) => `${tenant}/agent-turn/${turnId}`;
/** Evidence of the earlier read and journal pilots (10 to 12 Dec 2026), kept readable: one stream per request. */
export const zteStream = (tenant: string, book: string, requestId: string) => `${tenant}/zte/${book}/${requestId}`;

// ------------------------------------------------------------------ mandates: the authority a person gives an agent
export const ZTE_JOURNAL_POLICY_VERSION = "zte-journal/1";
export const zteMandateStream = (tenant: string, book: string, mandateId: string) => `${tenant}/zte-mandate/${book}/${mandateId}`;
const PositiveMinor = MinorString.refine(v => BigInt(v) > 0n, "must be more than zero");

/** A person's grant of journal-posting authority to one agent, in one book. */
export const ZteMandateRequest = z.strictObject({
  grantee: Principal.refine(p => p.startsWith("agent:") && p !== "agent:policy", "the grantee must be an agent (Maker)"),
  accounts: z.array(Id).min(1).max(50).refine(a => new Set(a).size === a.length, "list each account once"),
  maxJournalMinor: PositiveMinor, budgetMinor: PositiveMinor,
  /** Hours the mandate stays valid: at most a week. */
  hours: z.number().int().min(1).max(168),
}).refine(m => BigInt(m.maxJournalMinor) <= BigInt(m.budgetMinor), "the per-journal limit cannot exceed the budget");
export type ZteMandateRequest = z.infer<typeof ZteMandateRequest>;

/** A person's answer to an escalated action. */
export const ZteEscalationAnswer = z.strictObject({ approve: z.boolean(), reason: z.string().trim().min(3).max(500) });
export type ZteEscalationAnswer = z.infer<typeof ZteEscalationAnswer>;
