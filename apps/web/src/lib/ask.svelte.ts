/**
 * A question typed in the command palette, handed to the Canvas in memory (not in the URL, so a
 * financial question never lands in browser history, logs or a Referer header). The Canvas takes it
 * once and submits it as if typed there.
 */
export const pendingAsk = $state({ text: "" });

export function takePendingAsk(): string {
  const t = pendingAsk.text;
  pendingAsk.text = "";
  return t;
}

/**
 * The Canvas conversation handed to the expanded agent window, so expanding moves the one chat
 * rather than starting a second. Kept in memory like pendingAsk: the pop-out reads it from its
 * opener (same origin) and a same-tab fallback reads it from this module; it never touches storage.
 */
export type Handoff = {
  scope?:string;
  project?:string;
  /** AGT-25: the saved conversation both windows continue. */
  conversationId?:string;
  turns: { taskId?:string;taskStatus?:string;question: string; reply: string; cards: import("$lib/server/api").Plan[]; suggestions?: string[]; engine?: string; source?: string[]; period?: { from: string; to: string; postingDate: string }; error?: boolean }[];
  draft: string;
  mode: string;
};
const HANDOFF = "__kuberAgentHandoff";

export function handOff(h: Handoff) {
  const handoff = JSON.parse(JSON.stringify(h)) as Handoff;
  (window as unknown as Record<string, unknown>)[HANDOFF] = handoff;
}

export function takeHandoff(): Handoff | null {
  let h = (window as unknown as Record<string, unknown>)[HANDOFF] as Handoff | null;
  if (!h) {
    try {
      const opener = window.opener as Record<string, unknown> | null;
      if (opener?.[HANDOFF]) { h = JSON.parse(JSON.stringify(opener[HANDOFF])) as Handoff; opener[HANDOFF] = null; }
    } catch { /* an opener from another origin is unreadable: start empty */ }
  } else (window as unknown as Record<string, unknown>)[HANDOFF] = null;
  return h;
}
