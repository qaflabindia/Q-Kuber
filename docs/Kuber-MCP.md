# Connect agents to Kuber MCP

## One endpoint per deployment

Use a single HTTPS endpoint, `https://<deployment-host>/mcp`, for every MCP client. Kuber uses stateless Streamable HTTP. The standard local Docker URL is `https://localhost:8080/mcp`. The VM installer can expose `https://localhost:8444/mcp` on the VM's loopback interface. For a client on another machine, forward the port through SSH or use a deployment hostname reachable from that client's runtime.

The endpoint and the tool catalogue are shared. Each connection gets its own credential. Kuber uses that credential to identify the workspace, book, and `agent:` principal. Keep tokens out of URLs, logs, and project configuration. Trust the Kuber CA in the connecting process for local TLS. A hosted connector needs a reachable HTTPS ingress and a certificate its runtime trusts.

## Provision a connection

On a standard local Docker installation, an operator can provision a single grant with a client-neutral agent name. The provisioning script stores the token in `$KUBER_HOME/secrets.env` under `KUBER_MCP_TOKENS`, reuses an existing grant for the same identity and scope, and preserves other grants. `KUBER_HOME` defaults to `~/.kuber` for this deployment.

```sh
python3 scripts/provision-agent-mcp.py WORKSPACE BOOK --agent AGENT_NAME
./kuber up -d --no-deps --no-build core
```

Repeat `--agent` to provision several named connections. See the [VM installer guide](docker-vm-demo.md#provision-agent-mcp) for installation, loopback forwarding, and client configuration examples.

| Client | How it connects |
| --- | --- |
| Codex, Claude Code, Cursor, Antigravity | Configure Streamable HTTP with the deployment URL and a bearer credential. Use the local bridge below if the desktop client does not trust the Kuber CA. |
| OpenCode, Hermes Agent, OpenClaw | Configure their HTTP transport and `Authorization` header. [OpenCode](https://opencode.ai/docs/mcp-servers) · [Hermes](https://hermes-agent.nousresearch.com/docs/reference/mcp-config-reference) · [OpenClaw](https://docs.openclaw.ai/cli/mcp/transports) |
| Claude Desktop and other stdio clients | Run a local stdio bridge that forwards to the same HTTPS endpoint. [Claude Desktop connection types](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp) |
| NanoClaw | Configure remote Streamable HTTP through the agent provider and use a URL reachable from its runner. [NanoClaw runner](https://github.com/nanocoai/nanoclaw/blob/main/docs/agent-runner-details.md) |
| Perplexity and other hosted clients | Use a reachable deployment hostname and the connector's supported authentication. Test against the actual hosted client before onboarding live data. [Perplexity custom connectors](https://www.perplexity.ai/changelog/what-we-shipped---march-13-2026) |

## Codex on the Kuber host

Use `codex mcp add kuber --url https://localhost:8080/mcp --bearer-token-env-var KUBER_CODEX_MCP_TOKEN` if the Codex process trusts Kuber's CA and has the matching token in its environment. For a local installation with a private CA, the bundled stdio bridge can read the grant from the private secrets file and use the CA directly. This requires a Kuber checkout with its Node dependencies installed.

```sh
codex mcp add kuber --env NODE_EXTRA_CA_CERTS="$HOME/.kuber/certs/ca.crt" -- \
  "$(command -v node)" "$PWD/scripts/kuber-mcp-stdio.mjs" \
  https://localhost:8080/mcp WORKSPACE BOOK agent:codex kuber_accounts
```

Run that command from the `platform` checkout. If using a custom `KUBER_HOME`, use its CA path and pass the directory with `--env KUBER_HOME=...`. The bridge exposes only the tool names passed on the command line. The upstream credential still carries the book-scoped permissions granted by Kuber, so protect it separately from the client-side allowlist. Open a fresh Codex chat and verify `kuber_accounts` is available. A browser GET is not a connection test. Use an MCP client to check `initialize` and `tools/list`. A POST to a disabled endpoint returns `404`. An enabled endpoint with a missing or invalid credential returns `401`.

## Next implementation milestones

1. Add a generic **Create MCP connection** action to the Tools Hub. Store a credential digest and audit metadata, show the new secret once, and support independent revocation and rotation. Keep the caller name independent of the client brand.
2. Enforce environment, workspace, book, and per-tool grants at both discovery and call time on the MCP server. Apply changes without a Core restart and test that revoked or disabled grants cannot invoke a tool by name.
3. Add MCP OAuth discovery to the same endpoint for interactive and hosted clients. Validate token audience, expiry, and scope. Exercise `initialize`, `tools/list`, a read-only tool, and a denied cross-book or disabled-tool request on a synthetic workspace before expanding access.

- [MCP Streamable HTTP](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports)
- [MCP authorization](https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization)
- [Codex MCP settings](https://learn.chatgpt.com/docs/extend/mcp?surface=cli)

### Tenant report writer

Open **Organisation settings → Report branding** to set a PNG logo, three accent colours, heading and body fonts, layout density and footer. To delegate presentation changes, enter the principal of an existing tenant MCP grant under **MCP brand editor**. Clearing that field revokes delegation. Organisation profile versions protect concurrent edits. Existing tenants use the default theme until they save a brand.

Call `kuber_get_report_brand` with an empty object, then pass the returned version to `kuber_update_report_brand`. For example, if the returned version is 3, send `{"expectedVersion":3,"changes":{"accents":["#20394A","#00756C","#AC7434"],"style":"modern"}}`. Pass a base64 PNG in `logoPng`, or null to remove it. After a version conflict, read the profile again before reapplying the intended changes.

Call `kuber_publish_statements` with `from`, `to` and `format` (docx, pdf, html or md). Decode the base64 bytes and check their SHA-256 against the response. Frozen runs use their saved figures and current tenant branding when downloaded. Markdown includes portable brand metadata. The viewer determines its fonts and colours.

**Workspace → Report writer** exports registers with custom dates, account or party filters, column selection and column order. Named layouts are private to the browser, member, workspace and book. GST and 26Q include stored version totals and acknowledgement details when present, followed by current working figures. Income tax, EPFO and ESI use the writer's downloadable CSV headers and reviewed taxpayer or payroll data. These preparation copies do not submit a return.

Rebuild the core and web images to deploy. The core image installs Python 3, python-docx, ReportLab, Pillow and DejaVu fonts. For native runs set `KUBER_REPORT_PYTHON` to the interpreter containing those packages and `KUBER_REPORT_FONT_DIR` to the directory containing DejaVu Sans, Serif and Sans Mono regular and bold TTFs. No model provider, office suite or schema migration is required for publication.
