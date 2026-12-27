/**
 * Tables that fit their space stay tables; a table wider than its space becomes one card per row (the
 * `stacked` class in styles/fluid.css), so on a phone every column is visible without scrolling sideways.
 * Each cell is labelled from its column heading (data-label), respecting colspans. Re-checked when the
 * container is resized or the page changes, so a table turns back into a table on a wider screen.
 * A table can opt out with data-keep-table (it then scrolls inside its own container).
 */
const STACKED = "stacked";

function label(table: HTMLTableElement) {
  const head = table.tHead?.rows[table.tHead.rows.length - 1];
  if (!head) return;
  const names: string[] = [];
  for (const th of Array.from(head.cells)) for (let i = 0; i < (th.colSpan || 1); i++) names.push((th.textContent ?? "").trim().replace(/\s+/g, " "));
  for (const body of [...Array.from(table.tBodies), ...(table.tFoot ? [table.tFoot] : [])]) {
    for (const row of Array.from(body.rows)) {
      let col = 0;
      for (const cell of Array.from(row.cells)) {
        if (cell.colSpan > 1) cell.removeAttribute("data-label");
        else if (!cell.hasAttribute("data-label") || cell.dataset.fitLabel === "1") { cell.dataset.label = names[col] ?? ""; cell.dataset.fitLabel = "1"; }
        col += cell.colSpan || 1;
      }
    }
  }
}

/** Space the table may use: its nearest block ancestor's content width. */
function room(table: HTMLTableElement) {
  let box = table.parentElement;
  while (box && getComputedStyle(box).display === "contents") box = box.parentElement;
  if (!box) return window.innerWidth;
  const s = getComputedStyle(box);
  return box.clientWidth - parseFloat(s.paddingLeft) - parseFloat(s.paddingRight);
}

function fit(table: HTMLTableElement) {
  if (table.hasAttribute("data-keep-table") || table.closest("[data-keep-table]") || table.offsetParent === null) return;
  label(table);
  const was = table.classList.contains(STACKED);
  if (was) table.classList.remove(STACKED);
  const tooWide = table.scrollWidth > room(table) + 1 || table.getBoundingClientRect().right > window.innerWidth + 1;
  table.classList.toggle(STACKED, tooWide);
}

/** Start fitting every table under `root`; returns a stop function. */
export function fitTables(root: HTMLElement): () => void {
  let queued = false;
  const run = () => {
    queued = false;
    for (const t of Array.from(root.querySelectorAll("table"))) fit(t);
  };
  const schedule = () => { if (!queued) { queued = true; requestAnimationFrame(run); } };
  const resize = new ResizeObserver(schedule);
  resize.observe(root);
  const changes = new MutationObserver((records) => {
    // Our own class and label changes do not trigger another pass.
    if (records.some((r) => r.type === "childList" || (r.type === "attributes" && r.attributeName !== "class" && r.attributeName !== "data-label" && r.attributeName !== "data-fit-label"))) schedule();
  });
  changes.observe(root, { childList: true, subtree: true, characterData: true });
  window.addEventListener("orientationchange", schedule);
  schedule();
  return () => { resize.disconnect(); changes.disconnect(); window.removeEventListener("orientationchange", schedule); };
}
