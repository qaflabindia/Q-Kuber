import { z } from "zod";

export const ConnectorId = z.string().regex(/^[a-z0-9_]{1,24}$/);
export const ConnectorTool = z.string().regex(/^[a-z][a-z0-9_]{0,33}$/);
/** Exact HTTPS endpoint approved by the operator. No URL credentials, local hosts, or IP literals. */
export const ConnectorEndpoint = z.string().url().refine((s) => {
  const u = new URL(s), host = u.hostname.replace(/^\[|\]$/g, "");
  return u.protocol === "https:" && !u.username && !u.password && !u.hash && !u.search
    && host.includes(".") && !/^[\d.]+$|:/.test(host) && !/(?:^|\.)(?:localhost|local|internal)$/.test(host);
}, "connector endpoint must be an HTTPS DNS endpoint without userinfo, query, fragment, or local address").transform((s) => new URL(s).href);
/** Restrict secrets to authentication headers; they cannot alter routing or transport headers. */
export const ConnectorHeaders = z.partialRecord(z.enum(["authorization", "x-api-key", "api-key"]), z.string().min(1).max(8192).regex(/^[^\r\n]+$/))
  .refine((x) => Object.keys(x).length > 0, "at least one authentication header is required");
export const ConnectorCredentialInput = z.strictObject({
  endpoint: ConnectorEndpoint,
  headers: ConnectorHeaders,
  books: z.array(z.string().min(1).max(200)).min(1).max(100),
  allow: z.array(ConnectorTool).min(1).max(100),
  /** Must match the approved location of the active model processor before connector output can leave. */
  modelLocation: z.string().regex(/^[a-z]{2}(?:-[a-z0-9-]+)?$/),
  expiresAt: z.string().datetime(),
});
export type ConnectorCredentialInput = z.infer<typeof ConnectorCredentialInput>;
