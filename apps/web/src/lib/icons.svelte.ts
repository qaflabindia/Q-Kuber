import { DEFAULT_ICON_PACK, ICON_STORAGE_KEY, isIconPack } from "./icons";
export const iconTheme = $state({ id: DEFAULT_ICON_PACK, saved: true });
function readStored() {
  try { const id = localStorage.getItem(ICON_STORAGE_KEY); return isIconPack(id) ? id : DEFAULT_ICON_PACK; }
  catch { return DEFAULT_ICON_PACK; }
}
export function initIconTheme() {
  iconTheme.id = readStored();
  const sync = (event: StorageEvent) => { if (event.key === ICON_STORAGE_KEY || event.key === null) iconTheme.id = readStored(); };
  window.addEventListener("storage", sync);
  return () => window.removeEventListener("storage", sync);
}
export function chooseIconTheme(id: string) {
  if (!isIconPack(id)) return;
  iconTheme.id = id;
  try { localStorage.setItem(ICON_STORAGE_KEY, id); iconTheme.saved = true; }
  catch { iconTheme.saved = false; }
}
