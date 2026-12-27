/**
 * The device-pairing QR (settings/members "Pair a device" / "Invite someone") carries the core address
 * phones should use when the stack names one (KUBER_DEVICE_CORE_URL), so a paired iPhone talks to the core
 * that registered it instead of a guessed address. The iOS side is ios/Kuber/Tests/ConnectionSettingsTests.swift.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("$env/dynamic/private", () => ({ env: {} }));
const { pairingLink, deviceCoreUrl } = await import("../apps/web/src/lib/server/pairing-qr.ts");

describe("pairing link", () => {
  it("carries tenant and code, and the core address only when one is configured", () => {
    expect(pairingLink("qaf lab", "a&b", null)).toBe("kuber://pair?tenant=qaf%20lab&code=a%26b");
    expect(pairingLink("t", "c", "https://Mac.local:8080")).toBe("kuber://pair?tenant=t&code=c&core=https%3A%2F%2FMac.local%3A8080");
    expect(pairingLink("t", "c")).toBe("kuber://pair?tenant=t&code=c");
  });

  it("accepts only a plain http(s) origin as the device core address", () => {
    expect(deviceCoreUrl(" https://Lakshs-MacBook-Air.local:8080/ ")).toBe("https://lakshs-macbook-air.local:8080");
    expect(deviceCoreUrl("https://kuber.example/core")).toBe("https://kuber.example");
    for (const bad of ["", "ftp://x", "https://u:p@x", "https://x?y=1", "https://x#f", "not a url"]) expect(deviceCoreUrl(bad)).toBeNull();
    expect(deviceCoreUrl(undefined)).toBeNull();
  });
});
