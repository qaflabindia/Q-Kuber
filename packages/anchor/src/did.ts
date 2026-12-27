/**
 * Agent identities for GASTI receipts (the LENS design): each agent, each orchestrated task's agent session,
 * and the workspace's GASTI issuer is a Veramo `did:key` (Ed25519). Receipts carry W3C verifiable credentials
 * (JWT) signed with these keys, so anyone can check who signed a receipt from the DID alone, with no access to
 * Q-Kuber.
 *
 * Subjects: `agent:<name>` (an agent principal: agent:copilot, agent:policy, ...), `task:<uuid>` (the agent
 * session of an orchestrated task: the spawn tree's nodes) and `kuber:gasti` (the workspace's attestation of a
 * person's action, and of receipts written for events recorded before GASTI started).
 *
 * The 32-byte seed of each identity is sealed under the tenant's data key (the SeedVault) and kept in
 * es.gasti_identities, which no tenant request can read and nothing can change. Keys live in memory only
 * while the core runs.
 */
import { randomBytes } from "node:crypto";
import type { Sql } from "postgres";
import { createAgent, type ICredentialPlugin, type IDIDManager, type IKeyManager, type IResolver, type TAgent } from "@veramo/core";
import { DIDManager, MemoryDIDStore } from "@veramo/did-manager";
import { KeyManager, MemoryKeyStore, MemoryPrivateKeyStore } from "@veramo/key-manager";
import { KeyManagementSystem } from "@veramo/kms-local";
import { KeyDIDProvider, getDidKeyResolver } from "@veramo/did-provider-key";
import { DIDResolverPlugin } from "@veramo/did-resolver";
import { CredentialPlugin } from "@veramo/credential-w3c";
import { CredentialProviderJWT } from "@veramo/credential-jwt";
import { Resolver } from "did-resolver";

export const ISSUER_SUBJECT = "kuber:gasti";
const SUBJECT = /^(agent:[\w.@-]{1,100}|task:[0-9a-f-]{36}|kuber:gasti)$/;

/** Seals and opens identity seeds under the tenant's data key. */
export interface SeedVault {
  seal(tenant: string, subject: string, seedHex: string): Promise<unknown>;
  open(tenant: string, subject: string, sealed: unknown): Promise<string>;
}

type Signer = TAgent<IDIDManager & IKeyManager & IResolver & ICredentialPlugin>;
type Verifier = TAgent<IResolver & ICredentialPlugin>;

const resolver = () => new DIDResolverPlugin({ resolver: new Resolver({ ...getDidKeyResolver() }) });
let verifier: Verifier | null = null;

export interface CredentialCheck { verified: boolean; issuer: string | null; subject: Record<string, unknown> | null; error?: string }

/** Verify a receipt credential with nothing but its did:key (anyone can run this). */
export async function verifyReceiptCredential(jwt: string): Promise<CredentialCheck> {
  verifier ??= createAgent<IResolver & ICredentialPlugin>({ plugins: [resolver(), new CredentialPlugin([new CredentialProviderJWT()])] });
  try {
    const r = await verifier.verifyCredential({ credential: jwt });
    const body = JSON.parse(Buffer.from(jwt.split(".")[1] ?? "", "base64url").toString("utf8")) as { iss?: string; vc?: { credentialSubject?: Record<string, unknown> } };
    return { verified: r.verified, issuer: body.iss ?? null, subject: body.vc?.credentialSubject ?? null, ...(r.verified ? {} : { error: r.error?.message ?? "not verified" }) };
  } catch (e) {
    return { verified: false, issuer: null, subject: null, error: (e as Error).message };
  }
}

export class AgentIdentities {
  private readonly agent: Signer;
  private readonly dids = new Map<string, Promise<string>>();

  constructor(private readonly sql: Sql, private readonly vault: SeedVault) {
    this.agent = createAgent<IDIDManager & IKeyManager & IResolver & ICredentialPlugin>({ plugins: [
      new KeyManager({ store: new MemoryKeyStore(), kms: { local: new KeyManagementSystem(new MemoryPrivateKeyStore()) } }),
      new DIDManager({ store: new MemoryDIDStore(), defaultProvider: "did:key", providers: { "did:key": new KeyDIDProvider({ defaultKms: "local" }) } }),
      resolver(),
      new CredentialPlugin([new CredentialProviderJWT()]),
    ] });
  }

  /** The DID of a subject in a workspace, created (and sealed) on first use. */
  did(tenant: string, subject: string): Promise<string> {
    if (!SUBJECT.test(subject)) return Promise.reject(new Error(`not a GASTI identity subject: ${subject}`));
    const key = `${tenant}|${subject}`;
    let p = this.dids.get(key);
    if (!p) { p = this.load(tenant, subject, key); this.dids.set(key, p); p.catch(() => this.dids.delete(key)); }
    return p;
  }

  private async load(tenant: string, subject: string, alias: string): Promise<string> {
    const read = () => this.sql<{ did: string; seed: unknown }[]>`
      SELECT did, seed FROM es.gasti_identities WHERE tenant_id = ${tenant} AND subject = ${subject}`;
    let [row] = await read();
    let seed: string;
    if (row) seed = await this.vault.open(tenant, subject, row.seed);
    else {
      seed = randomBytes(32).toString("hex");
      const did = await this.create(alias, seed);
      const sealed = await this.vault.seal(tenant, subject, seed);
      await this.sql`INSERT INTO es.gasti_identities (tenant_id, subject, did, seed)
        VALUES (${tenant}, ${subject}, ${did}, ${this.sql.json(sealed as never)}) ON CONFLICT (tenant_id, subject) DO NOTHING`;
      [row] = await read();
      if (row!.did === did) return did;
      // Another core instance created it first: use theirs.
      await this.agent.didManagerDelete({ did });
      seed = await this.vault.open(tenant, subject, row!.seed);
    }
    const did = await this.create(alias, seed);
    if (did !== row!.did) throw new Error(`GASTI identity ${subject} of ${tenant} does not match its sealed seed`);
    return did;
  }

  private async create(alias: string, seed: string): Promise<string> {
    const existing = await this.agent.didManagerGetByAlias({ alias }).catch(() => null);
    if (existing) return existing.did;
    return (await this.agent.didManagerCreate({ alias, provider: "did:key", kms: "local", options: { keyType: "Ed25519", privateKeyHex: seed } })).did;
  }

  /** A W3C verifiable credential (JWT) issued by the subject's DID over `claims`. */
  async sign(tenant: string, subject: string, claims: Record<string, unknown>): Promise<string> {
    const issuer = await this.did(tenant, subject);
    const vc = await this.agent.createVerifiableCredential({
      credential: { issuer: { id: issuer }, type: ["VerifiableCredential", "KuberAgentTrustReceipt"], credentialSubject: claims },
      proofFormat: "jwt",
    });
    return (vc.proof as { jwt: string }).jwt;
  }
}
