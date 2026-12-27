/**
 * One fingerprint of this instance's source. Core puts its own into each review job and the runner compares it with
 * the source it holds, so a runner left on an older build says so instead of refusing every change as "does not apply"
 * (mic button runs, 12 Dec 2026: the server had been rebuilt, the runner had not).
 */
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const SOURCE = /\.(ts|svelte|mjs|js|json|py)$/;
const SKIP = new Set(['node_modules', '.git', '.svelte-kit', 'build', 'coverage', '__pycache__', '.pytest_cache', '.venv']);

/** The source folders: each app's, module's and package's src, and the services. */
function roots(root) {
  const out = ['services'];
  for (const group of ['apps', 'modules', 'packages']) {
    const dir = join(root, group);
    if (existsSync(dir)) for (const name of readdirSync(dir)) out.push(`${group}/${name}/src`);
  }
  return out;
}

export function sourceFingerprint(root) {
  const files = [];
  const walk = (rel) => {
    const abs = join(root, rel);
    if (!existsSync(abs)) return;
    const st = lstatSync(abs);
    if (st.isDirectory()) { for (const name of readdirSync(abs)) if (!SKIP.has(name)) walk(`${rel}/${name}`); }
    else if (st.isFile() && SOURCE.test(rel)) files.push(rel);
  };
  for (const r of roots(root)) walk(r);
  const hash = createHash('sha256');
  for (const f of files.sort()) hash.update(f).update('\0').update(createHash('sha256').update(readFileSync(join(root, f))).digest()).update('\0');
  return hash.digest('hex');
}
