#!/usr/bin/env python3
"""AGT-40 work memory: writes the Agent Memory Core engine configuration for Kuber.

Usage: memory-config.py <dir> <database-url-file> <scopes-file>
  <dir>                  where engine.json and workload.token live (created 0700; files 0600)
  <database-url-file>    one line: the engine's database URL (never passed on the command line)
  <scopes-file>          one "tenant<TAB>book" per line: every workspace book the core may use

The first run creates the workload token and the encryption, audit and index keys. Later runs keep
them and only replace the URL and the grants, so the scopes follow tenants and books as they change.
Nothing secret is printed.
"""
import base64, hashlib, json, os, secrets, sys

ACTIONS = ["health", "get", "recall", "remember", "handoff"]


def main() -> None:
    d, url_file, scopes_file = sys.argv[1:4]
    os.makedirs(d, mode=0o700, exist_ok=True)
    os.chmod(d, 0o700)
    cfg_path, tok_path = os.path.join(d, "engine.json"), os.path.join(d, "workload.token")
    old = json.load(open(cfg_path)) if os.path.exists(cfg_path) else {}
    if not os.path.exists(tok_path):
        fd = os.open(tok_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        os.write(fd, secrets.token_urlsafe(48).encode())
        os.close(fd)
    token = open(tok_path).read().strip()
    url = open(url_file).read().strip()
    scopes = []
    for line in open(scopes_file):
        parts = line.rstrip("\n").split("\t")
        if len(parts) == 2 and parts[0] and parts[1]:
            scopes.append((parts[0], f"book:{parts[1]}"))
    key = lambda: base64.b64encode(secrets.token_bytes(32)).decode()
    active = old.get("active_key", "k1")
    cfg = {
        "url": url,
        "credentials": [{
            "subject": "kuber-core",
            "token_sha256": hashlib.sha256(token.encode()).hexdigest(),
            "grants": [{"tenant": t, "namespace": n, "actions": ACTIONS} for t, n in sorted(set(scopes))],
        }],
        "active_key": active,
        "encryption_keys": old.get("encryption_keys") or {active: key()},
        "audit_keys": old.get("audit_keys") or {active: key()},
        "index_key": old.get("index_key") or key(),
        "initialize_schema": True,
    }
    tmp = cfg_path + ".new"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    os.write(fd, json.dumps(cfg, indent=1).encode())
    os.close(fd)
    os.replace(tmp, cfg_path)
    print(f"engine.json written: {len(scopes)} scopes; keys {'kept' if old else 'created'}")


if __name__ == "__main__":
    main()
