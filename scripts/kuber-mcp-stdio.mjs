// Bridge a local stdio client to Kuber's HTTPS endpoint using Node's configured CA bundle.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

async function start() {
  const [endpoint, tenant, book, principal, ...allowedTools] = process.argv.slice(2);
  const url = new URL(endpoint);
  if (url.protocol !== "https:" || url.username || url.password || !tenant || !book || !principal || !allowedTools.length) {
    throw new Error("Provide a Kuber HTTPS endpoint, workspace, book, agent principal, and allowed tool names.");
  }
  const directory = process.env.KUBER_HOME ?? join(homedir(), ".kuber");
  const { KUBER_MCP_TOKENS } = parseEnv(readFileSync(join(directory, "secrets.env"), "utf8"));
  const grants = JSON.parse(KUBER_MCP_TOKENS || "{}");
  const matches = Object.entries(grants).filter(([, grant]) => grant.tenant === tenant && grant.book === book && grant.principal === principal);
  if (matches.length !== 1) throw new Error("Expected exactly one MCP grant for the selected workspace, book and agent.");
  const headers = { Authorization: `Bearer ${matches[0][0]}` };
  const upstream = new Client({ name: "kuber-mcp-stdio", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(url, { requestInit: { headers, redirect: "error" } });
  await upstream.connect(transport);

  const server = new Server(upstream.getServerVersion() ?? { name: "kuber", version: "1.0.0" }, {
    capabilities: { tools: {} }, instructions: upstream.getInstructions(),
  });
  const allowed = new Set(allowedTools);
  server.setRequestHandler(ListToolsRequestSchema, async ({ params }) => {
    const response = await upstream.listTools(params);
    return { ...response, tools: response.tools.filter((tool) => allowed.has(tool.name)) };
  });
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    if (!allowed.has(params.name)) return { isError: true, content: [{ type: "text", text: "This connection does not allow that tool." }] };
    return upstream.callTool(params);
  });
  server.onclose = () => { void upstream.close(); };
  await server.connect(new StdioServerTransport());
}

start().catch(() => {
  // Do not log upstream errors, which may contain request metadata.
  console.error("Kuber MCP bridge could not connect. Check the endpoint, CA certificate, and scoped grant.");
  process.exitCode = 1;
});
