/**
 * Merkle tree over chain heads, as specified for Certificate Transparency (RFC 9162 §2.1):
 * leaf = sha256(0x00 ‖ data), node = sha256(0x01 ‖ left ‖ right), split at the largest power of two
 * below n. The domain-separation bytes stop a leaf being passed off as an interior node.
 */
import { createHash } from "node:crypto";

export const GENESIS_ROOT = "0".repeat(64);

const sha = (...parts: Buffer[]) => { const h = createHash("sha256"); for (const p of parts) h.update(p); return h.digest(); };
const LEAF = Buffer.from([0]), NODE = Buffer.from([1]);

export interface Head { streamId: string; version: number; link: string }

/** What a leaf commits to: the deployment namespace, tenant, stream, version and link. */
export const leafData = (namespace: string, tenantId: string, h: Head) =>
  `kuber-anchor/v1|${namespace}|${tenantId}|${h.streamId}|${h.version}|${h.link}`;

export const leafHash = (data: string) => sha(LEAF, Buffer.from(data, "utf8"));
const nodeHash = (l: Buffer, r: Buffer) => sha(NODE, l, r);
const split = (n: number) => { let k = 1; while (k << 1 < n) k <<= 1; return k; };

function mth(leaves: Buffer[]): Buffer {
  if (leaves.length === 1) return leaves[0]!;
  const k = split(leaves.length);
  return nodeHash(mth(leaves.slice(0, k)), mth(leaves.slice(k)));
}

export function merkleRoot(leaves: Buffer[]): string {
  if (!leaves.length) throw new Error("a Merkle tree needs at least one leaf");
  return mth(leaves).toString("hex");
}

/** Audit path for leaf `m` (RFC 9162 §2.1.3.1), bottom-up. */
export function inclusionPath(leaves: Buffer[], m: number): string[] {
  if (m < 0 || m >= leaves.length) throw new RangeError(`leaf ${m} is outside a tree of ${leaves.length}`);
  const path = (d: Buffer[], i: number): Buffer[] => {
    if (d.length === 1) return [];
    const k = split(d.length);
    return i < k ? [...path(d.slice(0, k), i), mth(d.slice(k))] : [...path(d.slice(k), i - k), mth(d.slice(0, k))];
  };
  return path(leaves, m).map((b) => b.toString("hex"));
}

/** Recompute the root from a leaf hash and its audit path (RFC 9162 §2.1.3.2). */
export function rootFromPath(leaf: Buffer, index: number, treeSize: number, path: string[]): string | null {
  if (index < 0 || index >= treeSize) return null;
  let fn = index, sn = treeSize - 1, r = leaf;
  for (const p of path) {
    const node = Buffer.from(p, "hex");
    if (sn === 0) return null;
    if (fn & 1 || fn === sn) {
      r = nodeHash(node, r);
      if (!(fn & 1)) while (fn !== 0 && !(fn & 1)) { fn >>= 1; sn >>= 1; }
    } else {
      r = nodeHash(r, node);
    }
    fn >>= 1; sn >>= 1;
  }
  return sn === 0 ? r.toString("hex") : null;
}
