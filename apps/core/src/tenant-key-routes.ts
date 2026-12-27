/**
 * The workspace's key store (Settings → Admin → Keys).
 *
 *   GET  /v1/tenants/:t/settings/keys                 names, hints and who changed each (never a value)
 *   PUT  /v1/tenants/:t/settings/keys/:name           { value, expectedVersion? }  fresh passkey step-up
 *   POST /v1/tenants/:t/settings/keys/:name/remove    { expectedVersion? }         fresh passkey step-up
 *
 * All settings.manage. No route returns a stored value.
 */
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { KNOWN_TENANT_KEYS } from "@kuber/contracts/integrations";
import type { Cell } from "./cell.ts";

type Who = (req: FastifyRequest, action: "settings.manage", scope: { allBooks: true }) => Promise<{ tenant: string; principal: string }>;

export function registerTenantKeyRoutes(app: FastifyInstance, cell: Cell, d: { who: Who; stepUpAt: (req: FastifyRequest) => number | undefined }) {
  const view = async (tenant: string) => ({ keys: await cell.identity.keyStore.list(tenant), known: KNOWN_TENANT_KEYS });
  const SetBody = z.object({ value: z.string(), expectedVersion: z.number().int().nonnegative().optional() }).strict();
  const RemoveBody = z.object({ expectedVersion: z.number().int().nonnegative().optional() }).strict();
  type P = { Params: { tenant: string; name: string } };

  app.get<{ Params: { tenant: string } }>("/v1/tenants/:tenant/settings/keys", async (req) => {
    const { tenant } = await d.who(req, "settings.manage", { allBooks: true });
    return view(tenant);
  });
  app.put<P>("/v1/tenants/:tenant/settings/keys/:name", async (req) => {
    const { tenant, principal } = await d.who(req, "settings.manage", { allBooks: true });
    const b = SetBody.parse(req.body);
    await cell.identity.keyStore.set(tenant, principal, req.params.name, b.value,
      { stepUpAt: d.stepUpAt(req), ...(b.expectedVersion !== undefined ? { expectedVersion: b.expectedVersion } : {}) });
    return view(tenant);
  });
  app.post<P>("/v1/tenants/:tenant/settings/keys/:name/remove", async (req) => {
    const { tenant, principal } = await d.who(req, "settings.manage", { allBooks: true });
    const b = RemoveBody.parse(req.body ?? {});
    await cell.identity.keyStore.remove(tenant, principal, req.params.name,
      { stepUpAt: d.stepUpAt(req), ...(b.expectedVersion !== undefined ? { expectedVersion: b.expectedVersion } : {}) });
    return view(tenant);
  });
}
