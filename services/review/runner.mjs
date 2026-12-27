/**
 * Review runner (AGT-22, 10 Dec 2026): runs the test command of a proposed change against this
 * instance's own source with the change applied, with the installed packages and a throwaway database.
 *
 * Core writes a job to <queue>/jobs/<id>.json: { id, diff, diffSha, command, timeoutMs, source }. The runner
 * refuses a job whose source fingerprint is not its own (it was built from other code than core); otherwise it
 * copies the source (packages are linked, not copied), applies the sealed diff strictly, and runs the
 * command as an unprivileged user that cannot read the queue. It writes <queue>/results/<id>.json:
 * { id, diffSha, exitCode, output }. The container has no secrets and reaches only its test database.
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, chownSync, existsSync, lchownSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync, copyFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { applyPatch } from './patch.mjs';
import { sourceFingerprint } from './source.mjs';

const OUTPUT_LIMIT = 20000;
const SKIP = new Set(['.git', '.svelte-kit', 'coverage', 'build']);

/** Copy the source tree; node_modules folders become folders of links to the installed packages, keeping relative workspace links inside the copy. */
export function copySource(from, to) {
  mkdirSync(to, { recursive: true });
  for (const name of readdirSync(from)) {
    if (SKIP.has(name)) continue;
    const src = join(from, name), dst = join(to, name), st = lstatSync(src);
    if (st.isSymbolicLink()) symlinkSync(readlinkSync(src), dst);
    else if (st.isDirectory()) name === 'node_modules' ? linkPackages(src, dst) : copySource(src, dst);
    else if (st.isFile()) copyFileSync(src, dst);
  }
}
function linkPackages(from, to) {
  mkdirSync(to, { recursive: true });
  for (const name of readdirSync(from)) {
    const src = join(from, name), dst = join(to, name), st = lstatSync(src);
    if (st.isSymbolicLink()) symlinkSync(readlinkSync(src), dst);          // pnpm links are relative: workspace packages resolve in the copy
    else if (st.isDirectory() && (name.startsWith('@') || name === '.bin')) linkPackages(src, dst);
    else symlinkSync(src, dst);                                            // .pnpm, real packages and files: the installed copy
  }
}

function chownTree(path, uid) {
  lchownSync(path, uid, uid);
  const st = lstatSync(path);
  if (st.isDirectory() && !st.isSymbolicLink()) for (const n of readdirSync(path)) chownTree(join(path, n), uid);
}

const tail = (s) => s.length > OUTPUT_LIMIT ? '…' + s.slice(-OUTPUT_LIMIT) : s;

export const STALE_RUNNER = 'The review runner holds a different build of Q-Kuber than the running server, so no change can be tested. '
  + 'This is a deployment fault, not a fault in the change: the operator must rebuild and restart the review runner, then run the test again. '
  + 'Do not seed, edit or propose again for this; report it and stop.';

/** Run one job. `uid` (when set) is the unprivileged user the test runs as. */
export async function runJob(job, { source, work, uid, env = {} }) {
  const result = (exitCode, output) => ({ id: job.id, diffSha: job.diffSha, exitCode, output: tail(output) });
  if (createHash('sha256').update(job.diff).digest('hex') !== job.diffSha) return result(98, 'The diff does not match its digest; the review runner refused it.');
  if (job.source && job.source !== sourceFingerprint(source)) return result(95, STALE_RUNNER);
  const dir = mkdtempSync(join(work, 'review-'));
  try {
    const tree = join(dir, 'src'), home = join(dir, 'home');
    copySource(source, tree);
    mkdirSync(home);
    try { applyPatch(tree, job.diff); }
    catch (e) { return result(96, `The change does not apply to this instance's source: ${e.message}\nAsk the agent to seed the source again and redo the change.`); }
    if (uid !== undefined) { chownTree(dir, uid); chmodSync(dir, 0o700); }
    return await new Promise((resolve) => {
      let out = '';
      const child = spawn('sh', ['-c', job.command], { cwd: tree, detached: true, ...(uid !== undefined ? { uid, gid: uid } : {}),
        env: { PATH: process.env.PATH, HOME: home, CI: '1', NODE_ENV: 'test', ...env } });
      const add = (b) => { out = tail(out + b.toString()); };
      child.stdout.on('data', add); child.stderr.on('data', add);
      const timer = setTimeout(() => { add(`\nStopped after ${Math.round(job.timeoutMs / 1000)} s.\n`); try { process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ } }, job.timeoutMs ?? 600000);
      child.on('close', (code, signal) => { clearTimeout(timer); try { process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ } resolve(result(code ?? (signal ? 137 : 1), out)); });
      child.on('error', (e) => { clearTimeout(timer); resolve(result(1, `${out}\n${e.message}`)); });
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

const atomic = (path, value) => { writeFileSync(path + '.tmp', JSON.stringify(value)); renameSync(path + '.tmp', path); };

/** One pass over the queue: run the oldest waiting job, if any. Returns whether one ran. */
export async function drain(queue, opts) {
  const jobs = join(queue, 'jobs'), results = join(queue, 'results'), running = join(queue, 'running');
  for (const d of [jobs, results, running]) mkdirSync(d, { recursive: true });
  const waiting = readdirSync(jobs).filter((n) => /^[0-9a-f-]{36}\.json$/.test(n))
    .map((n) => ({ n, t: lstatSync(join(jobs, n)).mtimeMs })).sort((a, b) => a.t - b.t);
  for (const { n } of waiting) {
    const id = n.slice(0, -5);
    if (existsSync(join(results, n))) { rmSync(join(jobs, n), { force: true }); continue; }
    let job;
    try { job = JSON.parse(readFileSync(join(jobs, n), 'utf8')); } catch { continue; }   // still being written
    if (job.id !== id || typeof job.diff !== 'string' || typeof job.command !== 'string') { atomic(join(results, n), { id, diffSha: job?.diffSha ?? null, exitCode: 99, output: 'Malformed review job.' }); rmSync(join(jobs, n), { force: true }); continue; }
    writeFileSync(join(running, id), String(Date.now()));
    const r = await runJob(job, opts);
    atomic(join(results, n), r);
    rmSync(join(jobs, n), { force: true }); rmSync(join(running, id), { force: true });
    return true;
  }
  return false;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const queue = process.env.REVIEW_QUEUE ?? '/queue', source = process.env.REVIEW_SOURCE ?? '/app', work = process.env.REVIEW_WORK ?? '/tmp';
  const uid = process.env.REVIEW_JOB_UID ? Number(process.env.REVIEW_JOB_UID) : undefined;
  // Core (node, uid 1000) writes jobs; the job user cannot enter the queue.
  if (process.getuid?.() === 0) {
    chownSync(queue, 1000, 1000); chmodSync(queue, 0o770);
    mkdirSync(join(queue, 'jobs'), { recursive: true }); chownSync(join(queue, 'jobs'), 1000, 1000); chmodSync(join(queue, 'jobs'), 0o770);
  }
  const env = Object.fromEntries(['TEST_DATABASE_ADMIN_URL', 'KUBER_REPORT_PYTHON'].filter((k) => process.env[k]).map((k) => [k, process.env[k]]));
  console.log(`review runner: queue ${queue}, source ${source}, job uid ${uid ?? 'self'}`);
  for (;;) {
    let ran = false;
    try { ran = await drain(queue, { source, work, uid, env }); } catch (e) { console.error('review runner:', e); }
    if (!ran) await new Promise((r) => setTimeout(r, 2000));
  }
}
