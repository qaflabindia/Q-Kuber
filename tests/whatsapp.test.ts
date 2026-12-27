import { describe, expect, it } from "vitest";
import { msg91WhatsApp, whatsappFromEnv } from "../apps/core/src/whatsapp.ts";

describe("WhatsApp code through MSG91", () => {
  it("sends the code as the template's body variable and copy-code button, to digits only", async () => {
    let seen: { url: string; headers: Record<string, string>; body: any } | undefined;
    const f = (async (url: string, init: any) => { seen = { url, headers: init.headers, body: JSON.parse(init.body) }; return new Response(JSON.stringify({ status: "success", hasError: false }), { status: 200 }); }) as unknown as typeof fetch;
    await msg91WhatsApp({ apiKey: "k", number: "15559640319", template: "q_kuber_otp", fetch: f }).sendCode("+91 98765-43210", "123456");
    expect(seen!.url).toContain("whatsapp-outbound-message/bulk");
    expect(seen!.headers.authkey).toBe("k");
    expect(seen!.body).toMatchObject({ integrated_number: "15559640319", content_type: "template", payload: { messaging_product: "whatsapp", template: { name: "q_kuber_otp",
      language: { code: "en" }, to_and_components: [{ to: ["919876543210"], components: { body_1: { value: "123456" }, button_1: { subtype: "url", value: "123456" } } }] } } });
  });

  it("refuses without hiding a provider error, and is off without its settings", async () => {
    const f = (async () => new Response(JSON.stringify({ status: "fail", hasError: true, errors: "number +919876543210 not allowed" }), { status: 200 })) as unknown as typeof fetch;
    await expect(msg91WhatsApp({ apiKey: "k", number: "1", template: "t", fetch: f }).sendCode("+919876543210", "1")).rejects.toThrow(/^MSG91 WhatsApp refused the message \(HTTP 200\)$/);
    expect(whatsappFromEnv({ KUBER_MSG91_API_KEY: "k" } as never)).toBeNull();
    expect(whatsappFromEnv({ KUBER_MSG91_API_KEY: "k", KUBER_MSG91_WA_NUMBER: "+1 555 964 0319", KUBER_MSG91_WA_TEMPLATE: "q_kuber_otp" } as never)?.name).toContain("15559640319");
  });
});
