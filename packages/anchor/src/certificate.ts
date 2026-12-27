/**
 * Audit certificate for one event and the events of its workflow (same correlation id): for each,
 * the proof that it sits under a head anchored on the distributed ledger.
 *
 * A proof carries the event's link inputs (previous link, digest), the digests of the later events
 * up to the anchored head, the Merkle audit path of that head, and the ledger transaction. Anyone can
 * check it with verifyCertificate and read access to the ledger: no Q-Kuber keys or database needed.
 *
 * What it does not prove: digests are salted, so a proof shows an event's position and that nothing
 * before the anchor was changed, not its content (reveal that separately). The envelope (principal,
 * times) is recorded as stored; it is not an input to the link chain.
 */
import type { TransactionSql } from "postgres";
import { linkOf, openEventData, isSealed, type EventStore, GENESIS_LINK } from "@kuber/eventstore";
import { inclusionPath, leafData, leafHash, rootFromPath } from "./merkle.ts";
import type { AnchorProvider } from "./provider.ts";

export interface EventProof {
  eventId: string; type: string; streamId: string; version: number;
  principal: unknown; occurredAt: string; recordedAt: string;
  prevLink: string; digest: string; link: string;
  /** Digests of the stream's later events up to the anchored head. */
  following: { version: number; digest: string }[];
  anchor: null | {
    headVersion: number; headLink: string; leafIndex: number; treeSize: number; path: string[];
    seq: number; root: string; prevRoot: string; txId: string; provider: string; anchoredAt: string;
  };
}

export interface AuditCertificate {
  version: 1; issuedAt: string; namespace: string; tenantId: string; correlationId: string | null;
  subject: EventProof; workflow: EventProof[];
  limitations: string[];
}

type Row = { event_id: string; stream_id: string; stream_version: number; type: string; data: unknown; meta: Record<string, unknown>; recorded_at: Date; link: string | null };

const LIMITATIONS = [
  "Digests are salted: a proof shows the event's place in its stream and that nothing up to the anchor changed, not the event's content.",
  "Principal and times come from the event envelope, which is not an input to the link chain.",
];

export async function auditCertificate(store: EventStore, namespace: string, tenantId: string, eventId: string): Promise<AuditCertificate | null> {
  const keys = await store.keys(tenantId);
  return store.tenantTx(tenantId, async (t) => {
    const [subject] = await t<Row[]>`SELECT event_id, stream_id, stream_version, type, data, meta, recorded_at, link FROM es.events WHERE event_id = ${eventId}`;
    if (!subject) return null;
    const correlationId = typeof subject.meta.correlationId === "string" ? subject.meta.correlationId : null;
    const related = correlationId ? await t<Row[]>`
      SELECT event_id, stream_id, stream_version, type, data, meta, recorded_at, link FROM es.events
      WHERE meta->>'correlationId' = ${correlationId} AND event_id <> ${eventId} ORDER BY global_position LIMIT 100` : [];
    const digest = (r: Pick<Row, "event_id" | "type" | "stream_id" | "data">) => {
      if (!isSealed(r.data)) throw new Error(`event ${r.event_id} is not sealed; it has no chain digest`);
      return openEventData(keys, r.event_id, r.type, r.stream_id, r.data).digest;
    };
    const prove = (r: Row) => proofOf(t, namespace, tenantId, r, digest);
    return {
      version: 1, issuedAt: new Date().toISOString(), namespace, tenantId, correlationId,
      subject: await prove(subject), workflow: await Promise.all(related.map(prove)), limitations: LIMITATIONS,
    } satisfies AuditCertificate;
  });
}

async function proofOf(t: TransactionSql, namespace: string, tenantId: string, r: Row,
                       digest: (r: Pick<Row, "event_id" | "type" | "stream_id" | "data">) => string): Promise<EventProof> {
  if (!r.link) throw new Error(`event ${r.event_id} has no chain link`);
  const [prev] = r.stream_version > 1 ? await t<{ link: string }[]>`
    SELECT link FROM es.events WHERE stream_id = ${r.stream_id} AND stream_version = ${r.stream_version - 1}` : [];
  const base: EventProof = {
    eventId: r.event_id, type: r.type, streamId: r.stream_id, version: r.stream_version,
    principal: r.meta.principal, occurredAt: String(r.meta.occurredAt), recordedAt: r.recorded_at.toISOString(),
    prevLink: prev?.link ?? GENESIS_LINK, digest: digest(r), link: r.link, following: [], anchor: null,
  };
  const [cover] = await t<{ seq: number; leaf_index: number; stream_version: number; link: string; root: string; prev_root: string; leaf_count: number; tx_id: string; provider: string; anchored_at: Date }[]>`
    SELECT l.seq, l.leaf_index, l.stream_version, l.link, b.root, b.prev_root, b.leaf_count, b.tx_id, b.provider, b.anchored_at
    FROM es.anchor_leaves l JOIN es.anchor_batches b ON b.tenant_id = l.tenant_id AND b.seq = l.seq
    WHERE l.stream_id = ${r.stream_id} AND l.stream_version >= ${r.stream_version} AND b.state = 'anchored'
    ORDER BY l.stream_version LIMIT 1`;
  if (!cover) return base;
  const later = await t<Row[]>`
    SELECT event_id, stream_id, stream_version, type, data, meta, recorded_at, link FROM es.events
    WHERE stream_id = ${r.stream_id} AND stream_version > ${r.stream_version} AND stream_version <= ${cover.stream_version} ORDER BY stream_version`;
  const leaves = await t<{ stream_id: string; stream_version: number; link: string }[]>`
    SELECT stream_id, stream_version, link FROM es.anchor_leaves WHERE tenant_id = ${tenantId} AND seq = ${cover.seq} ORDER BY leaf_index`;
  const hashes = leaves.map((l) => leafHash(leafData(namespace, tenantId, { streamId: l.stream_id, version: l.stream_version, link: l.link })));
  return {
    ...base,
    following: later.map((e) => ({ version: e.stream_version, digest: digest(e) })),
    anchor: {
      headVersion: cover.stream_version, headLink: cover.link, leafIndex: cover.leaf_index, treeSize: cover.leaf_count,
      path: inclusionPath(hashes, cover.leaf_index), seq: cover.seq, root: cover.root, prevRoot: cover.prev_root,
      txId: cover.tx_id, provider: cover.provider, anchoredAt: cover.anchored_at.toISOString(),
    },
  };
}

/** Check one proof: link inputs, the walk to the anchored head, the Merkle path and the ledger record. */
export async function verifyProof(p: EventProof, namespace: string, tenantId: string, ledger: AnchorProvider): Promise<string[]> {
  const problems: string[] = [];
  const where = `${p.streamId}#${p.version}`;
  if (linkOf(p.prevLink, p.digest, p.streamId, p.version) !== p.link) problems.push(`${where}: link does not follow from its previous link and digest`);
  if (!p.anchor) { problems.push(`${where}: not yet anchored`); return problems; }
  let link = p.link, v = p.version;
  for (const f of p.following) {
    if (f.version !== v + 1) { problems.push(`${where}: chain to the anchored head skips version ${v + 1}`); return problems; }
    link = linkOf(link, f.digest, p.streamId, f.version); v = f.version;
  }
  if (v !== p.anchor.headVersion || link !== p.anchor.headLink) problems.push(`${where}: chain does not reach the anchored head`);
  const leaf = leafHash(leafData(namespace, tenantId, { streamId: p.streamId, version: p.anchor.headVersion, link: p.anchor.headLink }));
  if (rootFromPath(leaf, p.anchor.leafIndex, p.anchor.treeSize, p.anchor.path) !== p.anchor.root) problems.push(`${where}: Merkle path does not lead to the anchored root`);
  const onChain = await ledger.fetch(namespace, tenantId, p.anchor.seq);
  if (!onChain) problems.push(`${where}: anchor ${p.anchor.seq} is not on the ledger`);
  else if (onChain.root !== p.anchor.root || onChain.leafCount !== p.anchor.treeSize || onChain.txId !== p.anchor.txId) {
    problems.push(`${where}: the ledger's anchor ${p.anchor.seq} differs from the certificate`);
  }
  return problems;
}

export async function verifyCertificate(c: AuditCertificate, ledger: AnchorProvider): Promise<string[]> {
  const out: string[] = [];
  for (const p of [c.subject, ...c.workflow]) out.push(...await verifyProof(p, c.namespace, c.tenantId, ledger));
  return out;
}
