#!/usr/bin/env python3
"""Provision separate book-scoped MCP grants without printing or rotating tokens."""

import argparse
import fcntl
import json
import os
from pathlib import Path
import re
import secrets
import tempfile


TOKEN_SETTING = "KUBER_MCP_TOKENS"
VM_SETTING = "KUBER_VM_MCP_ENABLED"
CLIENTS = ("codex", "claude", "cursor", "antigravity")


def provision(directory, tenant, book, expose_on_vm, clients):
    if TOKEN_SETTING in os.environ:
        raise ValueError("Unset the shell override KUBER_MCP_TOKENS so Compose uses secrets.env.")
    path = directory / "secrets.env"
    os.umask(0o077)
    with (directory / ".mcp-provision.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        lines = path.read_text().splitlines(keepends=True)
        settings = {}
        for index, line in enumerate(lines):
            match = re.match(r"\s*(?:export\s+)?(KUBER_MCP_TOKENS|KUBER_VM_MCP_ENABLED)\s*=\s*(.*)$", line)
            if not match:
                continue
            key, raw = match.groups()
            if key in settings:
                raise ValueError(f"Resolve duplicate {key} entries in secrets.env first.")
            settings[key] = (index, raw.rstrip())

        raw = settings.get(TOKEN_SETTING, (None, ""))[1]
        if len(raw) >= 2 and raw[0] == raw[-1] and raw[0] in "'\"":
            raw = raw[1:-1].replace("\\'", "'") if raw[0] == "'" else raw[1:-1]
        try:
            grants = json.loads(raw) if raw else {}
        except ValueError:
            raise ValueError("KUBER_MCP_TOKENS in secrets.env must contain a JSON object.") from None
        if not isinstance(grants, dict) or any(
            len(token) < 24 or not isinstance(grant, dict)
            or not all(isinstance(grant.get(key), str) and grant[key] for key in ("tenant", "book", "principal"))
            or not re.fullmatch(r"agent:[\w.@-]+", grant["principal"], re.ASCII)
            for token, grant in grants.items()
        ):
            raise ValueError("KUBER_MCP_TOKENS contains an invalid grant. Correct it before provisioning.")

        created = []
        reused = []
        for client in clients:
            target = {"tenant": tenant, "book": book, "principal": f"agent:{client}"}
            matches = [grant for grant in grants.values() if all(grant[key] == value for key, value in target.items())]
            if len(matches) > 1:
                raise ValueError(f"More than one {client} grant exists for this workspace and book.")
            if matches:
                reused.append(client)
            else:
                grants[secrets.token_hex(32)] = target
                created.append(client)
        updates = {}
        if created:
            updates[TOKEN_SETTING] = "'" + json.dumps(grants, separators=(",", ":")).replace("'", "\\'") + "'"
        if expose_on_vm and settings.get(VM_SETTING, (None, ""))[1] != "true":
            updates[VM_SETTING] = "true"

        if updates:
            for key, value in updates.items():
                entry = f"{key}={value}\n"
                if key in settings:
                    lines[settings[key][0]] = entry
                else:
                    if lines and not lines[-1].endswith("\n"):
                        lines.append("\n")
                    lines.append(entry)
            fd, temporary = tempfile.mkstemp(prefix=".secrets.env.", dir=directory)
            try:
                with os.fdopen(fd, "w") as output:
                    output.writelines(lines)
                    output.flush()
                    os.fsync(output.fileno())
                os.replace(temporary, path)
            finally:
                Path(temporary).unlink(missing_ok=True)
    for result, clients in (("created", created), ("reused", reused)):
        if clients:
            print(f"MCP grants {result} for {tenant}/{book}: {', '.join(clients)}.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("tenant")
    parser.add_argument("book")
    parser.add_argument("--vm", action="store_true", help="Enable the VM loopback MCP port.")
    parser.add_argument("--agent", action="append", help="Provision this agent name. Repeat for more than one agent.")
    args = parser.parse_args()
    if not re.fullmatch(r"[a-z0-9][a-z0-9_-]{0,62}", args.tenant) or not re.fullmatch(r"[A-Za-z0-9_.:@+\-]{1,64}", args.book):
        parser.error("Provide a valid workspace ID and book ID.")
    clients = list(dict.fromkeys(args.agent)) if args.agent else CLIENTS
    if any(not re.fullmatch(r"[a-z0-9][a-z0-9_.@-]{0,62}", client) for client in clients):
        parser.error("Provide a valid lowercase agent name.")
    try:
        provision(Path(os.environ.get("KUBER_HOME", Path.home() / ".kuber")), args.tenant, args.book, args.vm, clients)
    except (OSError, ValueError) as error:
        parser.exit(1, f"Agent MCP provisioning failed: {error}\n")
