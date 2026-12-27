<script lang="ts">
  import { guide } from "$lib/tour.svelte";
  import { guideFor } from "$lib/guidance";
  import { resolveAll } from "$lib/dom-target";

  // Screen tips: any element with data-tip shows its text on hover or keyboard focus. The tips of
  // each page come from lib/guidance.ts and are put on the page's elements as it renders (a control
  // that already has a title or its own tip keeps it). One tooltip serves the whole app.
  let { path }: { path: string } = $props();

  let text = $state(""), shown = $state(false);
  let pos = $state({ top: 0, left: 0, below: true });
  let tipEl: HTMLDivElement | undefined = $state();
  let current: HTMLElement | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function apply() {
    const g = guideFor(path);
    if (!g) return;
    for (const rule of g.tips) for (const el of resolveAll(rule.target)) {
      if (!el.dataset.tip && !el.getAttribute("title")) el.dataset.tip = rule.tip;
    }
  }

  // Tips go on once the page has rendered, and again as its content arrives or changes.
  $effect(() => {
    void path;
    const t = setTimeout(apply, 250);
    let debounce: ReturnType<typeof setTimeout> | undefined;
    const mo = new MutationObserver(() => { clearTimeout(debounce); debounce = setTimeout(apply, 250); });
    const main = document.querySelector("main") ?? document.body;
    mo.observe(main, { childList: true, subtree: true });
    return () => { clearTimeout(t); clearTimeout(debounce); mo.disconnect(); };
  });

  function hide() {
    clearTimeout(timer);
    shown = false;
    current?.removeAttribute("aria-describedby");
    current = null;
  }

  function show(el: HTMLElement) {
    const t = el.dataset.tip;
    if (!t || !guide.tips || guide.active) return;
    current = el; text = t; shown = true;
    el.setAttribute("aria-describedby", "kuber-tip");
    requestAnimationFrame(() => {
      if (current !== el || !tipEl) return;
      const r = el.getBoundingClientRect(), w = tipEl.offsetWidth, h = tipEl.offsetHeight;
      const below = r.bottom + 10 + h < window.innerHeight || r.top - 10 - h < 0;
      pos = { below, top: below ? r.bottom + 8 : r.top - 8 - h,
        left: Math.min(Math.max(r.left + r.width / 2 - w / 2, 8), window.innerWidth - w - 8) };
    });
  }

  const owner = (t: EventTarget | null) => (t instanceof Element ? (t.closest("[data-tip]") as HTMLElement | null) : null);
  function onOver(e: Event) { const el = owner(e.target); if (!el || el === current) return; hide(); timer = setTimeout(() => show(el), 350); }
  function onOut(e: Event) { const el = owner(e.target); if (el && el === (e as MouseEvent).relatedTarget) return; if (el) hide(); else clearTimeout(timer); }
  function onFocus(e: Event) { const el = owner(e.target); if (el) { hide(); show(el); } }
  function onKey(e: KeyboardEvent) { if (e.key === "Escape" && shown) hide(); }
</script>

<svelte:document onmouseover={onOver} onmouseout={onOut} onfocusin={onFocus} onfocusout={hide} onkeydown={onKey} onscrollcapture={hide} onpointerdown={hide} />

<div id="kuber-tip" role="tooltip" class="tip" class:shown class:above={!pos.below} bind:this={tipEl}
  style="top:{pos.top}px;left:{pos.left}px">{text}</div>

<style>
  .tip { position: fixed; z-index: 85; max-width: 260px; padding: 7px 10px; border-radius: 8px; pointer-events: none;
    background: var(--ink-3); color: var(--text); border: 1px solid var(--line); font: 500 12.5px/1.4 var(--sans);
    box-shadow: 0 10px 28px -8px rgb(var(--shadow-rgb) / .7); opacity: 0; transform: translateY(2px); visibility: hidden;
    transition: opacity .12s var(--ease), transform .12s var(--ease), visibility .12s; }
  .tip.shown { opacity: 1; transform: none; visibility: visible; }
  @media (prefers-reduced-motion: reduce) { .tip { transition: none; } }
</style>
