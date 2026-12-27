<script lang="ts">
  import { useT } from "$lib/i18n";
  const tx = useT();
  import { tick } from "svelte";
  import { guide, markSeen, setAuto } from "$lib/tour.svelte";
  import { resolveFirst } from "$lib/dom-target";

  // The first-visit tour of a page: the element a step is about is lit (the element itself) and a card says what it is.
  // A step whose target is not on screen (a control this role does not see, a drawer that is closed,
  // an empty page) is a centred card. Esc or "Skip" ends it and counts as seen, so it never nags.
  let { who }: { who: string } = $props();

  const active = $derived(guide.active);
  const step = $derived(active ? active.steps[active.index]! : null);
  const last = $derived(active ? active.index === active.steps.length - 1 : false);

  let rect = $state<{ top: number; left: number; width: number; height: number } | null>(null);
  let card: HTMLDivElement | undefined = $state();
  let cardH = $state(220);
  let vw = $state(1200), vh = $state(800);
  let opener: Element | null = null;
  let raf = 0;

  const PAD = 6, GAP = 12;

  function measure() {
    if (!step) return;
    vw = window.innerWidth; vh = window.innerHeight;
    const el = resolveFirst(step.target);
    if (!el) { rect = null; return; }
    const r = el.getBoundingClientRect();
    if (r.bottom <= 0 || r.top >= vh) { rect = null; return; }       // scrolled out of sight: a centred card, not a sliver
    // Clamp to the viewport so a target taller than the screen (the whole menu, a long table) still reads as a spotlight.
    const top = Math.max(r.top - PAD, 4), left = Math.max(r.left - PAD, 4);
    rect = { top, left, width: Math.min(r.right + PAD, vw - 4) - left, height: Math.min(r.bottom + PAD, vh - 4) - top };
  }
  const schedule = () => { cancelAnimationFrame(raf); raf = requestAnimationFrame(measure); };

  // Bring the target into view (instantly: a smooth scroll is still moving when it is measured),
  // then follow it frame by frame while the page settles, and on every scroll or resize after.
  $effect(() => {
    if (!active || !step) return;
    void active.index;
    const el = resolveFirst(step.target);
    if (el) {
      const r = el.getBoundingClientRect(), tall = r.height > window.innerHeight * 0.7;
      if (!tall && (r.top < 80 || r.bottom > window.innerHeight - 80)) el.scrollIntoView({ block: "center", behavior: "instant" });
      else if (tall && (r.top > window.innerHeight * 0.5 || r.bottom < 0)) el.scrollIntoView({ block: "start", behavior: "instant" });
    }
    // The highlight is on the element itself (data-tour-active, styled in app.css), so it is that
    // object that is lit and it stays lit wherever the page moves it. A static element is lifted
    // above the dimming layer with position: relative (data-tour-lift); a positioned one already can be.
    let marked: HTMLElement | null = el;
    if (marked) {
      if (getComputedStyle(marked).position === "static") marked.setAttribute("data-tour-lift", "");
      marked.setAttribute("data-tour-active", "");
    }
    const until = performance.now() + 800;
    let frame = 0;
    const follow = () => { measure(); if (performance.now() < until) frame = requestAnimationFrame(follow); };
    follow();
    window.addEventListener("resize", schedule);
    window.addEventListener("scroll", schedule, true);
    return () => {
      cancelAnimationFrame(frame); cancelAnimationFrame(raf); window.removeEventListener("resize", schedule); window.removeEventListener("scroll", schedule, true);
      marked?.removeAttribute("data-tour-active"); marked?.removeAttribute("data-tour-lift"); marked = null;
    };
  });

  // Focus moves into the card and comes back to where it was.
  $effect(() => {
    if (active) { opener ??= document.activeElement; tick().then(() => card?.querySelector<HTMLElement>("[data-primary]")?.focus()); }
    else if (opener) { (opener as HTMLElement).focus?.(); opener = null; }
  });
  $effect(() => { if (card) cardH = card.offsetHeight; });

  function finish() {
    if (!active) return;
    markSeen(who, active.guide.id);
    guide.active = null;
  }
  const next = () => { if (!active) return; if (last) finish(); else active.index++; };
  const back = () => { if (active && active.index > 0) active.index--; };
  function stopAuto() { setAuto(false); finish(); }

  function onKey(e: KeyboardEvent) {
    if (!active) return;
    if (e.key === "Escape") { e.preventDefault(); finish(); }
    else if (e.key === "ArrowRight") { e.preventDefault(); next(); }
    else if (e.key === "ArrowLeft") { e.preventDefault(); back(); }
    else if (e.key === "Tab" && card) {                     // keep focus inside the dialog
      const f = [...card.querySelectorAll<HTMLElement>("button")];
      if (!f.length) return;
      const first = f[0]!, lastEl = f[f.length - 1]!;
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); lastEl.focus(); }
      else if (!e.shiftKey && document.activeElement === lastEl) { e.preventDefault(); first.focus(); }
    }
  }

  const W = $derived(Math.min(380, vw - 24));
  const pos = $derived.by(() => {
    if (!rect) return { top: Math.max((vh - cardH) / 2, 12), left: (vw - W) / 2 };
    const clampX = (x: number) => Math.min(Math.max(x, 12), vw - W - 12);
    if (vh - (rect.top + rect.height) - GAP >= cardH + 8) return { top: rect.top + rect.height + GAP, left: clampX(rect.left) };
    if (rect.top - GAP >= cardH + 8) return { top: rect.top - GAP - cardH, left: clampX(rect.left) };
    if (vw - (rect.left + rect.width) - GAP >= W + 12) return { top: Math.min(Math.max(rect.top, 12), vh - cardH - 12), left: rect.left + rect.width + GAP };
    return { top: vh - cardH - 16, left: (vw - W) / 2 };
  });
</script>

<svelte:window onkeydown={onKey} />

{#if active && step}
  <div class="tour" role="presentation">
    <div class="dim"></div>
    <div class="card" bind:this={card} role="dialog" aria-modal="true" aria-labelledby="tour-title" aria-describedby="tour-body"
      style="top:{pos.top}px;left:{pos.left}px;width:{W}px">
      <div class="meta">
        <span class="eyebrow">{active.guide.title}</span>
        <span class="count" aria-label="Step {active.index + 1} of {active.steps.length}">{active.index + 1} / {active.steps.length}</span>
      </div>
      <h2 id="tour-title">{step.title}</h2>
      <p id="tour-body">{step.body}</p>
      <div class="dots" aria-hidden="true">
        {#each active.steps as _, i}<span class:on={i === active.index} class:done={i < active.index}></span>{/each}
      </div>
      <div class="actions">
        <button type="button" class="link" onclick={finish}>{last ? "Close" : "Skip tour"}</button>
        <span class="grow"></span>
        {#if active.index > 0}<button type="button" class="btn quiet sm" onclick={back}>{tx("Back")}</button>{/if}
        <button type="button" class="btn sm" data-primary onclick={next}>{last ? "Done" : "Next"}</button>
      </div>
      {#if active.index === 0}
        <button type="button" class="link small" onclick={stopAuto}>{tx("Don't start tours automatically")}</button>
      {/if}
    </div>
  </div>
{/if}

<style>
  /* Two fixed layers around the page: the dimming (below the lit element, which app.css lifts to 91) and the card above it. */
  .tour { display: contents; }
  .dim { position: fixed; inset: 0; z-index: 90; background: rgb(var(--scrim-rgb) / 0.6); }
  .card { position: fixed; z-index: 92; max-width: calc(100vw - 24px); padding: 18px 18px 14px; border-radius: var(--r-lg); background: var(--ink-1);
    border: 1px solid rgb(var(--brass-rgb) / 0.4); box-shadow: 0 24px 60px -12px rgb(var(--shadow-rgb) / 0.8); transition: top .22s var(--ease), left .22s var(--ease); }
  .meta { display: flex; justify-content: space-between; align-items: baseline; gap: 10px; }
  .eyebrow { font-size: 10.5px; letter-spacing: .14em; text-transform: uppercase; color: var(--brass); font-weight: 600; }
  .count { font-size: 11.5px; color: var(--text-3); font-variant-numeric: tabular-nums; }
  h2 { font-size: 22px; margin: 6px 0 6px; }
  p { margin: 0; color: var(--text-2); font-size: 14px; line-height: 1.55; }
  .dots { display: flex; gap: 5px; margin: 14px 0 12px; }
  .dots span { width: 6px; height: 6px; border-radius: 50%; background: var(--ink-3); }
  .dots span.done { background: var(--brass-wash); outline: 1px solid rgb(var(--brass-rgb) / .35); }
  .dots span.on { background: var(--brass); width: 18px; border-radius: 3px; }
  .actions { display: flex; align-items: center; gap: 8px; }
  .grow { flex: 1; }
  .link { background: none; border: 0; padding: 4px 2px; color: var(--text-3); font: 500 13px var(--sans); cursor: pointer; text-decoration: underline; text-underline-offset: 3px; }
  .link:hover { color: var(--text); }
  .link.small { display: block; margin-top: 10px; font-size: 11.5px; }
  @media (prefers-reduced-motion: reduce) { .card { transition: none; } }
</style>
