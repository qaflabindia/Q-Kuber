# SFTP drop (S6): for customers whose IT will not allow the Tally connector

Status: **drafted, not deployed, not tested on the VM.** The watcher in core is built and tested (`modules/migration/src/dropbox.ts`,
`tests/tally-dropbox.test.ts`); these files are the server side to review.

## How it works
1. For a project, create a drop account named `<tenant>-<project>` (member of group `kuberdrop`), a folder `/drop/<account>/<tenant>/<project>/incoming/`
   (the chroot is `/drop/<account>`, so core sees `<tenant>/<project>/incoming/`), and `authorized/<account>` holding the customer's **public** key.
   No password exists. The customer's IT generates the key pair; only the public key is ever sent to us.
2. The customer copies two files into `incoming/`: the export (Tally XML) and `<name>.manifest.json` containing `{"name": "<name>", "size": <bytes>, "sha256": "<hex>"}`
   (optionally `"purpose"` and `"asOf"`). Copy the manifest **last**.
3. Core (`KUBER_DROP_DIR=/drop`) reads a file only when: the manifest matches name, size and SHA-256; the file has been still for 60 seconds; and the first bytes look like
   a text export (not a program or archive). Otherwise it waits (half-written, no manifest) or moves the file to `quarantine/` with a `.reason.json` (a code, never content).
   Imported files move to `done/` with their result.

## What laksh must decide and open (nothing here has been opened)
- A **hostname** for the drop, for example `sftp.qkuber.com`, pointing at the VM.
- One **inbound TCP port** on the VM firewall (the GCP firewall rule and any host rule) mapped to the `sftp-drop` container's port 22. It must not be 22 on the host
  if that is already in use for administration; suggest 2222. This is the only new exposure. The Caddyfile is **not** involved (Caddy proxies HTTP, not SSH).
- That the AyushPragya stack on the same VM is untouched: this compose adds only the `sftp-drop` service and a volume to this project's core.
- Per-customer approval to create a drop account.

## To check on the VM before use ([Verify])
- Write-only: the drop account should be able to create files but not list or read. `internal-sftp -P` blocks remove, rename, links, setstat and mkdir; listing and reading are
  prevented by folder modes (`incoming` writable by the account, not readable: mode 0300 for the account, core reads through the shared volume). Confirm with a test login.
- Host keys persist across restarts (volume `sftp-drop-hostkeys`) and are published to customers as a fingerprint.
- Core and the drop container agree on file ownership and modes in `/drop`.
