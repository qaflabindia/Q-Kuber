/**
 * Builds and signs a Tally connector release (S14).
 *
 *   tsx scripts/build-connector-release.ts keygen <dir>                       a new release key pair: release-private.pem (0600) and release-public.txt
 *   tsx scripts/build-connector-release.ts build --version 0.2.0 --out <dir> --key <release-private.pem> [--notes "…"]
 *
 * build copies the connector's files, writes manifest.json (name, size and SHA-256 of every file) and manifest.sig (Ed25519 over
 * "KCR1\n" + SHA-256 of the manifest's exact bytes), and lays them out as the feed serves them: <out>/manifest.json, <out>/manifest.sig,
 * <out>/<version>/<file>. Point KUBER_RELEASE_DIR at <out>. The private key is read from the path given and never written anywhere else;
 * the public half goes into apps/tally-connector/src/release-key.ts before a release is built for customers.
 */
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import { chmodSync, copyFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { PRODUCT, signingInput } from "../apps/tally-connector/src/update.ts";

const ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..");
const SRC = join(ROOT, "apps", "tally-connector", "src");

export function keygen(dir: string) {
  mkdirSync(dir, { recursive: true });
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const priv = join(dir, "release-private.pem");
  writeFileSync(priv, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
  chmodSync(priv, 0o600);
  const raw = (publicKey.export({ type: "spki", format: "der" }) as Buffer).subarray(-32).toString("base64");
  writeFileSync(join(dir, "release-public.txt"), raw + "\n");
  return { privatePath: priv, publicKey: raw };
}

export function build(o: { version: string; out: string; keyPath: string; notes?: string; publishedAt?: string }) {
  if (!/^\d{1,4}\.\d{1,4}\.\d{1,4}$/.test(o.version)) throw new Error("the version is MAJOR.MINOR.PATCH");
  const key = createPrivateKey(readFileSync(o.keyPath));
  const dest = join(o.out, o.version);
  mkdirSync(dest, { recursive: true });
  const names = readdirSync(SRC).filter((f) => f.endsWith(".ts")).sort();
  const files = names.map((name) => {
    copyFileSync(join(SRC, name), join(dest, name));
    const b = readFileSync(join(SRC, name));
    return { name, sha256: createHash("sha256").update(b).digest("hex"), bytes: b.length };
  });
  const pkg = readFileSync(join(ROOT, "apps", "tally-connector", "package.json"));
  writeFileSync(join(dest, "package.json"), pkg);
  files.push({ name: "package.json", sha256: createHash("sha256").update(pkg).digest("hex"), bytes: pkg.length });
  const manifest = Buffer.from(JSON.stringify({ product: PRODUCT, version: o.version, publishedAt: o.publishedAt ?? new Date().toISOString(), files, ...(o.notes ? { notes: o.notes } : {}) }, null, 2) + "\n");
  writeFileSync(join(o.out, "manifest.json"), manifest);
  writeFileSync(join(o.out, "manifest.sig"), sign(null, signingInput(manifest), key).toString("base64") + "\n");
  return { files: files.length, publicKey: (createPublicKey(key).export({ type: "spki", format: "der" }) as Buffer).subarray(-32).toString("base64") };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [cmd, ...rest] = process.argv.slice(2);
  const arg = (n: string) => { const i = rest.indexOf(`--${n}`); return i >= 0 ? rest[i + 1] : undefined; };
  if (cmd === "keygen" && rest[0]) { const k = keygen(rest[0]); console.log(`private key: ${k.privatePath} (keep it offline)\nputs in release-key.ts: ${k.publicKey}`); }
  else if (cmd === "build" && arg("version") && arg("out") && arg("key")) { const r = build({ version: arg("version")!, out: arg("out")!, keyPath: arg("key")!, notes: arg("notes") }); console.log(`built ${r.files} files; release key ${r.publicKey}`); }
  else { console.error("usage: keygen <dir> | build --version X.Y.Z --out <dir> --key <release-private.pem> [--notes …]"); process.exit(2); }
}
