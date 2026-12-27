/** How a licence's state reads in the web (ORG-03). The rules themselves live in @kuber/contracts. */
import { licenceDaysLeft, licenceState, seatPressure, type Licence, type LicenceState } from "@kuber/contracts/organisation";

export const LICENCE_STATE_LABEL: Record<LicenceState, string> = {
  none: "No licence recorded", active: "Active", expiring: "Ending soon", grace: "In renewal window", expired: "Ended",
};
export const LICENCE_STATE_TONE: Record<LicenceState, "sage" | "brass" | "clay" | ""> = { none: "", active: "sage", expiring: "brass", grace: "clay", expired: "clay" };

const today = () => new Date().toISOString().slice(0, 10);

/** The one sentence a workspace admin needs about the licence right now, or null when nothing needs doing. */
export function licenceNotice(l: Licence, on = today()): { tone: "brass" | "clay"; text: string } | null {
  const state = licenceState(l, on), left = licenceDaysLeft(l, on);
  if (state === "expired") return { tone: "clay", text: `The licence ended on ${l.validUntil}. Nobody new can be added until it is renewed. The books stay readable; new premium work needs renewal.` };
  if (state === "grace") return { tone: "clay", text: `The licence ended on ${l.validUntil}. New seats stay open for ${(l.graceDays ?? 0) + (left ?? 0)} more day(s) while it is renewed.` };
  if (state === "expiring") return { tone: "brass", text: `The licence ends on ${l.validUntil} (${left} day${left === 1 ? "" : "s"} left). Ask your Q-Kuber provider for the renewal key.` };
  const p = seatPressure(l);
  if (p === "full") return { tone: "clay", text: `All ${l.seats} seats are taken or held by invitations. Withdraw an invitation, remove someone, or apply a licence with more seats.` };
  if (p === "high") return { tone: "brass", text: `${l.used + l.reserved} of ${l.seats} seats are taken or held by invitations.` };
  return null;
}

export { licenceState, licenceDaysLeft };
