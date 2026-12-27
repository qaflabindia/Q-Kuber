/**
 * Workspace ids people never have to know (ORG-14: self sign-up).
 *
 *   newWorkspaceId      the id of a workspace a new person is about to create: their name plus random
 *                       characters. Never chosen by them and never their email or its domain, so
 *                       nobody can aim at, guess or squat on another organisation's workspace.
 *   passkeyUserId       the WebAuthn user id of a new passkey: random bytes, then the workspace id.
 *   workspaceOfPasskey  reads it back from a sign-in (the authenticator returns it as userHandle), so
 *                       signing in needs no workspace name. It only says where to look: the core still
 *                       verifies the passkey against the credentials of that workspace.
 *   ANY_WORKSPACE       the scope of a sign-in challenge issued before the workspace is known. It is
 *                       not a valid workspace id, so nothing can be stored under it.
 */
import { randomBytes } from "node:crypto";

export const ANY_WORKSPACE = "_";
const TENANT_RE = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const MARK = 0x4b, RANDOM = 8, MAX_USER_ID = 64;                   // WebAuthn caps a user id at 64 bytes
const ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";                // no look-alikes

export function newWorkspaceId(name: string): string {
  const base = name.normalize("NFKD").toLowerCase().replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9]+/g, "-").slice(0, 30).replace(/^-+|-+$/g, "") || "workspace";
  let tail = "";
  while (tail.length < 8) for (const b of randomBytes(8)) if (b < 248 && tail.length < 8) tail += ALPHABET[b % ALPHABET.length];   // 248 = 8 × 31: no modulo bias
  return `${base}-${tail}`;
}

export function passkeyUserId(tenant: string): Uint8Array<ArrayBuffer> {
  const t = Buffer.from(tenant, "utf8");
  // Too long to carry: an opaque id, and that passkey signs in with the workspace name.
  if (1 + RANDOM + t.length > MAX_USER_ID) return new Uint8Array(randomBytes(32));
  return new Uint8Array(Buffer.concat([Buffer.from([MARK]), randomBytes(RANDOM), t]));
}

/** The workspace a passkey's base64url userHandle names, or null (a passkey made before ORG-14). */
export function workspaceOfPasskey(userHandle: unknown): string | null {
  if (typeof userHandle !== "string" || userHandle.length > 128) return null;
  const b = Buffer.from(userHandle, "base64url");
  if (b[0] !== MARK || b.length <= 1 + RANDOM) return null;
  const t = b.subarray(1 + RANDOM).toString("latin1");
  return TENANT_RE.test(t) ? t : null;
}
