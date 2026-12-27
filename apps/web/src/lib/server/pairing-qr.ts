/**
 * A `kuber://pair?tenant=…&code=…[&core=…]` deep link, as a QR SVG, for a one-time device-pairing
 * code — whether it's an admin's invitation code (settings/members' "Invite someone") or a signed-in
 * person's own self-issued code (settings/members' "Pair a device"). The iOS app's in-app scanner
 * and its `onOpenURL` handler both parse this same link shape (`PairingLink.swift`).
 *
 * `core` is the core address as a phone on the network reaches it (`KUBER_DEVICE_CORE_URL`), not
 * the web tier's internal `CORE_URL`. With it the app pairs against the right core without anyone
 * typing an address; the app asks before using a core other than the one it already has.
 */
import QRCode from "qrcode";

export function pairingLink(tenant: string, code: string, core = deviceCoreUrl()): string {
  const base = `kuber://pair?tenant=${encodeURIComponent(tenant)}&code=${encodeURIComponent(code)}`;
  return core ? `${base}&core=${encodeURIComponent(core)}` : base;
}

export async function pairingQr(tenant: string, code: string): Promise<string> {
  return QRCode.toString(pairingLink(tenant, code), { type: "svg", margin: 1, width: 200 });
}

/** The configured device-facing core address, if it is a plain http(s) origin; otherwise none. */
// process.env (not $env/dynamic/private) so the root typecheck and unit tests can load this module.
export function deviceCoreUrl(raw = process.env.KUBER_DEVICE_CORE_URL): string | null {
  if (!raw) return null;
  try {
    const u = new URL(raw.trim());
    if ((u.protocol !== "https:" && u.protocol !== "http:") || u.username || u.password || u.search || u.hash) return null;
    return u.origin;
  } catch { return null; }
}
