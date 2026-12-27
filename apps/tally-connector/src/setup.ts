/** Setup, one step at a time: pair with a code from Kuber, check Tally and list its companies, choose the company, see what will be sent. */
import { generateKeyPairSync, createPrivateKey, createPublicKey } from "node:crypto";
import { defaultConfig, type Config, type Files } from "./config.ts";
import type { KeyStore } from "./keystore.ts";
import { Kuber } from "./kuber.ts";
import type { Logger } from "./log.ts";
import { Tally } from "./tally.ts";

type Fetch = ConstructorParameters<typeof Kuber>[0]["fetch"];

/** Make the keypair here (the private half never leaves), exchange the code for a connector identity, and save what pairing returned. */
export async function pair(files: Files, keys: KeyStore, o: { server: string; tenant: string; code: string; name: string; fetch?: Fetch }, log: Logger): Promise<Config> {
  await files.init();
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const raw = Buffer.from(publicKey.export({ format: "jwk" }).x as string, "base64url");
  const body = Buffer.from(JSON.stringify({ tenantId: o.tenant, code: o.code, publicKey: raw.toString("base64"), name: o.name }));
  const f = o.fetch ?? (async (url, init) => { const r = await fetch(url, init as RequestInit); return { status: r.status, text: () => r.text() }; });
  const res = await f(`${o.server}/connector/v1/pair`, { method: "POST", headers: { "content-type": "application/json" }, body });
  const text = await res.text();
  if (res.status !== 201) { let m = `pairing was refused (${res.status})`; try { m = JSON.parse(text).message ?? m; } catch { /* keep */ } throw new Error(m); }
  const r = JSON.parse(text) as { connectorId: string; projectId: string };
  await keys.set(privateKey.export({ format: "der", type: "pkcs8" }) as Buffer);
  const cfg = defaultConfig({ server: o.server, tenant: o.tenant, connectorId: r.connectorId, projectId: r.projectId });
  await files.saveConfig(cfg);
  log("paired");
  return cfg;
}

export async function kuberFor(cfg: Config, keys: KeyStore, log: Logger, fetchImpl?: Fetch, extra: { sleep?: (ms: number) => Promise<void>; backoffMs?: number } = {}) {
  const der = await keys.get();
  if (!der) throw new Error("this PC has no connector key: pair it first");
  void createPublicKey(createPrivateKey({ key: der, format: "der", type: "pkcs8" }));
  return new Kuber({ server: cfg.server, tenant: cfg.tenant, connectorId: cfg.connectorId, key: der, log, ...(fetchImpl ? { fetch: fetchImpl } : {}), ...extra });
}

export const tallyFor = (cfg: Config, extra: { sleep?: (ms: number) => Promise<void> } = {}) => new Tally({ host: cfg.tally.host, port: cfg.tally.port, throttleMs: cfg.throttleMs, ...extra });

/** Is Tally answering, which companies are loaded? */
export async function check(tally: Tally) { await tally.ping(); return { companies: await tally.companies() }; }

/** Choose which loaded company belongs to this project and from which month its history starts. */
export async function choose(files: Files, cfg: Config, tally: Tally, name: string, from: string): Promise<Config> {
  if (!/^\d{4}-\d{2}-01$/.test(from)) throw new Error("the start date must be the first day of a month, like 2025-04-01");
  const loaded = await tally.companies();
  if (!loaded.includes(name)) throw new Error("that company is not loaded in Tally: open it in Tally first");
  const next = { ...cfg, company: { name, from } };
  await files.saveConfig(next);
  return next;
}
