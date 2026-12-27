/**
 * Strict application of a Git unified diff (the review runner has no Git). Every hunk must match the
 * file exactly at the line the diff names: no fuzz and no searching, so a patch made against another
 * version of the source fails instead of landing somewhere else. Supported: modified, new and deleted
 * text files, with or without a final newline. Binary patches, renames, copies, quoted paths and
 * paths outside the tree are refused.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, normalize, sep } from 'node:path';

export class PatchError extends Error {}

const safePath = (p) => {
  if (!p || isAbsolute(p) || p.startsWith('"')) throw new PatchError(`unsupported path in the diff: ${p}`);
  const n = normalize(p);
  if (n === '..' || n.startsWith('..' + sep) || n.split(sep).some((s) => s === '.git' || s === 'node_modules')) throw new PatchError(`path outside the reviewable tree: ${p}`);
  return n;
};

/** Split a diff into per-file patches. */
export function parsePatch(diff) {
  const lines = diff.split('\n');
  if (lines.at(-1) === '') lines.pop();
  const files = [];
  let f = null, h = null;
  for (const line of lines) {
    if (line.startsWith('diff --git ')) { f = { oldPath: null, newPath: null, hunks: [] }; files.push(f); h = null; continue; }
    if (!f) { if (line.trim()) throw new PatchError('the diff does not start with a "diff --git" header'); continue; }
    if (!h) {
      if (/^(Binary files |GIT binary patch|rename from |rename to |copy from |copy to )/.test(line)) throw new PatchError(`unsupported change in the diff: ${line.slice(0, 80)}`);
      if (line.startsWith('--- ')) { f.oldPath = line.slice(4) === '/dev/null' ? null : safePath(line.slice(4).replace(/^a\//, '')); f.sawOld = true; continue; }
      if (line.startsWith('+++ ')) { f.newPath = line.slice(4) === '/dev/null' ? null : safePath(line.slice(4).replace(/^b\//, '')); continue; }
    }
    const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (m) { h = { oldStart: +m[1], oldCount: m[2] === undefined ? 1 : +m[2], old: [], new: [], oldNoEol: false, newNoEol: false, last: null }; f.hunks.push(h); continue; }
    if (!h) continue;                                  // index, mode and similar header lines
    if (line.startsWith('\\')) {                         // "\ No newline at end of file" for the line before
      if (h.last === ' ' || h.last === '-') h.oldNoEol = true;
      if (h.last === ' ' || h.last === '+') h.newNoEol = true;
      continue;
    }
    const tag = line[0] ?? ' ', text = line.slice(1);
    if (tag === ' ') { h.old.push(text); h.new.push(text); }
    else if (tag === '-') h.old.push(text);
    else if (tag === '+') h.new.push(text);
    else throw new PatchError(`malformed hunk line: ${line.slice(0, 80)}`);
    h.last = tag;
  }
  for (const x of files) {
    if (!x.sawOld) throw new PatchError('a file in the diff has no ---/+++ header (mode-only or binary change)');
    for (const y of x.hunks) if (y.old.length !== y.oldCount) throw new PatchError(`a hunk of ${x.newPath ?? x.oldPath} is malformed`);
  }
  return files;
}

/** Apply the diff to the tree at `root`. Throws PatchError, leaving the tree partly patched, if any hunk does not match. */
export function applyPatch(root, diff) {
  const changed = [];
  for (const f of parsePatch(diff)) {
    const path = f.newPath ?? f.oldPath;
    if (f.oldPath && f.newPath && f.oldPath !== f.newPath) throw new PatchError(`renames are not supported: ${f.oldPath} -> ${f.newPath}`);
    const abs = join(root, path);
    let lines = [], eol = true;
    if (f.oldPath) {
      if (!existsSync(abs)) throw new PatchError(`${path} does not exist in this instance's source`);
      const text = readFileSync(abs, 'utf8');
      eol = text.endsWith('\n');
      lines = text === '' ? [] : (eol ? text.slice(0, -1) : text).split('\n');
    } else if (existsSync(abs)) throw new PatchError(`${path} already exists in this instance's source`);
    let offset = 0, newEol = eol;
    for (const [i, h] of f.hunks.entries()) {
      const at = (h.oldCount === 0 ? h.oldStart : h.oldStart - 1) + offset;
      const here = lines.slice(at, at + h.old.length);
      if (at < 0 || here.length !== h.old.length || here.some((l, k) => l !== h.old[k])) throw new PatchError(`hunk ${i + 1} of ${path} does not match this instance's source`);
      const reachesEnd = at + h.old.length === lines.length;
      if (h.oldNoEol && (eol || !reachesEnd)) throw new PatchError(`hunk ${i + 1} of ${path} does not match the end of the file`);
      lines.splice(at, h.old.length, ...h.new);
      offset += h.new.length - h.old.length;
      if (reachesEnd) newEol = !h.newNoEol;
    }
    if (!f.newPath) {
      if (lines.length) throw new PatchError(`${path} is deleted by the diff but has lines the diff does not remove`);
      rmSync(abs);
    } else {
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, lines.length ? lines.join('\n') + (newEol ? '\n' : '') : '');
    }
    changed.push(path);
  }
  return changed;
}
