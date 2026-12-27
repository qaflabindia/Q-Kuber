import assert from "node:assert/strict";
import { connect } from "node:tls";
import { NatsConsumerAdmin, streamNameFor } from "@kuber/bus";
import postgres from "postgres";
import { assertMigrated } from "../apps/core/src/cell.ts";
import { authKey, AUTH_HEADER, signRequest } from "@kuber/auth";
import { randomUUID } from "node:crypto";

const env = (name: string) => {
  const value = process.env[name];
  if (!value) throw new Error(`Missing ${name}`);
  return value;
};

const role = postgres(env("DATABASE_URL"), { max: 1, connect_timeout: 10 });
try {
  await assertMigrated(role);
  const [row] = await role`SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()`;
  assert.equal(row?.ssl, true, "PostgreSQL app role is connected over TLS");
  const [appRole] = await role`SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user`;
  assert.deepEqual([appRole?.rolsuper, appRole?.rolbypassrls], [false, false], "The app role is subject to row-level security");
} finally { await role.end(); }

const broker = await NatsConsumerAdmin.connect(env("NATS_URL"), streamNameFor(env("CELL_ID")), {
  token: env("NATS_TOKEN"), caFile: env("NATS_TLS_CA"),
});
try {
  assert.ok((await broker.list()).some((consumer) => consumer.name.startsWith("reporting")), "Reporting consumer exists in JetStream");
} finally { await broker.close(); }

await new Promise<void>((resolve, reject) => {
  const password = env("VALKEY_PASSWORD");
  const cache = connect({ host: "valkey", port: 6379, servername: "valkey" }, () => {
    cache.write(`*2\r\n$4\r\nAUTH\r\n$${Buffer.byteLength(password)}\r\n${password}\r\n*1\r\n$4\r\nPING\r\n`);
  });
  let response = "";
  cache.setTimeout(10_000, () => cache.destroy(new Error("Valkey readiness timed out")));
  cache.on("error", reject);
  cache.on("data", (chunk) => {
    response += chunk.toString();
    if (response.startsWith("-")) cache.destroy(new Error("Valkey authentication failed"));
    if (response.includes("+OK\r\n+PONG\r\n")) { cache.end(); resolve(); }
  });
  cache.on("close", () => reject(new Error("Valkey closed before returning PONG")));
});

const get = (url: string, headers?: Record<string, string>) => fetch(url, { headers, signal: AbortSignal.timeout(15_000) });
const [core, middleware, executor] = await Promise.all([
  get("https://core:8080/healthz"),
  get("https://agent-mw:8443/healthz"),
  get("http://coding-executor:8090/healthz"),
]);
const health = await core.json() as { relay?: { ok: boolean } };
assert.equal(core.ok && health.relay?.ok, true, "Core and outbox relay must be healthy");
assert.equal(middleware.ok, true, "Agent middleware health");
assert.equal(executor.ok, true, "Coding executor health");

// The signed read exercises Core's nonce store and authentication without creating a workspace.
const tenant = `probe-${randomUUID()}`;
const path = `/v1/tenants/${tenant}/groups`;
const auth = signRequest(authKey(env("CORE_AUTH_SECRET")), {
  method: "GET", path, tenant, principal: null, session: null,
});
const signed = await get(`https://core:8080${path}`, { [AUTH_HEADER]: auth });
assert.equal(signed.status, 401);
const denial = await signed.json() as { message?: string };
assert.equal(denial.message, "this request needs a signed-in person", "Core accepted the signed anonymous request");
console.log("PostgreSQL migrations and TLS, NATS JetStream, Valkey, Core relay, agent middleware and coding executor verified.");
