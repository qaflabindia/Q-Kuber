/**
 * Where the connector's private key lives. It is generated here and never leaves the PC. On Windows it is protected with DPAPI for this
 * machine (so a copy of the file is useless elsewhere; the installer restricts the file to SYSTEM and Administrators, and the service may run as an
 * account other than the one that paired it); the plain 0600 file is for foreground support runs and tests.
 * [Verify on Windows: the DPAPI store has not been run here; S7 and S14 do.]
 */
import { execFile } from "node:child_process";
import { chmod, readFile, writeFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

export interface KeyStore { get(): Promise<Buffer | null>; set(pkcs8: Buffer): Promise<void> }
const run = promisify(execFile);

export class FileKeyStore implements KeyStore {
  constructor(private path: string) {}
  async get() { try { return await readFile(this.path); } catch { return null; } }
  async set(k: Buffer) { await mkdir(dirname(this.path), { recursive: true }); await writeFile(this.path, k, { mode: 0o600 }); await chmod(this.path, 0o600); }
}

export class DpapiKeyStore implements KeyStore {
  constructor(private path: string) {}
  private ps(script: string, input: string) {
    return new Promise<string>((resolve, reject) => {
      const p = execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], (e, out) => e ? reject(e) : resolve(out.trim()));
      p.stdin?.end(input);
    });
  }
  async get() {
    let enc: Buffer;
    try { enc = await readFile(this.path); } catch { return null; }
    const out = await this.ps("Add-Type -AssemblyName System.Security; $i=[Console]::In.ReadToEnd().Trim(); [Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Unprotect([Convert]::FromBase64String($i),$null,'LocalMachine'))", enc.toString("utf8"));
    return Buffer.from(out, "base64");
  }
  async set(k: Buffer) {
    const out = await this.ps("Add-Type -AssemblyName System.Security; $i=[Console]::In.ReadToEnd().Trim(); [Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Protect([Convert]::FromBase64String($i),$null,'LocalMachine'))", k.toString("base64"));
    await mkdir(dirname(this.path), { recursive: true });
    await writeFile(this.path, out, { mode: 0o600 });
  }
}

export const defaultKeyStore = (dir: string): KeyStore => process.platform === "win32" ? new DpapiKeyStore(join(dir, "connector.key.dpapi")) : new FileKeyStore(join(dir, "connector.key"));
void run;
