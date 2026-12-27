#!/usr/bin/env python3
"""
Secret guard for git: blocks a commit or push that would add a real credential.

  pre-commit:  secret-guard.py --staged          checks what is staged
  pre-push:    secret-guard.py --push            reads git's pre-push stdin; checks every commit being pushed

Three checks, reported by file and rule name only (a value is never printed):
  1. the exact values of your real secrets, read at run time from the files listed below
     (so this script holds no secret itself);
  2. well-known credential formats (Anthropic, OpenAI, Google, AWS, GitHub, Slack, Stripe, private keys);
  3. file names that hold secrets (keys.md, secrets.env, .env, *.pem, *.key, master.keys, ...).

Secret files: ~/workspace/Kuber/Secret/keys.md, ~/qli.org.in/Secret/keys.md, ~/.kuber/secrets.env,
~/qli.org.in/web/.env.local, plus any in SECRET_GUARD_FILES (colon separated).
A false positive on a pattern: put "secret-guard: allow" on that line. Real values cannot be allowed.
Install in a repo: scripts/git-hooks/install.sh
"""
import os, re, subprocess, sys

HOME = os.path.expanduser("~")
SOURCES = [f"{HOME}/workspace/Kuber/Secret/keys.md", f"{HOME}/qli.org.in/Secret/keys.md",
           f"{HOME}/.kuber/secrets.env", f"{HOME}/qli.org.in/web/.env.local"]
SOURCES += [p for p in os.environ.get("SECRET_GUARD_FILES", "").split(":") if p]
SECRET_NAME = re.compile(r"KEY|TOKEN|SECRET|PASS|CREDENTIAL", re.I)

def real_values():
    vals = {}
    for path in SOURCES:
        try: lines = open(os.path.expanduser(path), encoding="utf8", errors="ignore").read().splitlines()
        except OSError: continue
        heading = None
        for raw in lines:
            line = raw.strip()
            if not line: continue
            m = re.match(r"(?:export\s+)?([A-Za-z0-9_]+)\s*=\s*(.*)$", line)
            if m:
                v = m.group(2).strip().strip("\"'")
                if len(v) >= 16 and SECRET_NAME.search(m.group(1)): vals[v] = f"{os.path.basename(path)}:{m.group(1)}"
                heading = None; continue
            if line.startswith("#"): heading = line.lstrip("#").strip(); continue
            if heading:
                v = line.lstrip("- ").strip("`").strip()
                if len(v) >= 16 and " " not in v: vals[v] = f"{os.path.basename(path)}:{heading}"
                heading = None
    return vals

PATTERNS = [
    ("Anthropic key", re.compile(r"sk-ant-(?:api|admin)\d{2}-[A-Za-z0-9_-]{20,}")),
    ("OpenAI key", re.compile(r"sk-(?:proj|svcacct|admin)-[A-Za-z0-9_-]{20,}|\bsk-[A-Za-z0-9]{40,}")),
    ("Google API key", re.compile(r"AIza[0-9A-Za-z_-]{35}")),
    ("AWS access key", re.compile(r"\b(?:AKIA|ASIA)[0-9A-Z]{16}\b")),
    ("GitHub token", re.compile(r"\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36}\b|github_pat_[A-Za-z0-9_]{60,}")),
    ("Slack token", re.compile(r"\bxox[abposr]-[A-Za-z0-9-]{10,}")),
    ("Stripe live key", re.compile(r"\b[sr]k_live_[A-Za-z0-9]{20,}")),
    ("private key", re.compile(r"-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----")),
]
BAD_NAME = re.compile(r"(^|/)(keys\.md|secrets\.env|[^/]*\.secrets\.env|master\.keys|\.env(\.(?!example$)[^/]+)?|[^/]+\.(pem|key|p12|p8|mobileprovision))$")

def git(*args, data=False):
    r = subprocess.run(["git", *args], capture_output=True)
    if r.returncode: sys.exit(f"secret-guard: git {' '.join(args[:2])} failed")
    return r.stdout if data else r.stdout.decode("utf8", "replace")

def added_lines(diff: str):
    """(file, line) for every added line in a unified diff."""
    path = None
    for line in diff.splitlines():
        if line.startswith("+++ "): path = line[6:] if line.startswith("+++ b/") else None
        elif line.startswith("+") and path: yield path, line[1:]

def check(diff: str, names: list[str], where: str) -> list[str]:
    vals = real_values(); problems = []
    for n in names:
        if BAD_NAME.search(n): problems.append(f"{where}{n}: secret file name (add it to .gitignore instead)")
    for path, line in added_lines(diff):
        for v, label in vals.items():
            if v in line: problems.append(f"{where}{path}: contains the real value of {label}")
        if "secret-guard: allow" in line: continue
        for rule, rx in PATTERNS:
            if rx.search(line): problems.append(f"{where}{path}: looks like a {rule}")
    return sorted(set(problems))

def staged():
    diff = git("diff", "--cached", "--no-color", "-U0", "--no-ext-diff", "--text")
    names = git("diff", "--cached", "--name-only", "--diff-filter=AR").splitlines()
    return check(diff, names, "")

def push():
    zero = "0" * 40; problems = []
    for spec in sys.stdin.read().splitlines():
        parts = spec.split()
        if len(parts) < 4 or parts[1] == zero: continue
        local, remote = parts[1], parts[3]
        rng = [local, "--not", "--remotes"] if remote == zero else [f"{remote}..{local}"]
        for c in git("rev-list", *rng).split():
            diff = git("show", "--no-color", "-U0", "--format=", "--no-ext-diff", "--text", "-m", c)
            names = git("show", "--name-only", "--format=", "--diff-filter=AR", "-m", c).splitlines()
            problems += check(diff, names, f"{c[:9]} ")
    return sorted(set(problems))

if __name__ == "__main__":
    mode = sys.argv[1] if len(sys.argv) > 1 else "--staged"
    problems = push() if mode == "--push" else staged()
    if problems:
        print("secret-guard: blocked, a credential would enter git:", file=sys.stderr)
        for p in problems: print("  " + p, file=sys.stderr)
        print("Remove it (keys belong in Settings → Admin → Keys or ~/.kuber/secrets.env). Values are never printed.", file=sys.stderr)
        sys.exit(1)
