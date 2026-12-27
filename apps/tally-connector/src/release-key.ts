/**
 * The public half of Kuber's release-signing key, raw Ed25519 as base64. Empty until a release key exists: a connector built without
 * one refuses every update (it keeps running the version it has). The build script prints the value to put here; the private half
 * is never in the repository or on the customer's PC.
 */
export const RELEASE_PUBLIC_KEY = "";
