/**
 * KUBER_ANCHOR selects the ledger: unset or "off" (no anchoring), "fabric" (Hyperledger Fabric,
 * see fabric.ts). The in-memory ledger is for tests only and is never chosen from the environment,
 * because anchors it holds vanish on restart.
 * KUBER_ANCHOR_NAMESPACE names this deployment on the ledger (default: the cell id).
 * KUBER_ANCHOR_INTERVAL_SECONDS is the pass interval (default 60).
 */
import type { AnchorProvider } from "./provider.ts";

export interface AnchorSettings { provider: AnchorProvider; namespace: string; intervalMs: number }

export async function anchorFromEnv(cellId: string, env: NodeJS.ProcessEnv = process.env): Promise<AnchorSettings | null> {
  const kind = (env.KUBER_ANCHOR ?? "off").toLowerCase();
  if (kind === "off" || kind === "") return null;
  if (kind !== "fabric") throw new Error(`KUBER_ANCHOR=${kind} is not supported (use fabric or off)`);
  const { FabricAnchorProvider, fabricConfigFromEnv } = await import("./fabric.ts");
  const interval = Number(env.KUBER_ANCHOR_INTERVAL_SECONDS ?? "60");
  if (!Number.isFinite(interval) || interval < 1) throw new Error("KUBER_ANCHOR_INTERVAL_SECONDS must be a positive number");
  return { provider: new FabricAnchorProvider(fabricConfigFromEnv(env)), namespace: env.KUBER_ANCHOR_NAMESPACE || cellId, intervalMs: interval * 1000 };
}
