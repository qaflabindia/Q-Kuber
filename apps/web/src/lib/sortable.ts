/**
 * Drag and drop with pointer events, so it works with a mouse, a finger and a pen (HTML drag and drop does
 * not work on touch screens).
 *
 * Markup: a list carries data-drag-list="<list id>" data-drag-group="<group>", and each of its direct children
 * that can be dragged carries data-drag-id="<item id>". Call startDrag from the handle's pointerdown. While the
 * pointer moves over a list of the same group, move(list, index) is called with the index the item would take
 * among that list's other items, so the caller reorders its own state and the page follows.
 */
export interface DragOptions {
  group: string;
  id: string;
  move: (list: string, index: number) => void;
  /** Escape, or the system taking the pointer away: put things back. */
  cancel: () => void;
}

const THRESHOLD = 5, EDGE = 72;

export function startDrag(down: PointerEvent, options: DragOptions) {
  if (down.button !== 0) return;
  const handle = down.currentTarget as HTMLElement;
  const item = handle.closest<HTMLElement>("[data-drag-id]");
  if (!item) return;
  let ghost: HTMLElement | null = null, source = item, x = down.clientX, y = down.clientY, frame = 0, dx = 0, dy = 0;

  const list = (id: string) => document.querySelector<HTMLElement>(`[data-drag-group="${options.group}"][data-drag-list="${id}"]`);
  const find = () => document.querySelector<HTMLElement>(`[data-drag-group="${options.group}"] > [data-drag-id="${CSS.escape(options.id)}"]`);

  function lift() {
    const box = item!.getBoundingClientRect();
    dx = x - box.left; dy = y - box.top;
    ghost = item!.cloneNode(true) as HTMLElement;
    ghost.removeAttribute("data-drag-id");
    ghost.setAttribute("aria-hidden", "true");
    ghost.classList.add("drag-ghost");
    Object.assign(ghost.style, { position: "fixed", left: "0", top: "0", margin: "0", width: box.width + "px", height: box.height + "px", pointerEvents: "none", zIndex: "95" });
    document.body.append(ghost);
    source.classList.add("drag-source");
    document.body.classList.add("dragging");
    frame = requestAnimationFrame(scroll);
  }

  function place() {
    if (!ghost) return;
    ghost.style.transform = `translate(${x - dx}px, ${y - dy}px)`;
    const current = find();
    if (current && current !== source) { source.classList.remove("drag-source"); source = current; }
    source.classList.add("drag-source");
    const under = document.elementFromPoint(x, y);
    const target = under?.closest<HTMLElement>(`[data-drag-list][data-drag-group="${options.group}"]`);
    if (!target) return;
    const items = [...target.querySelectorAll<HTMLElement>(":scope > [data-drag-id]")];
    const others = items.filter((e) => e.dataset.dragId !== options.id);
    const over = others.find((e) => e.contains(under));
    let index = others.length;
    if (over) {
      if (over.getAnimations().length) return; // still sliding into place: its position is not yet meaningful
      const r = over.getBoundingClientRect();
      // A wide row is split top and bottom; a chip in a flowing line, left and right.
      const after = r.width > target.getBoundingClientRect().width * 0.6 ? y > r.top + r.height / 2 : x > r.left + r.width / 2;
      index = others.indexOf(over) + (after ? 1 : 0);
    } else {
      if (items.some((e) => e.contains(under))) return; // over itself
      // In a gap between items nothing changes; only the space after the last one means "put it at the end".
      const last = others.at(-1)?.getBoundingClientRect();
      if (last && !(y > last.bottom || (y >= last.top && x > last.right))) return;
    }
    const at = [...target.children].indexOf(source);
    if (target === list(target.dataset.dragList!) && at === index) return;
    options.move(target.dataset.dragList!, index);
  }

  function scroll() {
    const speed = y < EDGE ? (y - EDGE) / 5 : y > innerHeight - EDGE ? (y - innerHeight + EDGE) / 5 : 0;
    if (speed) { window.scrollBy(0, speed); place(); }
    frame = requestAnimationFrame(scroll);
  }

  function moveTo(e: PointerEvent) {
    if (e.pointerId !== down.pointerId) return;
    x = e.clientX; y = e.clientY;
    if (!ghost) {
      if (Math.hypot(x - down.clientX, y - down.clientY) < THRESHOLD) return;
      lift();
    }
    e.preventDefault();
    place();
  }

  function end(cancelled: boolean) {
    cancelAnimationFrame(frame);
    removeEventListener("pointermove", moveTo);
    removeEventListener("pointerup", up);
    removeEventListener("pointercancel", abort);
    removeEventListener("keydown", key, true);
    if (!ghost) return;
    ghost.remove();
    source.classList.remove("drag-source");
    find()?.classList.remove("drag-source");
    document.body.classList.remove("dragging");
    if (cancelled) options.cancel();
    // The press that ended a drag is not also a click on whatever the handle does.
    else { const stop = (e: Event) => { e.stopPropagation(); e.preventDefault(); }; addEventListener("click", stop, { capture: true, once: true }); setTimeout(() => removeEventListener("click", stop, true)); }
  }
  const up = (e: PointerEvent) => { if (e.pointerId === down.pointerId) end(false); };
  const abort = (e: PointerEvent) => { if (e.pointerId === down.pointerId) end(true); };
  const key = (e: KeyboardEvent) => { if (e.key === "Escape") { e.preventDefault(); end(true); } };

  down.preventDefault();
  handle.focus({ preventScroll: true });
  addEventListener("pointermove", moveTo, { passive: false });
  addEventListener("pointerup", up);
  addEventListener("pointercancel", abort);
  addEventListener("keydown", key, true);
}

/** A copy of `items` with `id` placed at `index` among the others. */
export function placed<T>(items: readonly T[], id: T, index: number): T[] {
  const next = items.filter((x) => x !== id);
  next.splice(Math.max(0, Math.min(index, next.length)), 0, id);
  return next;
}
