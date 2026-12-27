# Install Kuber on a Docker VM

Run these commands from the platform checkout on the target VM. The VM needs Docker Engine with the Compose plugin (v2.24.4 or later), Bash, OpenSSL and curl. The Docker client must use the daemon on that VM, because Compose bind-mounts the checkout and the VM's key directory. First install needs access to the image and dependency registries and the Ollama model registry. Allow for the coding stack's model and toolchain downloads.

```bash
./scripts/install-vm.sh --from 2026-07-01 --to 2026-09-30 --seed 42
```

Run the installer without dates to provision the platform alone. It creates or reuses the local CA and secrets, builds the service images, boots PostgreSQL, NATS JetStream and Valkey, applies the database migrations, and starts Core, the web tier, agent middleware and the coding tier. Readiness checks cover the database schema ledger, database TLS and app role, broker consumers, authenticated Valkey, the Core relay, signed requests, middleware, executor and web sign-in. The verification uses health and application endpoints without invoking a model.

The Compose project defaults to `kuber-vm`, the data and secrets directory to `~/.kuber-vm`, and the web port to `3000`. Set `KUBER_VM_PROJECT`, `KUBER_HOME`, or `KUBER_VM_WEB_PORT` before running the commands to override those defaults. Keep the same settings for later updates and use separate project names and key directories for additional instances. `KUBER_VM_WAIT_SECONDS` defaults to 900 seconds. PostgreSQL, NATS and Valkey stay on Compose networks. The sandbox has no network. The middleware and coding services have dedicated networks for their permitted connections. The web port binds to loopback, as does the optional Core port below. Fabric anchoring and instance administration are separate optional deployments.

From another device, forward the same local and VM web port so WebAuthn sees the configured origin.

```bash
ssh -N -L 3000:127.0.0.1:3000 user@vm
```

Open `http://localhost:3000/signin`. Use **Create a passkey**, the workspace ID, and the one-time code for the desired role from the generated demo report. The codes expire after 72 hours. The report contains owner, controller and auditor codes for each of the two workspaces. Treat the report as a credential file and keep it on the VM or copy it over an authenticated channel.

## Provision agent MCP

Run the installer with the workspace ID and book ID that Codex, Claude, Cursor, and Antigravity may access. This option requires Python 3. For a seeded demo, use the IDs from the generated report once seeding completes.

```bash
./scripts/install-vm.sh --mcp-tenant qaf-lab-india --mcp-book main
```

The installer provisions `agent:codex`, `agent:claude`, `agent:cursor`, and `agent:antigravity` with separate bearer tokens stored in `KUBER_MCP_TOKENS` in the private `secrets.env`. Reruns reuse the grants and keep the VM endpoint enabled. For an installation provisioned with an earlier Codex-only installer, rerun with the same workspace and book to add the other clients. The installer checks that the endpoint requires authentication. The endpoint is `https://localhost:8444/mcp` by default. Set `KUBER_VM_MCP_PORT` to change the loopback port. For a remote VM, forward it with `ssh -N -L 8444:127.0.0.1:8444 user@vm`.

Make the CA certificate at `$KUBER_HOME/certs/ca.crt` trusted by the client that opens the HTTPS connection. Supply each client only with its matching bearer token. Use a private credential source or private user configuration for actual token values.

**Codex.** Supply `KUBER_CODEX_MCP_TOKEN` in the Codex process environment, register the endpoint, and open a fresh session. [Codex MCP documentation](https://learn.chatgpt.com/docs/extend/mcp?surface=cli)

```bash
codex mcp add kuber --url https://localhost:8444/mcp --bearer-token-env-var KUBER_CODEX_MCP_TOKEN
```

**Claude Code.** In `.mcp.json`, add a `kuber` entry under `mcpServers` with `type` set to `http`, the endpoint in `url`, and `headers.Authorization` set to `Bearer ${KUBER_CLAUDE_MCP_TOKEN}`. Supply the variable to Claude Code's process. [Claude Code MCP documentation](https://code.claude.com/docs/en/mcp)

**Claude Desktop.** For a loopback endpoint, use the local MCP configuration and a local stdio-to-Streamable-HTTP bridge such as `mcp-remote`. Configure the bridge with Kuber’s URL and the `agent:claude` token. If the bridge uses Node, provide the CA path with `NODE_EXTRA_CA_CERTS`. [Claude Desktop local and remote connections](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp) · [mcp-remote configuration](https://github.com/punkpeye/mcp-remote)

**Cursor.** In private user MCP configuration, add `mcpServers.kuber.url` with the endpoint and set `headers.Authorization` to `Bearer ${env:KUBER_CURSOR_MCP_TOKEN}`. The environment variable must be available to Cursor. [Cursor MCP documentation](https://cursor.com/docs/mcp)

**Antigravity.** Open **MCP Servers → Manage MCP Servers → View raw config**. Add `mcpServers.kuber.serverUrl` with the endpoint and set `headers.Authorization` to `Bearer <agent:antigravity token>` in the private user configuration. [Antigravity MCP documentation](https://antigravity.google/docs/mcp)

For the standard local Docker deployment, provision the same grants with `python3 scripts/provision-agent-mcp.py WORKSPACE BOOK`, then recreate Core with `./kuber up -d --no-deps --no-build core`. The standard local endpoint uses port `8080`.

## Seed or verify an installed VM

```bash
./scripts/seed-demo.sh --from 2026-10-01 --to 2026-12-31 --seed 84
./scripts/install-vm.sh --verify
./scripts/vm-compose.sh ps -a
./scripts/vm-compose.sh logs --tail 100 migrate core web
```

Both dates are inclusive. The script supports partial months, leap days, single-day ranges and windows up to 1,096 days. The date range and unsigned 32-bit seed reproduce the set of financial amounts. Each invocation creates fresh synthetic workspace IDs so the seed can be repeated on the same VM. If a run fails partway, the log identifies its workspace IDs and the next invocation uses a fresh pair. Successful runs write a private JSON report and an adjacent log under `$KUBER_HOME/demo-runs`.

The demo covers the following.

- Aster Process Systems and its 80%-owned field services company, each with a separate workspace, company book and Ind AS framework. The parent already owns the subsidiary at the start of the demo. Opening entries bring the capital and investment into the selected range.
- Purchase orders, maker-checker approvals, goods receipts, supplier invoice matches, one invoice held for price variance, GST sales invoices, full and partial customer settlements, payroll, rent, and FIFO inventory tied to the ledger.
- Ordinary share capital, an investment in the subsidiary, and a separate synthetic listed-equity lot with a sourced closing price and fair-value adjustment.
- Matched intercompany recharges, a signed subsidiary trial-balance pack, eliminations, non-controlling interest and a certified consolidated close. The seed reproduces the close and verifies that the group and local ledgers balance and their journal chains are intact. Combined Reporting shows the two certified source books before eliminations.
- An open suspense item with hash-verified application evidence, a risk register in the run report, and operational progress in the run log. The application also shows the held supplier invoice in Purchasing.
- An illustrative Ind AS 19 gratuity working with synthetic employee cohorts, salary and discount sensitivities, and a traceable ledger expense and liability. This is a demo calculation. Kuber's separate enterprise valuation module requires its own feature licence.

In the browser, select the seed dates in the accounting-period control, then open Sales, Purchasing, Stock, Investments and Reports. Set Stock's **As of** date to the demo end date. The parent workspace opens on the company book. Choose `group` in the CFO briefing to explore group profit, perimeter and intercompany balances. Use the demo end date in Combined Reporting.

## Schema and data provenance

`deploy/postgres-init.sh` bootstraps the app role on a new volume. The `migrate` service runs `apps/core/src/migrate-cli.ts`, which applies schema definitions, indexes, row-level security, grants and data migrations. The ordered migration register lives in `apps/core/src/cell.ts`; PostgreSQL records applied IDs in `public.schema_migrations`. The seed is the DML entry point. It uses application services to persist encrypted events, plans and projections through the running broker. The report includes migration IDs, fixture parameters, hashes and summary balances for reconciliation.

To inspect the live DDL or applied migration metadata from the VM, use the database container's local socket.

```bash
./scripts/vm-compose.sh exec -T postgres pg_dump --schema-only -U kuber -d kuber > kuber-schema.sql
./scripts/vm-compose.sh exec -T postgres psql -U kuber -d kuber -c 'TABLE public.schema_migrations'
```

Rerun the installer to update the same instance. Compose preserves its named volumes. Keep the VM key directory backed up separately from the database, since its master key is required to read encrypted data.

## Disk use

The VM disk is small and shared, so two limits apply.

**Container logs.** Every Kuber service keeps at most three compressed log files of 20 MB (`deploy/compose.vm.yml` and `docker-compose.ledger.yml`). A new service needs the same `logging: *logging` line. The Fabric peer logs warnings only for gateway calls and chaincode runs; set `KUBER_PEER_LOGGING_SPEC` to change that. A limit takes effect when a container is recreated, and recreating it discards its old log.

**Deploy leftovers.** `scripts/vm-prune.sh` keeps the newest three of each rollback artifact and removes older ones:

| Artifact | Kept |
|---|---|
| `before-*` image tags | tags on the newest 3 images of each repository |
| `before-*.src.tgz` beside the platform directory | newest 3 |
| `before-*.sql.gz` in `$KUBER_HOME/backups` | newest 3 |
| Docker build cache | up to 10 GB |
| Untagged images built by this Compose project, not in use | none |

Name new rollback artifacts `before-<change>` so the rule covers them, and copy anything that must be kept longer to a name that does not start with `before-`. Scheduled or encrypted backups, `secrets.env` copies, live images and volumes are not touched. The pre-deploy dumps are rollback points on the same disk, not backups.

`scripts/vm-compose.sh up` and `scripts/install-vm.sh` end by listing what the rule would remove. They delete it only when `secrets.env` contains the line `KUBER_VM_PRUNE=apply`. To run it by hand:

```bash
sudo env KUBER_HOME=/opt/kuber-vm bash scripts/vm-prune.sh
sudo env KUBER_HOME=/opt/kuber-vm bash scripts/vm-prune.sh --apply
```

## Review integrity across a quarter

```bash
umask 077
./scripts/seed-demo.sh --from 2026-07-01 --to 2026-09-30 --seed 42
./scripts/audit-demo.sh /path/printed/by/seed-demo.json > aster-integrity.json
```

The live audit export contains event and stream IDs, journal lines and their reporting comparison, evidence hashes with citation IDs, approval coverage, the linked subsidiary pack and the reproducible group close. It reports detected mismatches in `problems` and exits nonzero when verification finds a discrepancy. The export omits enrolment codes.

Open **Agent → Saved conversations** as the parent owner to see the monthly synthetic reviews and their committed purchasing-plan references. The audit export includes the monthly credit and purchasing risk reviews, the closing risk register, and the paired software mobile client's signed report requests. Core stores device pairing and revocation events. Request traces in the export come from the software client. They contain no physical-device diagnostics or iOS system logs. Accounting dates span the selected period. Server timestamps record when the seed and verification actually ran.

New demo runs use a separate synthetic reviewer and require a passkey for plans that post journals and for period operations. The seed exercises the normal Core signing endpoints with a software WebAuthn credential, confirms the first unsigned attempt is refused in each workspace, and revokes the fixture credential when it finishes. The audit re-verifies the recorded command signatures after revocation and flags a missing signature on a journal that should have one. The three direct opening-balance entries and the direct suspense fixture are listed individually as unsigned.
