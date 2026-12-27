import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
export interface ImportedSkill { id: string; name: string; description: string; digest: string; bytes: number; sources: string[]; path: string | null; status: string; execution: string; supportFiles: string }
const catalogue = JSON.parse(readFileSync(new URL("../../../../agent/skills/catalogue.json", import.meta.url), "utf8")) as {
  definitionCount: number; uniqueCount: number; duplicateCopies: number; sourceCommit: string; skills: ImportedSkill[];
};
// First-party adaptations ship with core independently of the external catalogue import.
const billSkillPath = "kuber-handwritten-bills/SKILL.md";
const billSkill: ImportedSkill = {
  name: "kuber-handwritten-bills", id: "kuber-handwritten-bills-7ef634720045",
  description: "Read handwritten bills and scanned invoices into Q-Kuber staging for reviewed posting.",
  digest: "7ef634720045992a5d51b5ae547a691439bea11a0bbbf79d9c0fee58a39e0b7a", bytes: 3816, sources: ["agent/skills/" + billSkillPath],
  path: billSkillPath, status: "imported", execution: "instructions_only", supportFiles: "self_contained",
};
export const skills = [...catalogue.skills, billSkill];
export const skillImport = { definitionCount: catalogue.definitionCount, uniqueCount: catalogue.uniqueCount, duplicateCopies: catalogue.duplicateCopies, sourceCommit: catalogue.sourceCommit };
export const skillById = new Map(skills.map(s => [s.id, s]));
function available(skill: ImportedSkill): boolean {
  return skill.status === "imported" && (skill.path === billSkillPath || /^definitions\/[a-f0-9]{64}\.md$/.test(skill.path ?? ""));
}
export function skillInstructions(skill: ImportedSkill): string {
  if (!available(skill)) throw Error("Skill is unavailable");
  const text = readFileSync(new URL(`../../../../agent/skills/${skill.path}`, import.meta.url), "utf8");
  if (createHash("sha256").update(text).digest("hex") !== skill.digest) throw Error("Skill content changed; reimport and review it");
  return text;
}
/** The pinned body for display only (no digest check, never served as instructions); null when it is not distributed. */
export function skillBody(skill: ImportedSkill): string | null {
  if (!available(skill)) return null;
  try { return readFileSync(new URL(`../../../../agent/skills/${skill.path}`, import.meta.url), "utf8"); } catch { return null; }
}
