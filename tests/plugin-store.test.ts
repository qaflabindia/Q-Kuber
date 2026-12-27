/**
 * Plugin store (services/coding/plugins.mjs): sidecars Q-Kuber develops for a tenant are kept on the host in the
 * project's plugins/ folder, one immutable, hashed version per save, separate per tenant.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, symlinkSync, rmSync, statSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
// @ts-expect-error plain ESM module of the coding service
import { savePlugin, listPlugins, loadPlugin, pluginAction } from "../services/coding/plugins.mjs";

let root: string, store: string, ws: string;
const uid = process.getuid?.() ?? 0, gid = process.getgid?.() ?? 0;
const T = "demo-aster-airways-7798f0dc744e";
const manifest = { description: "Validates GSTINs", runtime: "python", command: "python3 app.py", port: 8081, health: "/healthz", createdBy: "superuser:laksh", book: "main", sourceProject: "gst" };
const write = (dir: string, files: Record<string, string>) => { for (const [p, c] of Object.entries(files)) { mkdirSync(join(dir, p, ".."), { recursive: true }); writeFileSync(join(dir, p), c); } };

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "kuber-plugins-"));
  store = join(root, "plugins"); ws = join(root, "ws");
  mkdirSync(store); mkdirSync(ws);
  write(ws, { "app.py": "print('ok')\n", "lib/gstin.py": "def valid(x):\n    return len(x) == 15\n", "node_modules/x/index.js": "skip", ".git/HEAD": "skip" });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("plugin store", () => {
  it("saves a project as an immutable version with a manifest and file hashes, skipping caches and git", () => {
    const r = savePlugin(store, ws, { tenant: T, name: "gst-sidecar", version: "1.0.0", manifest });
    expect(r).toMatchObject({ saved: true, path: `plugins/${T}/gst-sidecar/1.0.0`, files: 2 });
    const dir = join(store, T, "gst-sidecar", "1.0.0");
    const m = JSON.parse(readFileSync(join(dir, "plugin.json"), "utf8"));
    expect(m).toMatchObject({ schema: "kuber.plugin/1", kind: "sidecar", tenant: T, name: "gst-sidecar", version: "1.0.0", runtime: "python", port: 8081, digest: r.digest });
    expect(m.files.map((f: { path: string }) => f.path)).toEqual(["app.py", "lib/gstin.py"]);
    expect(readFileSync(join(dir, "src", "lib/gstin.py"), "utf8")).toContain("def valid");
    expect(existsSync(join(dir, "src", "node_modules"))).toBe(false);
    expect(statSync(dir).mode & 0o777).toBe(0o750);
    expect(statSync(join(dir, "plugin.json")).mode & 0o777).toBe(0o640);
    expect(readdirSync(join(store, T, "gst-sidecar")).filter((x) => x.startsWith(".tmp"))).toEqual([]);
    expect(() => savePlugin(store, ws, { tenant: T, name: "gst-sidecar", version: "1.0.0", manifest })).toThrow(/version_exists/);
    expect(savePlugin(store, ws, { tenant: T, name: "gst-sidecar", version: "1.1.0", manifest }).saved).toBe(true);
  });

  it("refuses credentials, symlinks, unsafe paths and names, and a missing store", () => {
    write(ws, { "config.py": "API_KEY = 'abcd1234efgh5678'\n" });
    expect(() => savePlugin(store, ws, { tenant: T, name: "leaky", version: "1.0.0", manifest })).toThrow(/credential_like_content: config.py/);
    rmSync(join(ws, "config.py"));
    symlinkSync("/etc/passwd", join(ws, "passwd"));
    expect(() => savePlugin(store, ws, { tenant: T, name: "linky", version: "1.0.0", manifest })).toThrow(/symlink_not_allowed/);
    rmSync(join(ws, "passwd"));
    expect(() => savePlugin(store, ws, { tenant: T, name: "ok", version: "1.0.0", paths: ["../ws"], manifest })).toThrow(/invalid_path/);
    expect(() => savePlugin(store, ws, { tenant: "../x", name: "ok", version: "1.0.0", manifest })).toThrow(/invalid_tenant/);
    expect(() => savePlugin(store, ws, { tenant: T, name: "Bad Name", version: "1.0.0", manifest })).toThrow(/invalid_plugin_name/);
    expect(() => savePlugin(store, ws, { tenant: T, name: "ok", version: "v1", manifest })).toThrow(/invalid_plugin_version/);
    expect(() => savePlugin(join(root, "absent"), ws, { tenant: T, name: "ok", version: "1.0.0", manifest })).toThrow(/plugin_store_unavailable/);
  });

  it("saves only the named paths when given", () => {
    const r = savePlugin(store, ws, { tenant: T, name: "lib-only", version: "0.1.0", paths: ["lib"], manifest });
    expect(r.files).toBe(1);
  });

  it("lists a tenant's plugins newest first, separately per tenant, and flags tampered files", () => {
    savePlugin(store, ws, { tenant: T, name: "gst-sidecar", version: "1.0.0", manifest });
    savePlugin(store, ws, { tenant: T, name: "gst-sidecar", version: "1.10.0", manifest });
    savePlugin(store, ws, { tenant: T, name: "gst-sidecar", version: "1.2.0", manifest });
    savePlugin(store, ws, { tenant: "other-tenant", name: "theirs", version: "1.0.0", manifest });
    const l = listPlugins(store, T);
    expect(l.plugins.map((p: { name: string }) => p.name)).toEqual(["gst-sidecar"]);
    expect(l.plugins[0].versions.map((v: { version: string }) => v.version)).toEqual(["1.10.0", "1.2.0", "1.0.0"]);
    expect(l.plugins[0].versions.every((v: { intact: boolean }) => v.intact)).toBe(true);
    writeFileSync(join(store, T, "gst-sidecar", "1.2.0", "src", "app.py"), "print('changed')\n");
    expect(listPlugins(store, T).plugins[0].versions.find((v: { version: string }) => v.version === "1.2.0").intact).toBe(false);
    expect(listPlugins(store, "nobody").plugins).toEqual([]);
  });

  it("loads the latest intact version into a project without overwriting, and refuses a tampered one", () => {
    savePlugin(store, ws, { tenant: T, name: "gst-sidecar", version: "1.0.0", manifest });
    const fresh = join(root, "fresh"); mkdirSync(fresh);
    expect(loadPlugin(store, fresh, { tenant: T, name: "gst-sidecar" }, uid, gid)).toMatchObject({ loaded: true, version: "1.0.0", files: 2 });
    expect(readFileSync(join(fresh, "lib/gstin.py"), "utf8")).toContain("def valid");
    expect(() => loadPlugin(store, fresh, { tenant: T, name: "gst-sidecar" }, uid, gid)).toThrow(/would_overwrite/);
    expect(loadPlugin(store, fresh, { tenant: T, name: "gst-sidecar", path: "copy" }, uid, gid).into).toBe("copy");
    writeFileSync(join(store, T, "gst-sidecar", "1.0.0", "src", "app.py"), "tampered\n");
    expect(() => loadPlugin(store, join(root, "other"), { tenant: T, name: "gst-sidecar" }, uid, gid)).toThrow(/plugin_tampered/);
    expect(() => loadPlugin(store, fresh, { tenant: "other-tenant", name: "gst-sidecar" }, uid, gid)).toThrow(/plugin_not_found/);
  });

  it("dispatches the worker's plugin actions", () => {
    expect(pluginAction(store, ws, uid, { action: "plugin-save", plugin: { tenant: T, name: "p1", version: "1.0.0", manifest } }).saved).toBe(true);
    expect(pluginAction(store, ws, uid, { action: "plugin-list", plugin: { tenant: T } }).plugins).toHaveLength(1);
    expect(() => pluginAction(store, ws, uid, { action: "plugin-run", plugin: { tenant: T } })).toThrow(/unknown_plugin_action/);
  });
});
