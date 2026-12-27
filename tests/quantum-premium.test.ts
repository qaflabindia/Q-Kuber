/** Quantum is a premium feature: explicit signed grant, enforced by role and licence. */
import { describe, expect, it } from "vitest";
import { featureAccess, PremiumFeatures, type Licence } from "@kuber/contracts";
import { can, generateLicenceKeyPair, issueLicenceKey, parsePublicKey, verifyLicenceKey } from "@kuber/identity";
import { accessFor } from "../apps/web/src/lib/public-site.ts";
import { FEATURES } from "../apps/web/src/lib/quantum-help.ts";

const key = generateLicenceKeyPair();
const trusted = [parsePublicKey(key.publicKey)];
const fields = { tenant: "acme", seats: 5, plan: "Premium", validUntil: "2026-12-31", graceDays: 0, issuer: "Q-Kuber" };
const licence = (features: ("valuation" | "quantum")[]): Licence => ({ ...fields, features, used: 1, reserved: 0, source: "key" });

describe("quantum premium", () => {
  it("is granted only when named, and expires like other features", () => {
    expect(featureAccess(licence(["valuation"]), "quantum", "2026-12-16")).toMatchObject({ enabled: false, reason: "not_licensed" });
    expect(featureAccess(licence(["quantum"]), "quantum", "2026-12-16").enabled).toBe(true);
    expect(featureAccess(licence(["quantum"]), "quantum", "2027-01-01")).toMatchObject({ enabled: false, reason: "expired" });
  });
  it("is signed into a v2 key and cannot be listed twice", () => {
    const k = issueLicenceKey(key.privateKeyPem, { ...fields, features: ["valuation", "quantum"] });
    expect(verifyLicenceKey(k, trusted)).toMatchObject({ v: 2, features: ["valuation", "quantum"] });
    expect(() => PremiumFeatures.parse(["quantum", "quantum"])).toThrow();
  });
  it("is limited to finance roles", () => {
    for (const r of ["superuser", "controller", "treasurer", "staff"] as const) expect(can(r, "quantum.run"), r).toBe(true);
    for (const r of ["admin", "auditor", "agent", "customer", "guest"] as const) expect(can(r, "quantum.run"), r).toBe(false);
    expect(can("auditor", "quantum.read")).toBe(true);
  });
  it("documentation is public and claims only what has shipped", () => {
    expect(accessFor({ path: "/help/quantum", routeId: "/help/quantum", signedIn: false, method: "GET", dataRequest: false, subRequest: false })).toBe("open");
    // Only the payment run has a screen (/quantum); a feature is added here when its screen ships.
    expect(FEATURES.filter((f) => f.status === "available").map((f) => f.id)).toEqual(["F1"]);
  });
});
