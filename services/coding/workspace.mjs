import {mkdirSync,chmodSync} from 'node:fs';
import {join} from 'node:path';
import {atomic,json} from './common.mjs';

/** UID allocation survives worker restarts. Each workspace remains private to its own UID. */
export function workspaceDirectory(root, key) {
  if (!/^[a-f0-9]{64}$/.test(key)) throw Error('invalid_workspace');
  const metadata = join(root, 'workspace-meta');
  const workspaces = join(root, 'workspaces');
  mkdirSync(metadata, {recursive:true, mode:0o700});
  mkdirSync(workspaces, {recursive:true, mode:0o711});
  chmodSync(workspaces, 0o711);
  const record = join(metadata, key + '.json');
  let state = json(record);
  if (!state) {
    const counter = join(metadata, 'next-uid.json');
    const uid = json(counter, 100000);
    if (!Number.isSafeInteger(uid) || uid < 100000 || uid >= 2000000000) throw Error('uid_limit');
    atomic(counter, uid + 1);
    state = {uid};
    atomic(record, state);
  }
  return {directory:join(workspaces, key), uid:state.uid};
}

/** A command with an existing claim is uncertain after worker restart and must not replay. */
export function claimRequest(directory) {
  try { mkdirSync(join(directory,'claimed'),{mode:0o700}); return true; }
  catch(error) { if(error.code==='EEXIST')return false; throw error; }
}

/** A small file protocol executed as the workspace user, with the same isolation as Bash. */
export const fileCommand = String.raw`
import json, os, pathlib, sys
args = json.load(sys.stdin)
root = pathlib.Path.cwd().resolve()
path = (root / args.get('path', '.')).resolve()
if not path.is_relative_to(root):
    raise ValueError('path_outside_workspace')
action = args['action']
if action == 'read':
    start = args.get('fromLine', 1) - 1
    count = args.get('limit', 200)
    with path.open() as source:
        lines = []
        for index, line in enumerate(source):
            if index >= start + count: break
            if index >= start: lines.append(line[:4000].rstrip('\n'))
    print(json.dumps({'path':str(path.relative_to(root)), 'fromLine':start+1, 'lines':lines}))
elif action == 'write':
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(args['content'])
    print(json.dumps({'path':str(path.relative_to(root)), 'bytes':len(args['content'].encode())}))
elif action == 'edit':
    original = path.read_text()
    if original.count(args['oldText']) != 1:
        raise ValueError('edit_requires_one_exact_match')
    path.write_text(original.replace(args['oldText'], args['newText'], 1))
    print(json.dumps({'path':str(path.relative_to(root)), 'edited':True}))
elif action == 'seed':
    # A working copy of Kuber's source at repository paths, committed as the base a proposed change is diffed against.
    import subprocess
    def git(*a):
        return subprocess.run(['git', '-c', 'user.name=Kuber', '-c', 'user.email=kuber@localhost', '-c', 'core.quotepath=off', *a], capture_output=True, text=True)
    if (root / '.git').is_dir() and git('status', '--porcelain', '--', '.', ':(exclude).home').stdout.strip():
        print(json.dumps({'error':'workspace_has_uncommitted_changes'})); sys.exit(0)
    for f in args['seedFiles']:
        target = (root / f['path']).resolve()
        if not target.is_relative_to(root): raise ValueError('path_outside_workspace')
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(f['content'])
    ignore = root / '.gitignore'
    if not ignore.exists(): ignore.write_text('.home\nnode_modules\n')
    if not (root / '.git').is_dir(): git('init', '-q')
    git('add', '-A', '--', '.', ':(exclude).home')
    git('commit', '-q', '--allow-empty', '-m', args.get('message', 'Seed from Kuber source'))
    head = git('rev-parse', 'HEAD').stdout.strip()
    print(json.dumps({'seeded':len(args['seedFiles']), 'base':head}))
elif action == 'diff':
    import subprocess, tempfile
    def git(*a, env=None):
        return subprocess.run(['git', '-c', 'core.quotepath=off', *a], capture_output=True, text=True, env=env).stdout
    if not (root / '.git').is_dir():
        print(json.dumps({'error':'not_a_git_repository'})); sys.exit(0)
    base = git('rev-parse', '--verify', '-q', 'HEAD').strip()
    if not base:
        print(json.dumps({'error':'no_commits'})); sys.exit(0)
    # A temporary index: the agent's own index and working tree are left exactly as they were.
    index = tempfile.NamedTemporaryFile(dir=str(root / '.git'), prefix='kuber-review-', delete=False).name
    env = {**os.environ, 'GIT_INDEX_FILE': index}
    os.unlink(index)
    try:
        git('read-tree', 'HEAD', env=env)
        git('add', '-A', '--', '.', ':(exclude).home', env=env)
        tree = git('write-tree', env=env).strip()
        files = []
        for line in git('diff', '--cached', '--numstat', '--no-renames', 'HEAD', env=env).splitlines():
            added, deleted, name = line.split('\t', 2)
            files.append({'path':name, 'added':int(added) if added.isdigit() else 0, 'deleted':int(deleted) if deleted.isdigit() else 0})
        diff = git('diff', '--cached', '--no-color', '--no-ext-diff', '--no-renames', 'HEAD', env=env)
    finally:
        if os.path.exists(index): os.unlink(index)
    limit = 400000
    print(json.dumps({'base':base, 'tree':tree, 'files':files[:500], 'diff':diff[:limit], 'truncated':len(diff) >= limit}))
else:
    found = []
    needle = args.get('query', '')
    for directory, folders, files in os.walk(path, followlinks=False):
        folders[:] = sorted(name for name in folders if name not in ['.git', '.home', 'node_modules', 'target', '__pycache__'])
        for name in sorted(files):
            candidate = pathlib.Path(directory) / name
            if candidate.is_symlink() or not candidate.resolve().is_relative_to(root): continue
            if action == 'list': found.append({'path':str(candidate.relative_to(root))})
            elif candidate.stat().st_size <= 1000000:
                try:
                    for number, line in enumerate(candidate.read_text().splitlines(), 1):
                        if needle in line: found.append({'path':str(candidate.relative_to(root)), 'line':number, 'text':line[:2000]})
                        if len(found) >= 200: break
                except (UnicodeError, OSError): pass
            if len(found) >= 200: break
        if len(found) >= 200: break
    print(json.dumps({'items':found, 'truncated':len(found)>=200}))
`;
