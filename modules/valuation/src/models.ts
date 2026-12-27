import type { ValuationModelCapability } from "@kuber/contracts";
import { INPUTS } from "./engine.ts";

/**
 * Executable models. Each is validated by hand-computed fixtures in tests/valuation-engine.test.ts (independent parity
 * values, not regenerated from the engine). Changing any arithmetic requires a new version string, so recorded runs keep
 * pointing at the model that produced them.
 */
export const VALUATION_MODELS: readonly ValuationModelCapability[] = Object.freeze((["dcf", "comparables", "simulation"] as const).map((method) => ({
  method, version: `${method}-v1`, status: "available" as const, executable: true as const,
  requiredInputs: INPUTS[method].required, optionalInputs: INPUTS[method].optional,
})));
