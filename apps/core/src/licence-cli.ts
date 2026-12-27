/**
 * The Q-Kuber provider's licence tool (ORG-03). Runs where the signing key is kept, never on a
 * customer's deployment; needs no database.
 *
 *   keygen <dir>                       write licence-signing.key (Ed25519, PKCS#8 PEM, mode 600) and print the
 *                                      public key to put in each deployment's KUBER_LICENCE_PUBLIC_KEYS
 *   issue --key <file> --tenant <id> --seats <n|none> --plan <name> [--until YYYY-MM-DD] [--grace <days>] [--issuer <name>] [--features valuation]
 *                                      print a signed licence key for that workspace; its admin applies it in
 *                                      Organisation settings, or it is pasted into POST …/licence/key
 *   inspect <licence-key>              print what a key says, and whether KUBER_LICENCE_PUBLIC_KEYS verifies it
 */
import { PremiumFeatures } from "@kuber/contracts";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { decodeLicenceKey, generateLicenceKeyPair, issueLicenceKey, licencePublicKeysFromEnv, verifyLicenceKey } from "@kuber/identity";

const [cmd, ...rest] = process.argv.slice(2);
const flag = (k: string) => { const i = rest.indexOf(`--${k}`); return i >= 0 ? rest[i + 1] : undefined; };
const usage = "usage: licence-cli keygen <dir> | issue --key <file> --tenant <id> --seats <n|none> --plan <name> [--until YYYY-MM-DD] [--grace <days>] [--issuer <name>] [--features valuation] | inspect <licence-key>";

try {
  if (cmd === "keygen" && rest[0]) {
    const file = join(rest[0], "licence-signing.key");
    if (existsSync(file)) throw new Error(`${file} exists: keep it, or move it aside first (licences signed with it stop verifying once its public key is removed)`);
    const k = generateLicenceKeyPair();
    writeFileSync(file, k.privateKeyPem, { mode: 0o600 });
    chmodSync(file, 0o600);
    console.log(`private key: ${file} (keep it with the provider; never on a customer deployment)\nkey id:      ${k.kid}\npublic key:  ${k.publicKey}\n\nOn each deployment: KUBER_LICENCE_PUBLIC_KEYS=${k.publicKey}`);
  } else if (cmd === "issue") {
    const keyFile = flag("key"), tenant = flag("tenant"), seats = flag("seats"), plan = flag("plan");
    if (!keyFile || !tenant || !seats || !plan) throw new Error(usage);
    const key = issueLicenceKey(readFileSync(keyFile, "utf8"), {
      tenant, seats: seats === "none" ? null : Number(seats), plan, validUntil: flag("until") ?? null,
      ...(flag("features") === undefined ? {} : { features: PremiumFeatures.parse(flag("features")!.split(",").filter(Boolean)) }),
      graceDays: Number(flag("grace") ?? 14), issuer: flag("issuer") ?? "Q-Kuber",
    });
    console.log(key);
  } else if (cmd === "inspect" && rest[0]) {
    console.log(JSON.stringify(decodeLicenceKey(rest[0]), null, 2));
    try { verifyLicenceKey(rest[0], licencePublicKeysFromEnv()); console.log("signature: verified by KUBER_LICENCE_PUBLIC_KEYS"); }
    catch (e) { console.log(`signature: NOT verified (${e instanceof Error ? e.message : e})`); process.exitCode = 1; }
  } else throw new Error(usage);
} catch (e) { console.error(e instanceof Error ? e.message : e); process.exitCode = 1; }
