import type { SavedTurn } from "./saved-turn.ts";

type Scope = { tenant: string; principal: string; book: string | null; issuedAt?: number };
export function chatScope(s?: Scope | null) {
  return [s?.tenant, s?.principal, s?.book, s?.issuedAt].map(v => encodeURIComponent(String(v ?? ""))).join(":");
}
export function readSession(key: string): string | null {
  try { return sessionStorage.getItem(key); } catch { return null; }
}
export function writeSession(key: string, value: string) {
  try { sessionStorage.setItem(key, value); } catch { /* ephemeral chat when storage is unavailable */ }
}
export const threadId = (id:unknown): id is string =>
  typeof id === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id);

export async function readThread(id:string, book:string, signal?:AbortSignal): Promise<SavedTurn[] | null> {
  if (!threadId(id) || !book) return null;
  const res = await fetch("/threads/" + id, { cache:"no-store", signal } as RequestInit);
  if (res.status === 404 || res.status === 403) return null;
  if (!res.ok) throw Error("Could not load conversation");
  const body = await res.json() as { id?: string; book?: string; items?: SavedTurn[] };
  if (body.id !== id || body.book !== book || !Array.isArray(body.items)) return null;
  return body.items;
}

type Position = { id:string; collapsed:boolean; top:number; saved:boolean };
type Dock = { main:string; y:number; top:number; sides:Position[]; open:string | null };
const pixels = (v:unknown) => typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0;

// Whitelist metadata on both sides of storage. No questions, titles, replies or plan data.
export function dockState(input:unknown, main:string): Dock {
  const raw = (input ?? {}) as Partial<Dock>;
  const seen = new Set([main]);
  const sides: Position[] = [];
  for(const c of Array.isArray(raw.sides) ? raw.sides : []) {
    if (!threadId(c?.id) || seen.has(c.id)) continue;
    seen.add(c.id);
    sides.push({ id:c.id, collapsed:c.collapsed===true, top:pixels(c.top), saved:c.saved===true });
  }
  const open = raw.open==="threads" || sides.some(c=>c.id===raw.open) ? raw.open! : null;
  return { main, y:raw.main===main ? pixels(raw.y) : 0, top:pixels(raw.top), sides, open };
}
export function loadDock(key:string, main:string) {
  try { return dockState(JSON.parse(readSession(key) ?? "null"),main); }
  catch { return dockState(null,main); }
}
