export class PatchError extends Error {}
export function parsePatch(diff: string): { oldPath: string | null; newPath: string | null; hunks: unknown[] }[];
export function applyPatch(root: string, diff: string): string[];
