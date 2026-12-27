/**
 * Vitest global setup. apps/web/tsconfig.json extends ./.svelte-kit/tsconfig.json, which `svelte-kit sync`
 * generates and git ignores; without it, test files importing apps/web/src fail to load in a fresh clone.
 */
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export default function setup() {
  const web = join(dirname(fileURLToPath(import.meta.url)), "../apps/web");
  if (!existsSync(join(web, ".svelte-kit/tsconfig.json"))) execFileSync("npx", ["svelte-kit", "sync"], { cwd: web, stdio: "inherit" });
}
