/**
 * WhatsApp through MSG91, for the demo organisations' one-time code. MSG91 sends only an approved template; the
 * code goes in as the body variable and the template's copy-code button.
 *
 *   KUBER_MSG91_API_KEY        the MSG91 auth key (shared with email)
 *   KUBER_MSG91_WA_NUMBER      the integrated WhatsApp number, digits with country code
 *   KUBER_MSG91_WA_TEMPLATE    the approved Authentication template's name (q_kuber_otp)
 *   KUBER_MSG91_WA_LANGUAGE    its language code (default en)
 *   KUBER_MSG91_WA_NAMESPACE   its namespace, only if MSG91 shows one
 *
 * With any of the first three missing there is no WhatsApp sender and the code goes by email only.
 */
export const MSG91_WHATSAPP_URL = "https://control.msg91.com/api/v5/whatsapp/whatsapp-outbound-message/bulk/";

export interface WhatsAppSender {
  readonly name: string;
  /** Send a one-time code to a mobile number (digits, with country code). */
  sendCode(to: string, code: string): Promise<void>;
}

export function msg91WhatsApp(o: { apiKey: string; number: string; template: string; language?: string; namespace?: string; fetch?: typeof fetch }): WhatsAppSender {
  const f = o.fetch ?? fetch;
  return {
    name: `msg91 whatsapp ${o.number}`,
    async sendCode(to, code) {
      const res = await f(MSG91_WHATSAPP_URL, {
        method: "POST", headers: { "content-type": "application/json", accept: "application/json", authkey: o.apiKey },
        body: JSON.stringify({
          integrated_number: o.number, content_type: "template",
          payload: { messaging_product: "whatsapp", type: "template", template: {
            name: o.template, language: { code: o.language ?? "en", policy: "deterministic" }, ...(o.namespace ? { namespace: o.namespace } : {}),
            to_and_components: [{ to: [to.replace(/\D/g, "")], components: { body_1: { type: "text", value: code }, button_1: { subtype: "url", type: "text", value: code } } }] } },
        }),
        signal: AbortSignal.timeout(10_000),
      });
      // The body may echo the number: keep only the status in errors.
      const body = (await res.json().catch(() => null)) as { hasError?: boolean; status?: string } | null;
      if (!res.ok || body?.hasError || body?.status === "fail") throw new Error(`MSG91 WhatsApp refused the message (HTTP ${res.status})`);
    },
  };
}

export function whatsappFromEnv(env: NodeJS.ProcessEnv = process.env): WhatsAppSender | null {
  const apiKey = (env.KUBER_MSG91_API_KEY ?? env.MSG91_API_KEY)?.trim(), number = env.KUBER_MSG91_WA_NUMBER?.replace(/\D/g, ""), template = env.KUBER_MSG91_WA_TEMPLATE?.trim();
  if (!apiKey || !number || !template) return null;
  return msg91WhatsApp({ apiKey, number, template, language: env.KUBER_MSG91_WA_LANGUAGE?.trim() || "en", ...(env.KUBER_MSG91_WA_NAMESPACE?.trim() ? { namespace: env.KUBER_MSG91_WA_NAMESPACE.trim() } : {}) });
}
