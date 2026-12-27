/**
 * Renders the in-product guidance (apps/web/src/lib/guidance.ts) as one self-contained, interactive
 * HTML file: pnpm help:build  ->  docs/Kuber-Help-Centre.html. Works offline and without JavaScript
 * (sections are <details>); JavaScript adds search, expand/collapse, the getting-started checklist and the
 * Match system / Day / Night appearance choice (same palettes as the app).
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { routineCases, routineGroups, financePipeline } from "../apps/web/src/lib/finance-routines.ts";
import { CONCEPTS, FAQ, GLOSSARY, GROUPS, GUIDES, SHELL_STEPS, SHORTCUTS, tourSteps } from "../apps/web/src/lib/guidance.ts";

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

const CHECK = [
  ["Sign in with a passkey", "Your device is your key. Add a second passkey from Members & access so one lost device never locks you out."],
  ["Take the tour of the Canvas", "Two minutes: the menu, ⌘K, the ledger check and how plans work."],
  ["Import a bank statement", "Q-Kuber reads each line, skips duplicates and proves the totals."],
  ["Review the drafts it made", "Approve or correct. Each correction teaches Q-Kuber a rule."],
  ["Open the balance sheet", "Every figure drills down to the entries behind it."],
  ["Ask Q-Kuber a question", "Chat prepares plans; a person approves them."],
];

const pages = GROUPS.map((g) => {
  const gs = GUIDES.filter((x) => x.group === g);
  if (!gs.length) return "";
  return `<h3 class="grp">${esc(g)}</h3>` + gs.map((p) => `
  <details class="acc" id="page-${p.id}" data-search="${esc([p.title, p.summary, p.who, ...p.steps.map((s) => s.title + " " + s.body), ...p.tasks.map((t) => t.q + " " + t.a)].join(" ").toLowerCase())}">
    <summary><span class="name">${esc(p.title)}</span><span class="sum">${esc(p.summary)}</span></summary>
    <div class="body">
      <p class="who"><strong>Who:</strong> ${esc(p.who)}</p>
      <h4>What you will see</h4>
      <ol>${tourSteps(p).map((s) => `<li><strong>${esc(s.title)}.</strong> ${esc(s.body)}</li>`).join("")}</ol>
      ${p.tasks.length ? `<h4>Common questions</h4><dl>${p.tasks.map((t) => `<dt>${esc(t.q)}</dt><dd>${esc(t.a)}</dd>`).join("")}</dl>` : ""}
    </div>
  </details>`).join("");
}).join("");

function prompt(id: string, title: string, text: string) {
  return `<h4>${esc(title)}</h4><p class="prompt" id="${esc(id)}">${esc(text)}</p>
    <button type="button" class="link" data-copy="${esc(id)}" hidden>Copy prompt</button> <span role="status"></span>`;
}
const routines = routineGroups.map((name, i) => {
  const cases = routineCases.filter((c) => c.group === name);
  return `<div class="module"><h3 class="grp">${String(i + 1).padStart(2, "0")} · ${esc(name)}</h3>` + cases.map((c) => {
    const tag = c.primitive + (c.priority ? " · Priority " + c.priority : "");
    const search = [c.id, name, c.what, tag, c.who, c.why, c.where, c.when, c.how, c.question, c.boundary,
      ...c.input, ...c.process, c.output, c.example, c.recovery, c.proof].join(" ").toLowerCase();
    return `<details class="acc" id="routine-${esc(c.id)}" data-search="${esc(search)}">
      <summary><span class="name">${esc(c.id)} · ${esc(c.what)}</span><span class="sum">${esc(tag)}</span></summary>
      <div class="body">
        ${prompt(c.id + "-example", "Example prompt", c.question)}
        <h4>Expected output</h4><p>${esc(c.output)}</p><p>${esc(c.example)}</p>
        ${prompt(c.id + "-exception", "Exception prompt", c.boundary)}
        <h4>Expected recovery</h4><p>${esc(c.recovery)}</p>
        <h4>Evidence to retain</h4><p>${esc(c.proof)}</p>
        <dl>${[["Who",c.who],["Why",c.why],["Where",c.where],["When",c.when],["How",c.how],["Input",c.input.join(" · ")]]
          .map(([key,value]) => `<dt>${key}</dt><dd>${esc(value!)}</dd>`).join("")}</dl>
        <h4>Process</h4><ol>${c.process.map((step) => `<li>${esc(step)}</li>`).join("")}</ol>
      </div></details>`;
  }).join("") + "</div>";
}).join("");

const html = `<!doctype html>
<html lang="en-IN" data-theme="dark">
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="dark light">
<title>Q-Kuber Help Centre</title>
<script>(function(){try{var p=localStorage.getItem("kuber:theme");if(p!=="light"&&p!=="dark"&&p!=="system")p="system";var t=p==="system"?(matchMedia("(prefers-color-scheme: light)").matches?"light":"dark"):p;document.documentElement.setAttribute("data-theme",t);document.documentElement.setAttribute("data-theme-pref",p)}catch(e){}})()</script>
<style>
:root,:root[data-theme=dark]{color-scheme:dark;--ink-0:#04060c;--ink-1:#080c16;--ink-2:#0b1120;--ink-3:#101829;--line:rgba(255,255,255,.09);--line-soft:rgba(255,255,255,.06);--text:#f3f1ec;--text-2:#9ea6b8;--text-3:#7a8294;--brass:#f0a93b;--brass-2:#f9d296;--brass-ink:#050505;--brass-rgb:240 169 59}
:root[data-theme=light]{color-scheme:light;--ink-0:#f4f2ed;--ink-1:#fbfaf7;--ink-2:#fff;--ink-3:#fff;--line:rgba(12,18,32,.12);--line-soft:rgba(12,18,32,.08);--text:#1a1a1f;--text-2:#5f5c56;--text-3:#76736c;--brass:#9a6410;--brass-2:#7d4f0a;--brass-ink:#fff;--brass-rgb:154 100 16}
*{box-sizing:border-box}html{scroll-behavior:smooth}body{margin:0;background:var(--ink-0);color:var(--text);font:15px/1.55 -apple-system,"Segoe UI",system-ui,sans-serif}
a{color:inherit}h1,h2,h3{font-family:Georgia,"Iowan Old Style",serif;font-weight:400;margin:0;letter-spacing:-.01em}h1{font-size:40px;line-height:1.1}h2{font-size:26px}h3{font-size:18px}
.wrap{max-width:1080px;margin:0 auto;padding:40px 24px 80px}.eyebrow{font-size:11px;letter-spacing:.14em;text-transform:uppercase;color:var(--brass);font-weight:600;margin:0 0 6px}
.top{display:flex;justify-content:space-between;gap:20px;align-items:flex-start;flex-wrap:wrap}.lede{color:var(--text-2);max-width:60ch;margin:10px 0 20px}
.seg{display:inline-flex;gap:2px;padding:4px;border-radius:999px;border:1px solid var(--line);background:var(--ink-1)}.seg button{min-height:34px;padding:0 14px;border-radius:999px;border:1px solid transparent;background:none;color:var(--text-2);font:500 12.5px inherit;cursor:pointer}
.seg button[aria-checked=true]{background:rgb(var(--brass-rgb)/.1);color:var(--brass-2);border-color:rgb(var(--brass-rgb)/.3)}
.search{display:flex;align-items:center;max-width:640px;border:1px solid var(--line);border-radius:16px;background:var(--ink-1);padding:0 14px}.search:focus-within{border-color:var(--brass)}
.search input{flex:1;border:0;background:none;color:var(--text);font:inherit;padding:14px 0;outline:0}
.layout{display:grid;grid-template-columns:180px 1fr;gap:40px;margin-top:34px;align-items:start}.toc{position:sticky;top:20px;display:grid;gap:2px}
.toc a{padding:7px 12px;border-radius:10px;color:var(--text-3);text-decoration:none;font-size:13.5px;border-left:2px solid transparent}.toc a:hover,.toc a.on{color:var(--text);background:var(--ink-2);border-left-color:var(--brass)}
section{scroll-margin-top:20px}section+section{margin-top:56px}.sub{color:var(--text-2);margin:6px 0 16px;font-size:14px}.row{display:flex;gap:14px;align-items:baseline}.row .grow{flex:1}
.link{background:none;border:0;color:var(--text-3);font:500 13px inherit;cursor:pointer;text-decoration:underline;text-underline-offset:3px}.link:hover{color:var(--text)}
.progress{height:6px;border-radius:3px;background:var(--ink-2);overflow:hidden;margin-bottom:16px}.progress span{display:block;height:100%;background:var(--brass);transition:width .3s}
.check{list-style:none;margin:0;padding:0;display:grid;gap:8px}.check li{padding:12px 14px;border:1px solid var(--line-soft);border-radius:10px;background:var(--ink-1)}.check li.done{opacity:.6}.check li.done .tx{text-decoration:line-through}
.check label{display:flex;gap:10px;align-items:center;font-weight:600;cursor:pointer}.check p{margin:4px 0 0 28px;color:var(--text-3);font-size:13px}input[type=checkbox]{accent-color:var(--brass);width:18px;height:18px}
.grp{margin:26px 0 8px;font:600 12px -apple-system,system-ui,sans-serif;letter-spacing:.12em;text-transform:uppercase;color:var(--text-3)}
.acc{border:1px solid var(--line-soft);border-radius:10px;background:var(--ink-1);margin-bottom:8px}.acc[open]{border-color:var(--line)}
.acc summary{list-style:none;cursor:pointer;padding:14px 16px;display:grid;gap:2px}.acc summary::-webkit-details-marker{display:none}.acc summary:hover .name{color:var(--brass-2)}
.name{font-weight:600}.sum{color:var(--text-3);font-size:13px}.body{padding:0 16px 16px;border-top:1px solid var(--line-soft)}
.body h4{margin:16px 0 6px;font:600 12px -apple-system,system-ui,sans-serif;letter-spacing:.1em;text-transform:uppercase;color:var(--text-3)}.who{margin:14px 0 0;color:var(--text-2)}
.body ol{margin:0;padding-left:20px;display:grid;gap:6px;color:var(--text-2);font-size:14px}.body ol strong{color:var(--text)}dl{margin:0}dt{font-weight:600;font-size:14px;margin-top:8px}dd{margin:0;color:var(--text-2);font-size:14px}
.concepts{display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));gap:12px}.concept{padding:16px;border:1px solid var(--line-soft);border-radius:10px;background:var(--ink-1)}.concept h3{margin-bottom:6px}.concept p{margin:0;color:var(--text-2);font-size:14px}.concept ul{margin:10px 0 0;padding-left:18px;color:var(--text-2);font-size:13.5px;display:grid;gap:4px}
.gl{display:grid;grid-template-columns:minmax(120px,200px) 1fr;gap:0 20px}.gl dt,.gl dd{padding:8px 0;border-top:1px solid var(--line-soft);margin:0}.gl dt{color:var(--brass-2)}
table{border-collapse:collapse}th,td{padding:8px 18px 8px 0;text-align:left;font-weight:400;border-top:1px solid var(--line-soft);font-size:14px}kbd{font:600 12px inherit;padding:3px 8px;border-radius:6px;border:1px solid var(--line);background:var(--ink-2);color:var(--brass-2)}
.prompt{white-space:pre-wrap;user-select:all;padding:12px;background:var(--ink-2);border-radius:10px;margin:6px 0}
.module{overflow-wrap:anywhere}.module button[hidden]{display:none}
.hidden{display:none!important}#none{color:var(--text-3);margin:14px 0}footer{margin-top:60px;color:var(--text-3);font-size:12.5px}
@media(max-width:860px){.layout{grid-template-columns:1fr;gap:20px}.toc{position:static;display:flex;flex-wrap:wrap;gap:6px}.gl{grid-template-columns:1fr}h1{font-size:32px}}
@media print{.seg,.search,.toc,.link{display:none}.acc .body{display:block}body{background:#fff;color:#000}}
</style>
</head>
<body><div class="wrap">
<header class="top"><div><p class="eyebrow">Q-Kuber</p><h1>Help centre</h1><p class="lede">Every page explained, the ideas behind them, and answers to common questions. Search, or browse.</p></div>
<div class="seg" role="radiogroup" aria-label="Appearance"><button role="radio" data-t="system">Match system</button><button role="radio" data-t="light">Day</button><button role="radio" data-t="dark">Night</button></div></header>
<div class="search" role="search"><input id="q" type="search" placeholder="Search: approve, reconcile, passkey, suspense…" aria-label="Search the help centre" autocomplete="off"></div>
<p id="none" class="hidden" role="status">Nothing matches. Try a shorter word.</p>
<div class="layout">
<nav class="toc" aria-label="Contents"><a href="#start">Getting started</a><a href="#routines">Finance test prompts</a><a href="#welcome">The first screens</a><a href="#pages">Every page</a><a href="#concepts">How Q-Kuber works</a><a href="#faq">Common questions</a><a href="#glossary">Glossary</a><a href="#keys">Shortcuts</a></nav>
<main>
<section id="start"><h2>Getting started</h2><p class="sub">Six steps from a new sign-in to a reviewed set of books. Ticks are saved in this browser.</p>
<div class="progress"><span id="bar" style="width:0"></span></div>
<ol class="check">${CHECK.map(([t, m], i) => `<li data-i="${i}" data-search="${esc((t + " " + m).toLowerCase())}"><label><input type="checkbox"><span class="tx">${i + 1}. ${esc(t)}</span></label><p>${esc(m)}</p></li>`).join("")}</ol></section>
<section id="routines"><h2>Finance test prompts</h2>
<p class="sub">${routineCases.length} tasks across ${routineGroups.length} finance modules · Acceptance pending</p>
<p>Copy each prompt into a separate test chat. Use synthetic INR examples only. Compare both replies with the expected results and save the evidence. Copying does not run a task.</p>
<p><strong>Acceptance stages</strong> · ${financePipeline.map(esc).join(" → ")}</p>
<details class="acc"><summary><span class="name">Ten priority tasks in order</span></summary>
<div class="body"><ol>${routineCases.filter(c => c.priority > 0).sort((a,b) => a.priority - b.priority)
  .map(c => `<li><a href="#routine-${esc(c.id)}">${esc(c.what)}</a></li>`).join("")}</ol></div></details>
${routines}</section>
<section id="welcome"><h2>The first screens</h2><p class="sub">What the guided tour shows on your first visit to the Canvas.</p>
<ol class="body" style="border:0;padding-left:20px">${SHELL_STEPS.map((s) => `<li><strong>${esc(s.title)}.</strong> ${esc(s.body)}</li>`).join("")}</ol></section>
<section id="pages"><div class="row"><h2>Every page</h2><span class="grow"></span><button class="link" id="open">Expand all</button><button class="link" id="close">Collapse all</button></div>
<p class="sub">Inside Q-Kuber, each page also plays a short tour on your first visit; replay it from “Tour this page” in the menu.</p>${pages}</section>
<section id="concepts"><h2>How Q-Kuber works</h2><div class="concepts">${CONCEPTS.map((c) => `<article class="concept" id="concept-${c.id}" data-search="${esc((c.title + " " + c.body + " " + (c.points ?? []).join(" ")).toLowerCase())}"><h3>${esc(c.title)}</h3><p>${esc(c.body)}</p>${c.points ? `<ul>${c.points.map((p) => `<li>${esc(p)}</li>`).join("")}</ul>` : ""}</article>`).join("")}</div></section>
<section id="faq"><h2>Common questions</h2>${FAQ.map((f, i) => `<details class="acc" id="faq-${i}" data-search="${esc((f.q + " " + f.a).toLowerCase())}"><summary><span class="name">${esc(f.q)}</span></summary><div class="body"><p>${esc(f.a)}</p></div></details>`).join("")}</section>
<section id="glossary"><h2>Glossary</h2><dl class="gl">${GLOSSARY.map((g) => `<dt data-search="${esc((g.term + " " + g.def).toLowerCase())}">${esc(g.term)}</dt><dd>${esc(g.def)}</dd>`).join("")}</dl></section>
<section id="keys"><h2>Shortcuts</h2><table><tbody>${SHORTCUTS.map((s) => `<tr><th scope="row"><kbd>${esc(s.keys)}</kbd></th><td>${esc(s.does)}</td></tr>`).join("")}</tbody></table></section>
</main></div>
<footer>Generated from the in-product guidance and the finance test catalogue. Nothing here grants authority: the system decides what each role may do.</footer></div>
<script>
(function(){
var $=function(s,r){return(r||document).querySelector(s)},$$=function(s,r){return[].slice.call((r||document).querySelectorAll(s))};
// Appearance: same key, values and palettes as the app (Match system / Day / Night).
function paint(p){var t=p==="system"?(matchMedia("(prefers-color-scheme: light)").matches?"light":"dark"):p;document.documentElement.setAttribute("data-theme",t);document.documentElement.setAttribute("data-theme-pref",p);$$(".seg button").forEach(function(b){b.setAttribute("aria-checked",String(b.dataset.t===p))})}
function pref(){try{var v=localStorage.getItem("kuber:theme");return v==="light"||v==="dark"?v:"system"}catch(e){return"system"}}
paint(pref());$$(".seg button").forEach(function(b){b.onclick=function(){try{localStorage.setItem("kuber:theme",b.dataset.t)}catch(e){}paint(b.dataset.t)}});
matchMedia("(prefers-color-scheme: light)").addEventListener("change",function(){if(pref()==="system")paint("system")});
// Checklist
var K="kuber.help.checklist",st={};try{st=JSON.parse(localStorage.getItem(K)||"{}")}catch(e){}
function draw(){var n=0;$$(".check li").forEach(function(li){var on=!!st[li.dataset.i];li.classList.toggle("done",on);$("input",li).checked=on;if(on)n++});$("#bar").style.width=(n/6*100)+"%"}
$$(".check input").forEach(function(c){c.onchange=function(){var i=c.closest("li").dataset.i;st[i]=c.checked;try{localStorage.setItem(K,JSON.stringify(st))}catch(e){}draw()}});draw();
$$("[data-copy]").forEach(function(button){
  button.hidden=false;
  button.onclick=async function(){
    var p=document.getElementById(button.dataset.copy),status=button.nextElementSibling;
    try{await navigator.clipboard.writeText(p.textContent);status.textContent="Copied"}
    catch(e){window.getSelection().selectAllChildren(p);status.textContent="Select the text and copy it manually."}
  }
});
// Search: every word must appear; matching sections open, the rest hide.
var items=$$("[data-search]");
$("#q").oninput=function(){var w=this.value.toLowerCase().split(/\\s+/).filter(Boolean),hits=0;
  items.forEach(function(el){var ok=!w.length||w.every(function(x){return el.dataset.search.indexOf(x)>=0});el.classList.toggle("hidden",!ok);if(ok&&w.length){hits++;if(el.tagName==="DETAILS")el.open=true}});
  $$(".module").forEach(function(m){m.classList.toggle("hidden",!$("details:not(.hidden)",m))});
  $("#none").classList.toggle("hidden",!(w.length&&!hits))};
$("#open").onclick=function(){$$("#pages details").forEach(function(d){d.open=true})};$("#close").onclick=function(){$$("#pages details").forEach(function(d){d.open=false})};
// Deep links open their section.
function hash(){var el=location.hash.length>1&&document.getElementById(decodeURIComponent(location.hash.slice(1)));if(el&&el.tagName==="DETAILS"){
  if(el.classList.contains("hidden")){$("#q").value="";$("#q").oninput()}
  el.open=true;el.scrollIntoView({block:"start"})
}}hash();addEventListener("hashchange",hash);
// Contents: highlight the section being read.
var io=new IntersectionObserver(function(es){es.forEach(function(e){if(e.isIntersecting)$$(".toc a").forEach(function(a){a.classList.toggle("on",a.getAttribute("href")==="#"+e.target.id)})})},{rootMargin:"-20% 0px -70% 0px"});$$("section").forEach(function(s){io.observe(s)});
})();
</script></body></html>
`;

const out = process.argv[2] ? resolve(process.argv[2]) : join(dirname(fileURLToPath(import.meta.url)), "..", "docs", "Kuber-Help-Centre.html");
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, html);
console.log(`wrote ${out} (${(html.length / 1024).toFixed(0)} KB, ${GUIDES.length} pages)`);
