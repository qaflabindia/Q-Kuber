/// <reference types="vite/client" />

/** Packs are discovered from data files; adding a pack needs no renderer or picker changes. */
export type IconAsset = { path: string; src?: never } | { src: string; path?: never };
export type IconPack = { id: string; name: string; description: string; icons: Record<string, IconAsset> };
const modules = import.meta.glob<IconPack>("./icon-packs/*.json", { eager: true, import: "default" });
export const ICON_PACKS = Object.values(modules).sort((a, b) => a.name.localeCompare(b.name));
export const DEFAULT_ICON_PACK = "outline";
export const ICON_STORAGE_KEY = "kuber:icon-theme";
export const isIconPack = (id: unknown): id is string => typeof id === "string" && ICON_PACKS.some((pack) => pack.id === id);
export function iconAsset(name: string, packId: string): IconAsset {
  const fallback = ICON_PACKS.find((pack) => pack.id === DEFAULT_ICON_PACK)!;
  const pack = ICON_PACKS.find((pack) => pack.id === packId) ?? fallback;
  return pack.icons[name] ?? fallback.icons[name] ?? fallback.icons.help!;
}
