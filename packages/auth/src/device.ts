/**
 * Device-signed requests (Phase 3: native apps). A paired device (see `Identity.pairDevice`) has
 * its own EC P-256 keypair — generated in the platform's secure element, private key never
 * exported — and signs each request with it instead of the BFF's shared CORE_AUTH_SECRET. The
 * claims shape and the checks against them (audience, lifetime, method/path, body hash, replay)
 * are identical to `index.ts`'s HMAC scheme; only the credential and how it is keyed differ:
 *
 *   - a device is identified by `deviceId`, and its public key is looked up per tenant (the
 *     tenant named in the (unverified, at that point) claims payload — verification only succeeds
 *     if the row found for that exact tenant+deviceId actually signed the claims, so a wrong or
 *     lied-about tenant just fails to find a key, never a cross-tenant read);
 *   - the resolved `principal` for authorization comes from the device's own row
 *     (`Identity.deviceMember`), never from the client-supplied claims — a compromised or
 *     malicious client cannot use a legitimately-signed request to act as a different principal.
 *
 * Header:  x-kuber-device: KD1 <deviceId>.<base64url(claims JSON)>.<base64url(signature)>
 * Signature: ECDSA P-256 over SHA-256 of the payload (the middle segment) bytes, DER-encoded —
 * the format `SecKeyCreateSignature` produces with `.ecdsaSignatureMessageX962SHA256` on iOS
 * (ANSI X9.62 DER, despite the "X962" name — not raw r‖s/IEEE-P1363; Node's `dsaEncoding: "der"`
 * is the matching decode on this side, and is also `crypto.verify`'s default).
 */
import { createPublicKey, randomUUID, verify as verifyEcdsa, type KeyObject } from "node:crypto";
import { AuthError, AUDIENCE, MAX_TTL_MS, SKEW_MS, bodyHash, type Claims, type ReplayStore } from "./index.ts";

export const DEVICE_AUTH_HEADER = "x-kuber-device";
const SCHEME = "KD1";

/** An uncompressed P-256 point (0x04 ‖ X ‖ Y, 65 bytes) as `SecKeyCopyExternalRepresentation` exports it, as a Node public key. */
export function ecPublicKeyFromRawPoint(raw: Buffer): KeyObject {
  if (raw.length !== 65 || raw[0] !== 0x04) throw new AuthError("unauthenticated", "device public key is not a valid uncompressed P-256 point");
  const x = raw.subarray(1, 33).toString("base64url"), y = raw.subarray(33, 65).toString("base64url");
  try { return createPublicKey({ key: { kty: "EC", crv: "P-256", x, y }, format: "jwk" }); }
  catch { throw new AuthError("unauthenticated", "device public key is not readable"); }
}

export interface DeviceVerifyInput {
  header: string | string[] | undefined;
  method: string; path: string; body: string | Uint8Array | null | undefined;
  now?: number;
  /** The claimed tenant's stored public key for `deviceId` (raw point); null if unknown, another tenant, or revoked. */
  publicKey: (tenant: string, deviceId: string) => Promise<Buffer | null> | Buffer | null;
}

/** Every check but the replay check. Throws AuthError. Returns the claims and the device that signed them. */
export async function checkDeviceRequest(i: DeviceVerifyInput): Promise<{ claims: Claims; deviceId: string }> {
  const h = Array.isArray(i.header) ? i.header[0] : i.header;
  const m = /^KD1 ([^.]+)\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/.exec(h ?? "");
  if (!m) throw new AuthError("unauthenticated", "missing or malformed device assertion");
  const [, deviceId, payload, sig] = m as unknown as [string, string, string, string];
  let c: Claims;
  try { c = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Claims; }
  catch { throw new AuthError("unauthenticated", "device assertion is not readable"); }
  if (typeof c.tenant !== "string" || !c.tenant) throw new AuthError("unauthenticated", "device assertion names no workspace");
  const der = await i.publicKey(c.tenant, deviceId);
  if (!der) throw new AuthError("unauthenticated", "unknown or revoked device");
  const key = ecPublicKeyFromRawPoint(der);
  let ok: boolean;
  try { ok = verifyEcdsa("sha256", Buffer.from(payload, "utf8"), { key, dsaEncoding: "der" }, Buffer.from(sig, "base64url")); }
  catch { throw new AuthError("bad_signature", "device assertion signature is invalid"); }
  if (!ok) throw new AuthError("bad_signature", "device assertion signature is invalid");
  const now = i.now ?? Date.now();
  if (c.v !== 1 || c.aud !== AUDIENCE) throw new AuthError("wrong_audience", "device assertion is not for the core");
  if (typeof c.iat !== "number" || typeof c.exp !== "number" || c.exp - c.iat > MAX_TTL_MS || c.exp <= c.iat) throw new AuthError("bad_lifetime", "device assertion lifetime is invalid");
  if (c.iat > now + SKEW_MS) throw new AuthError("not_yet_valid", "device assertion is dated in the future");
  if (c.exp + SKEW_MS < now) throw new AuthError("expired", "device assertion has expired");
  if (c.method !== i.method.toUpperCase() || c.path !== i.path) throw new AuthError("wrong_request", "device assertion was issued for another request");
  if (bodyHash(i.body) !== String(c.bh)) throw new AuthError("wrong_body", "request body does not match the device assertion");
  if (!c.principal) throw new AuthError("unauthenticated", "device assertion must name the principal it acts for");
  if (typeof c.nonce !== "string" || c.nonce.length < 16 || c.nonce.length > 64) throw new AuthError("replayed", "device assertion was already used");
  return { claims: c, deviceId };
}

/** `checkDeviceRequest`, then claims the nonce against `replay` (shared with the HMAC scheme: one threat model, two credential types). */
export async function verifyDeviceRequest(replay: ReplayStore, i: DeviceVerifyInput): Promise<{ claims: Claims; deviceId: string }> {
  const r = await checkDeviceRequest(i);
  const fresh = await replay.claim(r.claims.nonce, r.claims.exp + SKEW_MS, i.now ?? Date.now());
  if (!fresh) throw new AuthError("replayed", "device assertion was already used");
  return r;
}

/**
 * Sign one request as a paired device would (Node-side test/dev double for the iOS Secure Enclave
 * signer — production signing happens in `KeyManager.swift`, never here). `sign` performs the raw
 * ECDSA-P256-SHA256 signature over the payload bytes, DER-encoded (e.g. `crypto.sign` with a
 * private `KeyObject`, or a `SecKeyCreateSignature` shim in a simulator test).
 */
export async function signDeviceRequest(deviceId: string, sign: (payload: Buffer) => Buffer | Promise<Buffer>, i: {
  method: string; path: string; body?: string | Uint8Array | null; tenant: string; principal: string; now?: number; ttlMs?: number; nonce?: string;
}): Promise<string> {
  const now = i.now ?? Date.now();
  const claims: Claims = {
    v: 1, iss: "kuber-device", aud: AUDIENCE, tenant: i.tenant, principal: i.principal, sid: null,
    method: i.method.toUpperCase(), path: i.path, bh: bodyHash(i.body), iat: now,
    exp: now + Math.min(i.ttlMs ?? MAX_TTL_MS, MAX_TTL_MS), nonce: i.nonce ?? randomUUID().replace(/-/g, ""),
  };
  const payload = Buffer.from(JSON.stringify(claims), "utf8").toString("base64url");
  const sig = await sign(Buffer.from(payload, "utf8"));
  return `${SCHEME} ${deviceId}.${payload}.${Buffer.from(sig).toString("base64url")}`;
}
