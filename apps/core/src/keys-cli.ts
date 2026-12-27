/**
 * Operator commands for keys and ciphertext. Run with the database OWNER connection.
 *
 *   keys init <file>                  create a master key file (mode 0600); refuses to overwrite
 *   keys status                       master keys, tenant key versions, shredded tenants
 *   keys verify [--full]              link chains and deep digests from each stream's verified checkpoint
 *                                     (--full: every stream from its first event), anything still plaintext,
 *                                     anything left of a shredded tenant (database and work memory);
 *                                     moves the checkpoints of streams that verified cleanly
 *   keys encrypt-legacy               seal data written before encryption (one-time migration)
 *   keys rotate-master                add a new master key, re-wrap every tenant key under it and re-sign the
 *                                     chain checkpoints it replaces (each only if its old signature and link verify)
 *   keys sign-checkpoints [--adopt-unsigned]   re-sign checkpoints signed by a non-active master key; with the flag
 *                                     also checkpoints from before signing (run keys verify --full first)
 *   keys retire-master <kekId>        remove an old master key once nothing is wrapped with it or signed by it
 *   keys rotate-tenant <tenant>       new data key for a tenant and re-encrypt under it
 *   keys drop-retired <tenant>        drop retired data keys: after a 5-minute grace, when no stored value uses
 *                                     them and no envelope sealed with them is within the bus retention window
 *   keys shred <tenant> --reason "…"  crypto-shred a tenant (irreversible); also appended to the shred ledger;
 *                                     purges its readable rows and deletes its work memory records
 *   keys purge-shredded               purge readable rows of every shredded tenant again (run ~2 min after shred)
 *   keys reapply-shreds [ledger]      after a restore: re-shred and purge every tenant in the shred ledger
 *   keys prune-outbox                 delete published outbox rows the broker no longer retains
 *   keys purge-bus                    drop broker messages (events live in PostgreSQL); recorded for drop-retired
 *   keys ops <command>                operational commands (see ops-cli.ts: status, dead letters, rebuild, certify)
 *   keys backup-encrypt | backup-decrypt   stdin to stdout (used by scripts/backup.sh, restore.sh)
 *   keys record-check <check> ok|failed [detail]   record a check's outcome for /metrics (backup.sh records "backup")
 *   keys anchor-status                ledger anchoring: batches committed and waiting, oldest wait, failed attempts
 *   keys anchor-run [--tenant <t>]    one anchoring pass now (the core also runs one every interval)
 *   keys anchor-verify [--tenant <t>] every anchored head against the event store and the ledger; exit 1 on a problem
 *   keys anchor-certificate <tenant> <eventId> [--verify]   audit certificate (JSON) for an event and its workflow
 *   keys gasti-status                 GASTI trust receipts: recorded, on the ledger, waiting; the recorder's position
 *   keys gasti-verify [--tenant <t>] [--full]   receipts against the event store, the ledger and their DID signatures; exit 1 on a problem
 *   keys gasti-history <tenant> <taskId>        a task's receipt chain as the ledger holds it (JSON)
 *
 * Environment: KUBER_MASTER_KEY_FILE, MIGRATION_URL (owner), NATS_URL (purge-bus only),
 * KUBER_ANCHOR and KUBER_FABRIC_* (anchor-*; see packages/anchor/src/config.ts and fabric.ts),
 * KUBER_BUS_RETENTION_DAYS (default 7, must match the core), KUBER_SHRED_LEDGER (default
 * shredded.jsonl next to the master key file: keep it with the key file, not with the backups),
 * KUBER_MEMORY_CONFIG (engine.json naming the work memory database; default memory/engine.json beside
 * the master key file; with neither, database KUBER_MEMORY_DATABASE, default kuber_memory, on MIGRATION_URL's server).
 */
import postgres from "postgres";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { LocalFileKms, Keyring, decryptStream, encryptStream } from "@kuber/crypto";
import { EventStore } from "@kuber/eventstore";
import { purgeKuberStreams } from "@kuber/bus";
import { Anchorer, anchorFromEnv, auditCertificate, verifyCertificate, verifyReceiptCredential, type TrustLedger } from "@kuber/anchor";
import { gastiRecorder } from "./gasti.ts";
import { KeyAdmin } from "./keys-admin.ts";
import { workMemoryRecords } from "./memory-records.ts";
import { MONITORED_CHECKS, recordCheck, type CheckName } from "./check-status.ts";
import { migrateCell } from "./cell.ts";

const [cmd, ...args] = process.argv.slice(2);
if (cmd === "ops") { await import("./ops-cli.ts"); process.exit(process.exitCode ?? 0); }
const need = (k: string) => { const v = process.env[k]; if (!v) { console.error(`missing ${k}`); process.exit(2); } return v; };
const flag = (name: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };

if (cmd === "init") {
  const file = args[0] ?? need("KUBER_MASTER_KEY_FILE");
  const id = LocalFileKms.create(file);
  console.log(`created ${file} with master key ${id} (mode 0600). Back this file up separately from database backups:\nwithout it the data cannot be decrypted; with it and a backup, it can.`);
  process.exit(0);
}

if (cmd === "backup-encrypt" || cmd === "backup-decrypt") {
  // stdin -> stdout; no database connection. Used by scripts/backup.sh and scripts/restore.sh.
  const k = LocalFileKms.load(need("KUBER_MASTER_KEY_FILE"), { strictPermissions: process.env.KUBER_KEY_FILE_STRICT !== "false" });
  const t = cmd === "backup-encrypt" ? await encryptStream(k, "backup") : decryptStream(k);
  await pipeline(process.stdin, t, process.stdout);
  process.exit(0);
}

const kms = LocalFileKms.load(need("KUBER_MASTER_KEY_FILE"), { strictPermissions: process.env.KUBER_KEY_FILE_STRICT !== "false" });
// Bring the schema up to date first (encrypt-legacy may run before the new core has ever started).
await migrateCell(need("MIGRATION_URL"), process.env.APP_ROLE);
const sql = postgres(need("MIGRATION_URL"), { max: 2, onnotice: () => undefined });
const keyring = new Keyring(sql, kms, 0);
const store = new EventStore(sql, "admin", { keyring, legacy: "allow", signCheckpoints: true });
const busRetentionMs = Number(process.env.KUBER_BUS_RETENTION_DAYS ?? "7") * 86_400_000;
const memory = workMemoryRecords(need("MIGRATION_URL"));
const admin = new KeyAdmin(sql, keyring, store, undefined, { busRetentionMs, memory });
const ledger = process.env.KUBER_SHRED_LEDGER ?? join(dirname(need("KUBER_MASTER_KEY_FILE")), "shredded.jsonl");
const operator = process.env.USER ? `operator:${process.env.USER}` : "operator";

try {
  switch (cmd) {
    case "status": {
      const s = await keyring.status(), usage = await keyring.kekUsage();
      console.log(`KMS ${kms.name}; active master key ${kms.activeKekId()}`);
      const signed = await store.checkpointKeyUsage();
      for (const id of kms.kekIds()) console.log(`  ${id}${id === kms.activeKekId() ? " (active)" : ""}: wraps ${usage[id] ?? 0} tenant key(s); signs ${signed[id] ?? 0} chain checkpoint(s)`);
      if (signed.unsigned) console.log(`  ${signed.unsigned} chain checkpoint(s) unsigned (taken before signing): run a full "keys verify --full", then "keys sign-checkpoints --adopt-unsigned"`);
      for (const k of s.keys) console.log(`  tenant ${k.tenant_id} ${k.purpose} v${k.version} ${k.state} under ${k.kek_id}`);
      for (const x of s.shredded) console.log(`  SHREDDED ${x.tenant_id} at ${x.shredded_at.toISOString()} (${x.reason})`);
      break;
    }
    case "verify": {
      const full = args.includes("--full");
      const v = await admin.verify(true, { incremental: !full, record: true });
      console.log(full ? `${v.events} events in ${v.streams} streams (full verification from the first event)`
        : `${v.events} events verified in ${v.streams} streams (${v.resumed} resumed at their verified checkpoint; run "keys verify --full" to re-check all history)`);
      if (v.checkpointsUnsigned) console.log(`${v.checkpointsUnsigned} chain checkpoint(s) are unsigned (taken before signing): after a clean full verification run "keys sign-checkpoints --adopt-unsigned"`);
      console.log(v.problems.length ? `PROBLEMS:\n  ${v.problems.join("\n  ")}` : `link chains intact; every digest matches its decrypted payload; ${v.checkpointed} checkpoint(s) moved`);
      console.log(Object.keys(v.plaintext).length ? `STILL PLAINTEXT: ${JSON.stringify(v.plaintext)} (run: keys encrypt-legacy)` : "no plaintext in events or sealed columns");
      if (Object.keys(v.residue).length) console.log(`READABLE AFTER SHRED: ${JSON.stringify(v.residue)} (run: keys purge-shredded)`);
      if (v.unchecked.length) console.log(`NOT CHECKED FOR SHREDDED TENANTS:\n  ${v.unchecked.join("\n  ")}`);
      else if (!Object.keys(v.residue).length) console.log("nothing readable remains for shredded tenants");
      if (v.unclassified.length) console.log(`TENANT TABLES MISSING FROM THE RETENTION INVENTORY: ${v.unclassified.join(", ")}`);
      process.exitCode = v.problems.length || Object.keys(v.plaintext).length || Object.keys(v.residue).length || v.unclassified.length || v.unchecked.length ? 1 : 0;
      break;
    }
    case "encrypt-legacy": console.log(await admin.encryptLegacy()); break;
    case "rotate-master": {
      const id = kms.addKek();
      const wrapped = await keyring.rewrapAll(), cp = await store.resignCheckpoints();
      console.log(`new master key ${id}; re-wrapped ${wrapped} tenant key(s); re-signed ${cp.resigned} chain checkpoint(s). Retire the old key with: keys retire-master <id>`);
      if (cp.problems.length) { console.log(`CHECKPOINTS NOT RE-SIGNED:\n  ${cp.problems.join("\n  ")}`); process.exitCode = 1; }
      break;
    }
    case "retire-master": {
      const id = args[0]; if (!id) throw new Error("usage: keys retire-master <kekId>");
      const used = (await keyring.kekUsage())[id] ?? 0;
      if (used) throw new Error(`${id} still wraps ${used} key(s); run rotate-master first`);
      const signs = (await store.checkpointKeyUsage())[id] ?? 0;
      if (signs) throw new Error(`${id} still signs ${signs} chain checkpoint(s); run rotate-master (or keys sign-checkpoints) first. Removing it would make them unverifiable`);
      kms.removeKek(id); console.log(`removed ${id}. Backups taken before its retirement need an old copy of the key file.`);
      break;
    }
    case "sign-checkpoints": {
      const r = await store.resignCheckpoints({ adoptUnsigned: args.includes("--adopt-unsigned") });
      console.log(`re-signed ${r.resigned} chain checkpoint(s) under ${kms.activeKekId()}`);
      if (r.problems.length) { console.log(`NOT RE-SIGNED:\n  ${r.problems.join("\n  ")}`); process.exitCode = 1; }
      break;
    }
    case "rotate-tenant": {
      const t = args[0]; if (!t) throw new Error("usage: keys rotate-tenant <tenant>");
      const v = await keyring.rotateTenant(t);
      console.log(`tenant ${t} now writes with data key v${v}`, await admin.reencrypt(t));
      break;
    }
    case "drop-retired": {
      const t = args[0]; if (!t) throw new Error("usage: keys drop-retired <tenant>");
      console.log(await admin.dropRetired(t));
      break;
    }
    case "shred": {
      const t = args[0], reason = flag("--reason");
      if (!t || !reason) throw new Error('usage: keys shred <tenant> --reason "why"');
      if (flag("--confirm") !== t) throw new Error(`irreversible. Repeat the tenant to confirm: keys shred ${t} --reason "${reason}" --confirm ${t}`);
      // Ledger first: if the shred is interrupted, reapply-shreds finishes it.
      appendFileSync(ledger, JSON.stringify({ tenant: t, by: operator, reason, at: new Date().toISOString() }) + "\n", { mode: 0o600 });
      console.log(`shredded ${t}`, await admin.shred(t, operator, reason));
      console.log(`recorded in ${ledger}. Run "keys purge-shredded" again in 2 minutes (key caches), then "keys verify".`);
      break;
    }
    case "purge-shredded": console.log(await admin.purgeShredded()); break;
    case "reapply-shreds": {
      const file = args[0] ?? ledger;
      if (!existsSync(file)) { console.log(`no shred ledger at ${file}; nothing to re-apply`); break; }
      const entries = readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as { tenant: string; by: string; reason: string });
      console.log(await admin.reapplyShreds(entries));
      break;
    }
    case "record-check": {
      const [check, outcome, ...detail] = args;
      if (!check || !(MONITORED_CHECKS as readonly string[]).includes(check) || (outcome !== "ok" && outcome !== "failed"))
        throw new Error(`usage: keys record-check <${MONITORED_CHECKS.join("|")}> ok|failed [detail]`);
      await recordCheck(sql, check as CheckName, outcome === "ok", detail.join(" "));
      console.log(`recorded ${check} ${outcome}`);
      break;
    }
    case "prune-outbox": console.log(`pruned ${await admin.pruneOutbox()} published outbox row(s)`); break;
    case "purge-bus": {
      console.log("purged", await purgeKuberStreams(need("NATS_URL"), process.env.NATS_TLS_CA, process.env.NATS_TOKEN));
      await admin.recordBusPurge(operator);
      break;
    }
    case "anchor-status": case "anchor-run": case "anchor-verify": case "anchor-certificate": {
      const cfg = await anchorFromEnv(process.env.CELL_ID ?? "local");
      if (!cfg) throw new Error("ledger anchoring is off (KUBER_ANCHOR is unset); run scripts/ledger-setup.sh first");
      const anchorer = new Anchorer({ sql, provider: cfg.provider, namespace: cfg.namespace });
      try {
        if (cmd === "anchor-status") {
          const s = await anchorer.status();
          console.log(`ledger ${cfg.provider.name}, namespace ${cfg.namespace}: ${s.anchoredBatches} batch(es) anchored, ${s.pendingBatches} waiting` +
            (s.pendingBatches ? ` (oldest ${Math.round(s.oldestPendingSeconds)}s, ${s.maxAttempts} failed attempt(s))` : ""));
        } else if (cmd === "anchor-run") {
          const r = await anchorer.runOnce(flag("--tenant"));
          console.log(`${r.tenants} tenant(s): ${r.created} batch(es) created, ${r.anchored} anchored, ${r.pending} still waiting${r.restored ? `, ${r.restored} re-recorded after the ledger lost them` : ""}`);
          if (r.errors.length) { console.log(`ERRORS:\n  ${r.errors.join("\n  ")}`); process.exitCode = 1; }
        } else if (cmd === "anchor-verify") {
          const v = await anchorer.verify(flag("--tenant"));
          console.log(`${v.tenants} tenant(s), ${v.batches} batch(es) (${v.anchoredBatches} on the ledger, ${v.pendingBatches} waiting), ${v.leaves} anchored head(s); ${v.unanchoredStreams} stream(s) have events after their last anchor`);
          if (v.reanchoredBatches) console.log(`${v.reanchoredBatches} batch(es) were recorded on the ledger again after it lost them (first_tx_id and reanchored_at in es.anchor_batches)`);
          console.log(v.problems.length ? `PROBLEMS:\n  ${v.problems.join("\n  ")}` : "every anchored head matches the event store and the ledger");
          console.log('Run "keys verify" too: it checks each stream\'s link chain, which ties every earlier event to its anchored head.');
          process.exitCode = v.problems.length ? 1 : 0;
        } else {
          const [tenant, eventId] = args;
          if (!tenant || !eventId) throw new Error("usage: keys anchor-certificate <tenant> <eventId> [--verify]");
          const cert = await auditCertificate(store, cfg.namespace, tenant, eventId);
          if (!cert) throw new Error(`no event ${eventId} in tenant ${tenant}`);
          console.log(JSON.stringify(cert, null, 2));
          if (args.includes("--verify")) {
            const problems = await verifyCertificate(cert, cfg.provider);
            console.error(problems.length ? `CERTIFICATE PROBLEMS:\n  ${problems.join("\n  ")}` : "certificate verified against the ledger");
            process.exitCode = problems.length ? 1 : 0;
          }
        }
      } finally {
        await cfg.provider.close();
      }
      break;
    }
    case "gasti-status": case "gasti-verify": case "gasti-history": {
      const cfg = await anchorFromEnv(process.env.CELL_ID ?? "local");
      if (!cfg) throw new Error("the ledger is off (KUBER_ANCHOR is unset); run scripts/ledger-setup.sh first");
      const ledger = cfg.provider as unknown as TrustLedger;
      const gasti = gastiRecorder(store, sql, ledger, (l) => console.error(JSON.stringify(l)));
      try {
        if (cmd === "gasti-status") {
          const s = await gasti.status();
          console.log(`ledger ${s.ledger}: ${s.receipts} receipt(s), ${s.anchored} on the ledger, ${s.pending} waiting` +
            `${s.oldest ? ` (oldest since ${s.oldest.toISOString()})` : ""}; recorder at event ${s.position ?? 0} of ${s.events ?? 0}`);
        } else if (cmd === "gasti-verify") {
          const v = await gasti.verify({ tenant: flag("--tenant"), full: args.includes("--full"), sample: 1000, verifySignature: verifyReceiptCredential });
          console.log(`${v.events} event(s), ${v.receipts} receipt(s) (${v.anchored} on the ledger, ${v.pending} waiting, ${v.missing} missing); ` +
            `${v.checked} checked against the ledger, ${v.signaturesChecked} signature(s) verified against their DIDs`);
          console.log(v.problems.length ? `PROBLEMS:\n  ${v.problems.join("\n  ")}` : "every checked receipt matches the event store, the ledger and its signer's DID");
          process.exitCode = v.problems.length ? 1 : 0;
        } else {
          const [tenant, taskId] = args;
          if (!tenant || !taskId) throw new Error("usage: keys gasti-history <tenant> <taskId>  (taskId as recorded, e.g. <tenant>/plan/<planId>)");
          const id = taskId.startsWith(`${tenant}/`) ? taskId : `${tenant}/${taskId}`;
          console.log(JSON.stringify(await ledger.taskHistory(id), null, 2));
        }
      } finally {
        await cfg.provider.close();
      }
      break;
    }
    default:
      console.error("commands: init, status, verify, encrypt-legacy, rotate-master, retire-master, rotate-tenant, drop-retired, shred, purge-shredded, reapply-shreds, prune-outbox, purge-bus, anchor-status, anchor-run, anchor-verify, anchor-certificate, gasti-status, gasti-verify, gasti-history, ops <command>");
      process.exitCode = 2;
  }
} finally {
  await memory.close();
  await sql.end();
}
