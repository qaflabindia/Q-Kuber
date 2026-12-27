/**
 * Model chosen by task size (AGT-30). Each model call names a tier, never a model: the deployment maps
 * tiers to models (the middleware's AGENT_MW_MODEL_SMALL / AGENT_MW_MODEL_LARGE, or KUBER_LLM_MODEL_SMALL /
 * KUBER_LLM_MODEL_LARGE on the direct development path), and a tier with no model of its own uses the
 * standard model, so nothing changes until an operator configures one. No request can name a model.
 *
 * Default policy: a chat turn and an Orchestrator task use the standard model, a long job (development
 * or administration work) the large one, and the independent checker the small one (it reads and gives
 * a verdict; it never prepares work). A task that runs again after it failed or was blocked moves one
 * tier up. KUBER_AGENT_MODEL_TIERS overrides the policy, e.g. "chat=small,task=standard,job=large,check=small".
 * The tier and the model that served each step are recorded in the context manifest.
 */
import type { BudgetClass } from "./runtime-tools.ts";

export const MODEL_TIERS = ["small", "standard", "large"] as const;
export type ModelTier = (typeof MODEL_TIERS)[number];
export type TierPurpose = BudgetClass | "check";
export type TierPolicy = Record<TierPurpose, ModelTier>;

export const DEFAULT_TIER_POLICY: TierPolicy = { chat: "standard", task: "standard", job: "large", check: "small" };
const PURPOSES: TierPurpose[] = ["chat", "task", "job", "check"];

/** Parse "chat=small,task=standard,…"; an unknown purpose or tier is reported and the default kept. */
export function tierPolicy(spec: string | undefined = process.env.KUBER_AGENT_MODEL_TIERS, warn: (m: string) => void = (m) => console.warn(m)): TierPolicy {
  const policy = { ...DEFAULT_TIER_POLICY };
  for (const part of (spec ?? "").split(",").map((s) => s.trim()).filter(Boolean)) {
    const [k, v] = part.split("=").map((s) => s.trim());
    if (!PURPOSES.includes(k as TierPurpose) || !MODEL_TIERS.includes(v as ModelTier)) { warn(`KUBER_AGENT_MODEL_TIERS: ignored "${part}" (purposes ${PURPOSES.join("/")}, tiers ${MODEL_TIERS.join("/")})`); continue; }
    policy[k as TierPurpose] = v as ModelTier;
  }
  return policy;
}

/** The tier for one call: the policy's tier for its purpose, one up when the task is being tried again. */
export function chooseTier(policy: TierPolicy, purpose: TierPurpose, opts: { retry?: boolean } = {}): ModelTier {
  const base = policy[purpose];
  if (!opts.retry || purpose === "check") return base;
  return MODEL_TIERS[Math.min(MODEL_TIERS.indexOf(base) + 1, MODEL_TIERS.length - 1)]!;
}

/** The model per tier from the environment; a tier with no model of its own falls back to the standard one. */
export function tierModels(standard: string, small?: string | null, large?: string | null): Record<ModelTier, string> {
  return { standard, small: small || standard, large: large || standard };
}
