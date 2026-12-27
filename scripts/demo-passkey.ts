import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign } from "node:crypto";

export type DemoPasskey = { id: string; privateKey: string };

export function createDemoPasskey(): DemoPasskey {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  return { id: randomBytes(32).toString("base64url"), privateKey: privateKey.export({ type: "pkcs8", format: "der" }).toString("base64url") };
}

const digest = (data: string | Buffer) => createHash("sha256").update(data).digest();
const keyOf = (passkey: DemoPasskey) => createPrivateKey({ key: Buffer.from(passkey.privateKey, "base64url"), format: "der", type: "pkcs8" });
const clientData = (type: string, origin: string, challenge: string) =>
  Buffer.from(JSON.stringify({ type, origin, challenge, crossOrigin: false }));

// Software passkey for synthetic localhost workspaces. A zero signature counter indicates no counter support.
const authData = (flags: number) => Buffer.concat([digest("localhost"), Buffer.of(flags), Buffer.alloc(4)]);
const credential = (passkey: DemoPasskey) => ({ id: passkey.id, rawId: passkey.id, type: "public-key" as const, clientExtensionResults: {} });

export function registrationResponse(passkey: DemoPasskey, origin: string, challenge: string, cbor: (value: unknown) => Buffer) {
  const jwk = createPublicKey(keyOf(passkey)).export({ format: "jwk" });
  const cose = cbor(new Map<number, unknown>([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(jwk.x!, "base64url")], [-3, Buffer.from(jwk.y!, "base64url")]]));
  const id = Buffer.from(passkey.id, "base64url");
  const length = Buffer.alloc(2);
  length.writeUInt16BE(id.length);
  const attestation = cbor({
    fmt: "none", attStmt: {},
    authData: Buffer.concat([authData(0x45), Buffer.alloc(16), length, id, cose]),
  });
  return { ...credential(passkey), response: {
    clientDataJSON: clientData("webauthn.create", origin, challenge).toString("base64url"),
    attestationObject: attestation.toString("base64url"), transports: ["internal" as const],
  } };
}

export function authenticationResponse(passkey: DemoPasskey, origin: string, challenge: string) {
  const data = clientData("webauthn.get", origin, challenge);
  const authenticatorData = authData(0x05);
  const signature = sign("sha256", Buffer.concat([authenticatorData, digest(data)]), keyOf(passkey));
  return { ...credential(passkey), response: {
    clientDataJSON: data.toString("base64url"), authenticatorData: authenticatorData.toString("base64url"),
    signature: signature.toString("base64url"),
  } };
}
