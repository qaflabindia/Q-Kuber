/**
 * Signed licence keys (ORG-03). The Q-Kuber provider signs a licence with its Ed25519 private key;
 * a deployment trusts only the public keys in KUBER_LICENCE_PUBLIC_KEYS. A workspace can apply a
 * key it was given, but it cannot make one: the signature covers the tenant id, seats, plan, end
 * date and grace window, so raising its own seats means forging the provider's signature.
 *
 *   KUBER-LIC-1.<base64url(payload JSON)>.<base64url(Ed25519 signature over "KUBER-LIC-1.<payload>")>
 *
 * v2 uses KUBER-LIC-2 and signs an explicit features array. v1 has no premium grants.
 *
 * Asymmetric on purpose: a shared secret (an HMAC or AES master key) would have to sit on every
 * deployment, and whoever reads it there can mint licences.
 */
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify, type KeyObject } from "node:crypto";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { MAX_GRACE_DAYS, PremiumFeatures, type PremiumFeature } from "@kuber/contracts";

export const LICENCE_KEY_PREFIX = "KUBER-LIC-1.";
const Day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((d) => !Number.isNaN(Date.parse(`${d}T00:00:00Z`)), "a real date");

const LicenceV1 = z.strictObject({
  v: z.literal(1),
  licenceId: z.string().uuid(),
  /** The fingerprint of the public key that verifies this licence. */
  kid: z.string().regex(/^[a-f0-9]{16}$/),
  tenant: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,62}$/),
  seats: z.number().int().positive().nullable(),
  plan: z.string().min(1).max(40),
  validUntil: Day.nullable(),
  graceDays: z.number().int().min(0).max(MAX_GRACE_DAYS),
  issuedAt: z.string().datetime(),
  issuer: z.string().min(1).max(80),
});
const LicenceV2 = LicenceV1.extend({ v: z.literal(2), features: PremiumFeatures });
export const LicencePayload = z.discriminatedUnion("v", [LicenceV1, LicenceV2]);
export type LicencePayload = z.infer<typeof LicencePayload>;
export const PREMIUM_LICENCE_KEY_PREFIX = "KUBER-LIC-2.";

export class LicenceKeyError extends Error {
  constructor(public code: string, message: string) { super(message); }
}

const b64url = (b: Buffer) => b.toString("base64url");
const spkiDer = (k: KeyObject) => k.export({ type: "spki", format: "der" });
/** First 16 hex characters of SHA-256 over the public key's SPKI DER. */
export const keyIdOf = (publicKey: KeyObject) => createHash("sha256").update(spkiDer(publicKey)).digest("hex").slice(0, 16);

/** A trusted public key from base64 SPKI DER or a PEM block. */
export function parsePublicKey(text: string): KeyObject {
  const t = text.trim();
  const key = t.startsWith("-----BEGIN") ? createPublicKey(t) : createPublicKey({ key: Buffer.from(t, "base64"), format: "der", type: "spki" });
  if (key.asymmetricKeyType !== "ed25519") throw new LicenceKeyError("bad_public_key", "licence public keys must be Ed25519");
  return key;
}

/** KUBER_LICENCE_PUBLIC_KEYS: comma-separated base64 SPKI keys (several during a rotation). */
export function licencePublicKeysFromEnv(env: NodeJS.ProcessEnv = process.env): KeyObject[] {
  return (env.KUBER_LICENCE_PUBLIC_KEYS ?? "").split(",").map((s) => s.trim()).filter(Boolean).map(parsePublicKey);
}

/** The provider's signing pair (licence-cli keygen). The private key never leaves the provider. */
export function generateLicenceKeyPair() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return {
    privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    publicKey: spkiDer(publicKey).toString("base64"),
    kid: keyIdOf(publicKey),
  };
}

export function issueLicenceKey(privateKeyPem: string, l: Omit<z.infer<typeof LicenceV1>, "v" | "licenceId" | "kid" | "issuedAt"> & { licenceId?: string; issuedAt?: string; features?: PremiumFeature[] }): string {
  const priv = createPrivateKey(privateKeyPem);
  if (priv.asymmetricKeyType !== "ed25519") throw new LicenceKeyError("bad_private_key", "the licence signing key must be Ed25519");
  const payload = LicencePayload.parse({ v: l.features === undefined ? 1 : 2, ...(l.features === undefined ? {} : { features: l.features }), licenceId: l.licenceId ?? randomUUID(), kid: keyIdOf(createPublicKey(priv)), tenant: l.tenant,
    seats: l.seats, plan: l.plan, validUntil: l.validUntil, graceDays: l.graceDays, issuedAt: l.issuedAt ?? new Date().toISOString(), issuer: l.issuer });
  const body = (payload.v === 2 ? PREMIUM_LICENCE_KEY_PREFIX : LICENCE_KEY_PREFIX) + b64url(Buffer.from(JSON.stringify(payload)));
  return `${body}.${b64url(sign(null, Buffer.from(body), priv))}`;
}

/** What the key says, without trusting it (for display before applying). */
export function decodeLicenceKey(key: string): LicencePayload {
  const k = key.trim();
  const prefix = k.startsWith(PREMIUM_LICENCE_KEY_PREFIX) ? PREMIUM_LICENCE_KEY_PREFIX : LICENCE_KEY_PREFIX;
  if (!k.startsWith(prefix)) throw new LicenceKeyError("bad_licence_key", "this is not a Q-Kuber licence key");
  const parts = k.slice(prefix.length).split(".");
  if (parts.length !== 2) throw new LicenceKeyError("bad_licence_key", "the licence key is incomplete: paste all of it");
  let raw: unknown;
  try { raw = JSON.parse(Buffer.from(parts[0]!, "base64url").toString("utf8")); } catch { throw new LicenceKeyError("bad_licence_key", "the licence key is damaged: paste it again"); }
  const p = LicencePayload.safeParse(raw);
  if (!p.success || (p.data.v === 2) !== (prefix === PREMIUM_LICENCE_KEY_PREFIX)) throw new LicenceKeyError("bad_licence_key", "the licence key's contents are not a Q-Kuber licence");
  return p.data;
}

/** Verify the signature against the trusted keys and return the payload. Binding to a tenant is the caller's check. */
export function verifyLicenceKey(key: string, trusted: KeyObject[]): LicencePayload {
  const payload = decodeLicenceKey(key);
  if (!trusted.length) throw new LicenceKeyError("licence_keys_unconfigured", "this deployment trusts no licence signing key (KUBER_LICENCE_PUBLIC_KEYS): ask your Q-Kuber provider");
  const pub = trusted.find((t) => keyIdOf(t) === payload.kid);
  if (!pub) throw new LicenceKeyError("licence_key_untrusted", "the licence was signed by a key this deployment does not trust");
  const k = key.trim(), dot = k.lastIndexOf(".");
  const ok = verify(null, Buffer.from(k.slice(0, dot)), pub, Buffer.from(k.slice(dot + 1), "base64url"));
  if (!ok) throw new LicenceKeyError("licence_key_forged", "the licence key's signature does not match its contents");
  return payload;
}
