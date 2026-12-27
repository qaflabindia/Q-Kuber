import { z } from "zod";
import { isIsoDate } from "./dates.ts";
import { licenceState, type Licence } from "./organisation.ts";

/** Commercial capabilities are explicit grants, never inferred from a plan's display name. */
export const PremiumFeature = z.enum(["valuation", "quantum"]);
export type PremiumFeature = z.infer<typeof PremiumFeature>;
export const PremiumFeatures = z.array(PremiumFeature).max(2).refine((f) => new Set(f).size === f.length, "a feature is listed twice");
export interface FeatureAccess {
  feature: PremiumFeature;
  enabled: boolean;
  reason: "enabled" | "not_licensed" | "expired";
  validUntil: string | null;
}

export function featureAccess(licence: Licence, feature: PremiumFeature, today: string): FeatureAccess {
  const granted = licence.source != null && (licence.features ?? []).includes(feature);
  const valid = isIsoDate(today) && (!licence.validUntil || isIsoDate(licence.validUntil));
  const expired = !valid || licenceState(licence, today) === "expired";
  return { feature, enabled: granted && !expired,
    reason: !granted ? "not_licensed" : expired ? "expired" : "enabled", validUntil: licence.validUntil };
}
