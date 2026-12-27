import { EngineError } from "./contracts.ts";
import { modelGenerator } from "./model.ts";
import type { Complete } from "./model.ts";
import type { Ports } from "./ports.ts";

export class ProviderError extends Error {
  status: number;
  constructor(status: number) { super(`Provider HTTP ${status}`); this.status = status; }
}
export interface ModelProvider { model: string; complete: Complete }
/** Retry transport failures only; candidate parsing and evaluation remain authoritative. */
export function providerGenerator(primary: ModelProvider, fallback: ModelProvider, specification: string): Ports["generator"] {
  const p = modelGenerator(primary.complete, primary.model, specification);
  const f = modelGenerator(fallback.complete, fallback.model, specification);
  return { async propose(context, ...args) {
    try { return await p.propose(context, ...args); }
    catch (error) {
      if (context.signal.aborted) throw error;
      if (!(error instanceof ProviderError) || !([401, 403, 408, 429].includes(error.status) || error.status >= 500)) throw error;
      return f.propose(context, ...args);
    }
  } };
}

/** Official endpoints only. Credentials remain in the host environment, outside candidate files. */
export function apiProvider(vendor: "openai" | "anthropic", model: string, key: string, transport: typeof fetch = fetch): ModelProvider {
  if (!key) throw new EngineError("PROVIDER_NOT_CONFIGURED", vendor);
  return { model: `${vendor}/${model}`, async complete(request) {
    const openai = vendor === "openai";
    let response: Response;
    try {
      response = await transport(openai ? "https://api.openai.com/v1/chat/completions" : "https://api.anthropic.com/v1/messages", {
        method: "POST", signal: AbortSignal.any([request.signal, AbortSignal.timeout(20_000)]),
        headers: openai ? { "Content-Type": "application/json", Authorization: `Bearer ${key}` } :
          { "Content-Type": "application/json", "x-api-key": key, "anthropic-version": "2023-06-01" },
        body: JSON.stringify(openai ? {
          model, temperature: 0, max_tokens: 4096, response_format: { type: "json_object" },
          messages: [{ role: "system", content: request.system }, { role: "user", content: request.input }],
        } : { model, temperature: 0, max_tokens: 4096, system: request.system,
          messages: [{ role: "user", content: request.input }] }),
      });
    } catch (error) {
      if (request.signal.aborted) throw error;
      throw new ProviderError(503);
    }
    if (!response.ok) throw new ProviderError(response.status);
    const data = await response.json() as { choices?: { message?: { content?: string } }[]; content?: { type: string; text?: string }[] };
    const text = openai ? data.choices?.[0]?.message?.content : data.content?.filter(x => x.type === "text").map(x => x.text ?? "").join("");
    if (!text) throw new EngineError("INVALID_CANDIDATE", "provider returned no text");
    return text;
  } };
}
