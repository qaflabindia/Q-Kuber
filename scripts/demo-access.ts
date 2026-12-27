import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { authenticationResponse, type DemoPasskey } from "./demo-passkey.ts";

type DemoReport = {
  workspaceNames: { parent: string; subsidiary: string };
  tenants: { parent: string; subsidiary: string };
  books: { company: string };
  from: string;
  to: string;
  checks: { bookChainsVerified: boolean };
  enrolment: { tenant: string; principal: string; token: string; expiresAt: string }[];
  localAccess: { origin: string; passkey: DemoPasskey };
};

const principal = "superuser:maya";
const name = "Maya Sen";

function cookie(response: Response, name: string) {
  const value = response.headers.getSetCookie().find((header) => header.startsWith(name + "="));
  if (!value) throw new Error(`Kuber did not issue the ${name} cookie.`);
  return value;
}

const request = (url: URL, options: RequestInit = {}) =>
  fetch(url, { ...options, redirect: "manual", signal: AbortSignal.timeout(30_000) });

async function signIn(origin: string, report: DemoReport, destination: string): Promise<string> {
  const post = async (path: string, payload: unknown, ceremony?: string) => {
    const response = await request(new URL(path, origin), { method: "POST", body: JSON.stringify(payload),
      headers: { "content-type": "application/json", origin, ...(ceremony ? { cookie: ceremony.split(";")[0]! } : {}) } });
    if (!response.ok) throw new Error(`${path.split("?")[0]} returned HTTP ${response.status}.`);
    return response;
  };
  const options = await post("/signin/passkey/options", { mode: "signin", workspace: report.tenants.parent });
  const { options: { challenge } } = await options.json() as { options: { challenge: string } };
  const response = authenticationResponse(report.localAccess.passkey, origin, challenge);
  const signedIn = await post("/signin/passkey/verify?" + new URLSearchParams({ next: destination }), { response }, cookie(options, "kuber_passkey"));
  const result = await signedIn.json() as { redirect: string };
  if (result.redirect !== destination) throw new Error("The demo user signed in but did not land in the company book.");
  return cookie(signedIn, "kuber_session");
}

async function checkPages(origin: string, period: URLSearchParams, session: string) {
  const pages = [
    ["/accounts", 'href="/ledger/BANK"', 'href="/ledger/PRODUCT"'],
    ["/journals", "Operations and engineering payroll"],
    ["/payables", "Ageing at", "Open bills"],
    ["/receivables", "Ageing at", "Open invoices"],
    ["/reports/trial-balance", "Balanced. Every debit has a matching credit.", "Total debits", "Total credits"],
    ["/reports/profit-and-loss", "Profit and Loss account", "Industrial equipment sales"],
    ["/reports/balance-sheet", "Balance sheet", "Share capital"],
    ["/sales", "APS/", "Rivergate Process Works Pvt Ltd"],
    ["/purchasing", "PO-"],
    ["/stock", "PS-210"],
    ["/investments", "Northstar Grid Components"],
  ];
  const problems: string[] = [];
  for (const [path, ...markers] of pages) {
    const url = new URL(path!, origin);
    url.search = period.toString();
    const response = await request(url, { headers: { cookie: session.split(";")[0]! } });
    const html = await response.text();
    if (!response.ok) problems.push(`${path} returned HTTP ${response.status}.`);
    else if (!markers.every((marker) => html.includes(marker))) problems.push(`${path} rendered without the expected demo data.`);
  }
  if (problems.length) throw new Error(problems.join("\n"));
  console.log("Verified demo sign-in, Chart of Accounts, Day book, payables, receivables, trial balance, profit and loss, balance sheet, sales, purchasing, stock, and investments.");
}

async function writeSignInDetails(directory: string, origin: string, report: DemoReport) {
  const code = report.enrolment.find((entry) => entry.tenant === report.tenants.parent && entry.principal === principal);
  const expires = code && new Date(code.expiresAt);
  const details = [
    `Kuber local demo · ${report.workspaceNames.parent}`,
    `Workspace: ${report.tenants.parent}`,
    `User: ${name} (${principal}, workspace owner)`,
    `Book: ${report.books.company}`,
    `Sample data: ${report.from} through ${report.to}`,
    "",
    "Maya's demo passkey is already registered. To open the demo using that passkey,",
    "run scripts/setup-demo.sh --sign-in from the platform checkout.",
    "",
    `To add your own browser passkey to Maya's account, open ${origin}/signin`,
    "in a private window or after signing out of your current workspace.",
    'Choose “New here? Create an account”, then “Joining a team?”. Enter the workspace and',
    "the invitation code below. Use Sign in with a passkey for subsequent visits.",
    "",
    ...(code && expires && expires.valueOf() > Date.now() ? [
      `One-time invitation code: ${code.token}`,
      `Use once by ${new Intl.DateTimeFormat("en-IN", { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Kolkata" }).format(expires)} IST`,
    ] : ["The initial invitation has expired. Use the registered passkey via the script."]),
    "",
  ];
  const file = join(directory, "sign-in.txt");
  const temp = join(directory, `.sign-in-${randomBytes(6).toString("hex")}`);
  await writeFile(temp, details.join("\n"), { mode: 0o600, flag: "wx" });
  await rename(temp, file);
  console.log(`Workspace: ${report.tenants.parent} · User: ${name} · Book: ${report.books.company}`);
  console.log(`Private sign-in details: ${file}`);
}

// A user-initiated, single-use handoff to the browser. Forward the web app's own HttpOnly
// cookie on the same localhost host. Nothing here generates, changes, or exposes the cookie.
async function openDemo(target: URL, session: string) {
  const opener = process.platform === "darwin" ? "open" : "xdg-open";
  const path = `/${randomBytes(24).toString("base64url")}`;
  const destination = target.href.replaceAll("&", "&amp;");
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    let used = false;
    const finish = (error?: Error) => {
      clearTimeout(deadline);
      server.close();
      if (error) {
        server.closeAllConnections();
        reject(error);
      } else resolve();
    };
    const deadline = setTimeout(() => finish(new Error("The browser did not open the one-time demo sign-in within two minutes.")), 120_000);
    server.once("error", finish);
    server.on("request", (req, res) => {
      if (req.headers.host !== `localhost:${port}` || req.method !== "GET" || req.url !== path || used) {
        res.writeHead(404, { "connection": "close" }).end();
        return;
      }
      used = true;
      res.writeHead(200, { "set-cookie": session, "content-type": "text/html; charset=utf-8", "cache-control": "no-store",
        "referrer-policy": "no-referrer", "content-security-policy": "default-src 'none'; frame-ancestors 'none'", "connection": "close" });
      res.once("finish", () => finish());
      res.end(`<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="0;url=${destination}"><title>Kuber demo</title><a href="${destination}">Open the Kuber demo</a>`);
    });
    let port: number;
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") { finish(new Error("Could not start the local browser handoff.")); return; }
      port = address.port;
      const child = spawn(opener, [`http://localhost:${port}${path}`], { stdio: "ignore" });
      child.once("error", finish);
      child.once("exit", (code) => { if (code && !used) finish(new Error("Could not open the default browser.")); });
    });
  });
  console.log("Opened the demo in your browser.");
}

try {
  const [origin, directory, mode] = process.argv.slice(2);
  if (!origin || !directory || !/^http:\/\/localhost:\d{1,5}$/.test(origin)) throw new Error("A localhost origin and private demo directory are required.");
  const report = JSON.parse(await readFile(join(directory, "report.json"), "utf8")) as DemoReport;
  if (!/^demo-aster-[0-9a-f]{12}$/.test(report.tenants.parent) || report.localAccess?.origin !== origin || !report.checks.bookChainsVerified) {
    throw new Error("The report does not describe a verified local Aster demo on this port.");
  }
  const period = new URLSearchParams({ from: report.from, to: report.to, asOf: report.to });
  const destination = `/accounts?${period}`;
  const session = await signIn(origin, report, destination);
  await writeSignInDetails(directory, origin, report);
  await checkPages(origin, period, session);
  if (mode === "--sign-in") await openDemo(new URL(destination, origin), session);
} catch (error) {
  console.error(error instanceof Error ? error.message : "Could not verify the local Kuber demo.");
  process.exitCode = 1;
}
