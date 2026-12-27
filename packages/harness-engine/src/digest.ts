import { createHash } from "node:crypto";
import { EngineError } from "./contracts.ts";
import type { Files } from "./ports.ts";
export const digest = (value: string) => createHash("sha256").update(value).digest("hex");
export function treeHash(files: Files): string {
  if (!files || Array.isArray(files) || typeof files !== "object") throw new EngineError("INVALID_CANDIDATE");
  const keys = Object.keys(files).sort();
  if (!keys.length || keys.length > 100) throw new EngineError("INVALID_CANDIDATE");
  let size = 0;
  for (const key of keys) {
    if (!/^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/.test(key) || key.split("/").some((p) => p === "." || p === "..") || typeof files[key] !== "string") throw new EngineError("INVALID_CANDIDATE", `invalid file ${key}`);
    size += Buffer.byteLength(files[key]!);
  }
  if (size > 1_000_000) throw new EngineError("INVALID_CANDIDATE", "candidate exceeds 1 MB prototype limit");
  return digest(JSON.stringify(keys.map((k) => [k, files[k]])));
}
