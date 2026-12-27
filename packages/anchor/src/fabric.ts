/**
 * Hyperledger Fabric anchor provider, through the Fabric Gateway (peer gRPC, Fabric 2.4+).
 * One long-lived gateway connection; the chaincode is `ledger/chaincode/kuber-anchor`.
 *
 * Environment:
 *   KUBER_FABRIC_PEER_ENDPOINT  grpcs://host:port of a gateway peer
 *   KUBER_FABRIC_TLS_CA         PEM file of the peer's TLS CA (required for grpcs)
 *   KUBER_FABRIC_HOST_ALIAS     TLS server name when it differs from the endpoint host
 *   KUBER_FABRIC_MSP_ID         MSP of the submitting identity
 *   KUBER_FABRIC_CERT           PEM file of the submitting identity's X.509 certificate
 *   KUBER_FABRIC_KEY            PEM file of its private key
 *   KUBER_FABRIC_CHANNEL        channel (default kuber)
 *   KUBER_FABRIC_CHAINCODE      chaincode name (default kuber-anchor)
 */
import { createPrivateKey } from "node:crypto";
import { readFileSync } from "node:fs";
import * as grpc from "@grpc/grpc-js";
import { connect, signers, type Contract, type Gateway } from "@hyperledger/fabric-gateway";
import type { AnchorProvider, AnchorRecord, OnChainAnchor } from "./provider.ts";
import type { OnChainReceipt, TaskHead, TrustLedger } from "./gasti.ts";

export interface FabricConfig {
  endpoint: string; tlsCa?: string; hostAlias?: string;
  mspId: string; certificate: string; privateKey: string;
  channel: string; chaincode: string;
}

export function fabricConfigFromEnv(env: NodeJS.ProcessEnv = process.env): FabricConfig {
  const need = (k: string) => { const v = env[k]; if (!v) throw new Error(`${k} is required for the Fabric anchor provider`); return v; };
  const file = (k: string) => readFileSync(need(k), "utf8");
  return {
    endpoint: need("KUBER_FABRIC_PEER_ENDPOINT"),
    tlsCa: env.KUBER_FABRIC_TLS_CA ? readFileSync(env.KUBER_FABRIC_TLS_CA, "utf8") : undefined,
    hostAlias: env.KUBER_FABRIC_HOST_ALIAS || undefined,
    mspId: need("KUBER_FABRIC_MSP_ID"), certificate: file("KUBER_FABRIC_CERT"), privateKey: file("KUBER_FABRIC_KEY"),
    channel: env.KUBER_FABRIC_CHANNEL || "kuber", chaincode: env.KUBER_FABRIC_CHAINCODE || "kuber-anchor",
  };
}

export function parseEndpoint(value: string): { address: string; secure: boolean } {
  const u = new URL(value.includes("://") ? value : `grpcs://${value}`);
  if (u.protocol !== "grpc:" && u.protocol !== "grpcs:") throw new RangeError("Fabric peer endpoint must use grpc:// or grpcs://");
  if (!u.hostname || !u.port) throw new RangeError("Fabric peer endpoint must name a host and port");
  return { address: `${u.hostname}:${u.port}`, secure: u.protocol === "grpcs:" };
}

export class FabricAnchorProvider implements AnchorProvider, TrustLedger {
  readonly name = "fabric";
  private readonly client: grpc.Client;
  private readonly gateway: Gateway;
  private readonly contract: Contract;

  constructor(c: FabricConfig) {
    const ep = parseEndpoint(c.endpoint);
    if (ep.secure && !c.tlsCa) throw new Error("KUBER_FABRIC_TLS_CA is required for a grpcs:// peer");
    const creds = ep.secure ? grpc.credentials.createSsl(Buffer.from(c.tlsCa!)) : grpc.credentials.createInsecure();
    this.client = new grpc.Client(ep.address, creds, c.hostAlias ? { "grpc.ssl_target_name_override": c.hostAlias, "grpc.default_authority": c.hostAlias } : {});
    this.gateway = connect({
      client: this.client,
      identity: { mspId: c.mspId, credentials: Buffer.from(c.certificate) },
      signer: signers.newPrivateKeySigner(createPrivateKey(c.privateKey)),
      evaluateOptions: () => ({ deadline: Date.now() + 10_000 }),
      endorseOptions: () => ({ deadline: Date.now() + 30_000 }),
      submitOptions: () => ({ deadline: Date.now() + 10_000 }),
      commitStatusOptions: () => ({ deadline: Date.now() + 60_000 }),
    });
    this.contract = this.gateway.getNetwork(c.channel).getContract(c.chaincode);
  }

  async record(a: AnchorRecord) {
    const submitted = await this.contract.submitAsync("RecordAnchor", {
      arguments: [a.namespace, a.tenantId, String(a.seq), a.root, a.prevRoot, String(a.leafCount)],
    });
    const status = await submitted.getStatus();
    if (!status.successful) throw new Error(`Fabric transaction ${status.transactionId} was not committed (validation code ${status.code})`);
    return { txId: status.transactionId };
  }

  async fetch(namespace: string, tenantId: string, seq: number): Promise<OnChainAnchor | null> {
    const out = Buffer.from(await this.contract.evaluateTransaction("GetAnchor", namespace, tenantId, String(seq))).toString("utf8");
    return out ? JSON.parse(out) as OnChainAnchor : null;
  }

  async headSeq(namespace: string, tenantId: string): Promise<number> {
    const out = Buffer.from(await this.contract.evaluateTransaction("GetHeadSeq", namespace, tenantId)).toString("utf8");
    return Number(out || "0");
  }

  // ---------------------------------------------------------------- GASTI agent trust receipts (gasti.ts)
  async recordStateTransitions(batch: string[][]) {
    const submitted = await this.contract.submitAsync("RecordStateTransitions", { arguments: [JSON.stringify(batch)] });
    const status = await submitted.getStatus();
    if (!status.successful) throw new Error(`Fabric transaction ${status.transactionId} was not committed (validation code ${status.code})`);
    return { txId: status.transactionId };
  }

  async queryReceipt(id: string): Promise<OnChainReceipt | null> {
    try { return JSON.parse(Buffer.from(await this.contract.evaluateTransaction("QueryReceipt", id)).toString("utf8")) as OnChainReceipt; }
    catch (e) { if (/does not exist/.test(fabricMessage(e))) return null; throw e; }
  }

  async taskHistory(taskId: string): Promise<OnChainReceipt[]> {
    const out = Buffer.from(await this.contract.evaluateTransaction("GetTaskHistory", taskId)).toString("utf8");
    return out ? JSON.parse(out) as OnChainReceipt[] : [];
  }

  async taskHead(taskId: string): Promise<TaskHead | null> {
    const out = Buffer.from(await this.contract.evaluateTransaction("GetTaskHead", taskId)).toString("utf8");
    return out ? JSON.parse(out) as TaskHead : null;
  }

  async close() { this.gateway.close(); this.client.close(); }
}

/** The chaincode's own message inside a Fabric Gateway error (it sits in the error details). */
export function fabricMessage(e: unknown): string {
  const err = e as { message?: string; details?: { message?: string }[] };
  return [err.message ?? String(e), ...(err.details ?? []).map((d) => d.message ?? "")].join("; ");
}
