/**
 * Device pairing (Phase 3: native apps). Outside the /v1/* HMAC gate, like /mcp — there is no
 * principal yet, so nothing here needs a service assertion. A one-time enrolment code (issued the
 * same way a passkey invitation is, `identity-cli invite`) is exchanged for a device keypair: the
 * device generates it locally (Secure Enclave on iOS) and sends only the public half. No secret is
 * ever returned; the private key, generated on-device, is the credential from here on, and every
 * request after pairing goes back through /v1/* signed with it (@kuber/auth/device).
 */
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { Cell } from "./cell.ts";

const Pair = z.object({
  tenantId: z.string().min(1),
  code: z.string().min(1),
  /** Base64 of the device's public key: an uncompressed P-256 point (0x04 ‖ X ‖ Y, 65 bytes). */
  publicKey: z.string().min(1),
  deviceName: z.string().min(1).max(80),
});

export function registerDeviceRoutes(app: FastifyInstance, cell: Cell) {
  app.post("/device/pair", async (req) => {
    const b = Pair.parse(req.body);
    let publicKey: Buffer;
    try { publicKey = Buffer.from(b.publicKey, "base64"); } catch { throw new Error("publicKey is not valid base64"); }
    const { deviceId, member } = await cell.identity.pairDevice(b.tenantId, { code: b.code, publicKey, deviceName: b.deviceName });
    return { deviceId, tenantId: b.tenantId, principal: member.principal, role: member.role, books: member.books };
  });
}
