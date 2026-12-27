#!/usr/bin/env node
/**
 * tally-connector pair --server https://… --tenant T --code KC-… [--name PC]
 * tally-connector check                      Tally answering? which companies are loaded
 * tally-connector choose --company "Name" --from 2025-04-01
 * tally-connector sync [--now]               one pass (the foreground run for support)
 * tally-connector run                        the service loop: a pass every interval, in off-hours
 * tally-connector status
 * tally-connector update [--apply]           look at Kuber's release feed; --apply stages a newer signed release (the service restarts onto it)
 * tally-connector rollback                   back to the previous version
 * tally-connector version
 * tally-connector boot                       (launcher) count this start, roll back a release that never confirmed itself, print the version to run
 * State lives in %PROGRAMDATA%\KuberTallyConnector (or ~/.kuber-tally-connector). Installing it as a Windows service is the installer's job (S14).
 */
import { homedir } from "node:os";
import { join } from "node:path";
import { Files } from "./config.ts";
import { defaultKeyStore } from "./keystore.ts";
import { consoleLogger } from "./log.ts";
import { check, choose, kuberFor, pair, tallyFor } from "./setup.ts";
import { syncOnce } from "./sync.ts";
import { RELEASE_PUBLIC_KEY } from "./release-key.ts";
import { bootCheck, checkFeed, confirmRelease, currentRelease, rollback, stageRelease, type Fetch } from "./update.ts";
import { VERSION } from "./version.ts";

const dir = process.env.KUBER_CONNECTOR_DIR ?? (process.platform === "win32" ? join(process.env.PROGRAMDATA ?? "C:\\ProgramData", "KuberTallyConnector") : join(homedir(), ".kuber-tally-connector"));
const argv = process.argv.slice(2), cmd = argv[0];
const arg = (n: string) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : undefined; };
const need = (n: string) => arg(n) ?? (() => { throw new Error(`--${n} is required`); })();
const today = () => new Date().toISOString().slice(0, 10);

async function main() {
  const files = new Files(dir), keys = defaultKeyStore(dir), log = consoleLogger;
  if (cmd === "pair") { await pair(files, keys, { server: need("server"), tenant: need("tenant"), code: need("code"), name: arg("name") ?? "Tally PC" }, log); console.log("Paired."); return; }
  if (cmd === "version") { console.log(JSON.stringify({ built: VERSION, running: (await currentRelease(dir))?.version ?? VERSION })); return; }
  // The launcher runs this from the installed (trusted) copy before it starts the current release: it counts the start, rolls a release
  // that never confirmed itself back, and prints the version to run (empty: the installed one).
  if (cmd === "boot") { const c = await bootCheck(dir, consoleLogger); console.log(c?.version ?? ""); return; }
  if (cmd === "rollback") { const r = await rollback(dir, log); console.log(r ? `Back to ${r.version}.` : "There is no previous version."); return; }
  const cfg = await files.config();
  if (!cfg) throw new Error("not paired yet: run `tally-connector pair` first");
  const tally = tallyFor(cfg);
  if (cmd === "check") { console.log(JSON.stringify(await check(tally), null, 2)); return; }
  if (cmd === "choose") { await choose(files, cfg, tally, need("company"), need("from")); console.log("Saved."); return; }
  if (cmd === "status") { console.log(JSON.stringify({ project: cfg.projectId, company: cfg.company ? true : false, ...(await files.state()) }, null, 2)); return; }
  if (cmd === "update") {
    const feed = arg("feed") ?? `${cfg.server.replace(/\/$/, "")}/connector/v1/releases`;
    const running = (await currentRelease(dir))?.version ?? VERSION;
    const got = await checkFeed({ feed, current: running, publicKey: RELEASE_PUBLIC_KEY, fetch: fetch as unknown as Fetch });
    if (got.status !== "available") { console.log(got.status === "refused" ? `Not updating: ${got.reason}.` : `Already on the newest release (${running}).`); return; }
    if (!argv.includes("--apply")) { console.log(`Release ${got.manifest.version} is available (running ${running}). Run with --apply to stage it.`); return; }
    const r = await stageRelease({ dir, feed, manifest: got.manifest, running, fetch: fetch as unknown as Fetch, log });
    console.log(r.ok ? `Staged ${r.version}. Restart the service to run it.` : `Not updated: ${r.reason}.`);
    return;
  }
  const kuber = await kuberFor(cfg, keys, log);
  const deps = { cfg, files, tally, kuber, log, today };
  if (cmd === "sync") { console.log(await syncOnce(deps, { now: argv.includes("--now") })); return; }
  if (cmd === "run") {
    for (;;) { const r = await syncOnce(deps); await confirmRelease(dir); if (r === "revoked") { console.error("This connector was revoked in Kuber. Pair it again with a new code."); process.exit(2); }
      await new Promise((res) => setTimeout(res, cfg.intervalMinutes * 60_000)); }
  }
  console.error("usage: tally-connector pair|check|choose|sync|run|status|update|rollback|version");
  process.exit(1);
}
main().catch((e) => { console.error(e instanceof Error ? e.message : "failed"); process.exit(1); });
