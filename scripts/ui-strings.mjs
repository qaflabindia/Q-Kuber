#!/usr/bin/env node
/**
 * Finds the interface words in the web app's Svelte pages and turns the safe ones into translatable text (the UI wiki,
 * core ui.uiwiki). It reads each page with Svelte's own parser, so it never guesses at markup.
 *
 *   node scripts/ui-strings.mjs scan  [--json out.json]   what it finds, by kind; changes nothing
 *   node scripts/ui-strings.mjs apply                      rewrites the safe cases to {t("English")} and adds `const t = useT()`
 *   node scripts/ui-strings.mjs words [out.json]           the unique English words, ready for `ui-wiki-cli add`
 *
 * Safe = the only text in its element (or a plain label attribute: placeholder, title, aria-label, alt, label), with no
 * {expression} or inline markup beside it. A sentence broken up by {values} or <b>, <a>, <code> is "mixed": translating
 * its pieces separately would break the grammar in other languages, so those are listed for hand conversion (with a
 * placeholder phrase) and left alone. Words inside <script> are not touched either.
 *
 * Set KUBER_SVELTE_DIR to a folder with `svelte` installed when this checkout has no node_modules.
 */
import { readFileSync, writeFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

const ROOT = process.cwd();
const WEB = join(ROOT, "apps/web/src");
const req = createRequire(join(process.env.KUBER_SVELTE_DIR ?? join(ROOT, "apps/web"), "package.json"));
const compiler = await import(pathToFileURL(req.resolve("svelte/compiler")).href);
const parse = compiler.parse ?? compiler.default?.parse;

const ATTRS = new Set(["placeholder", "title", "aria-label", "alt", "label"]);
const INLINE = new Set(["a", "b", "i", "em", "strong", "span", "code", "kbd", "small", "sub", "sup", "mark", "u", "abbr", "br", "s", "del", "ins", "q", "cite", "time", "label"]);
const SKIP_PARENTS = new Set(["script", "style", "pre", "code", "textarea"]);
const hasLetters = (s) => /\p{L}/u.test(s);
const norm = (s) => s.trim().replace(/\s+/g, " ");
/** Words worth translating: letters, not a lone symbol, not a code-like token (no spaces and mostly punctuation/digits). */
// Words in another script (the language picker shows each language in its own script) stay as they are, so they are never words.
const onlyLatin = (s) => !/\p{L}/u.test(s.replace(/\p{Script=Latin}/gu, ""));
const worthIt = (s) => onlyLatin(s) && s.length > 1 && s.length <= 500 && hasLetters(s) && !/^[\w./:#@-]+\.(png|svg|jpg|json|css|js)$/i.test(s);

function* files(dir) {
  for (const e of readdirSync(dir)) {
    const p = join(dir, e);
    if (statSync(p).isDirectory()) { if (e !== "node_modules" && e !== ".svelte-kit") yield* files(p); }
    else if (p.endsWith(".svelte")) yield p;
  }
}

/** Walk the parsed tree; call visit(node, parentElementName) for every node. */
function walk(node, parent, visit) {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) { for (const n of node) walk(n, parent, visit); return; }
  if (typeof node.type === "string") visit(node, parent);
  const here = node.type === "RegularElement" ? node : parent;
  for (const [k, v] of Object.entries(node)) if (k !== "parent" && v && typeof v === "object") walk(v, here, visit);
}

function analyse(file, source) {
  const ast = parse(source, { modern: true });
  const found = [];      // { kind, english, start, end, file, attr? }
  const scriptRanges = [ast.instance, ast.module, ast.css].filter(Boolean).map((s) => [s.start, s.end]);
  const inScript = (pos) => scriptRanges.some(([a, b]) => pos >= a && pos < b);
  walk(ast.fragment, null, (node, parent) => {
    if (node.type === "Fragment" || (node.nodes && node.type !== "Fragment")) { /* fragments are handled below */ }
    const nodes = node.type === "Fragment" ? node.nodes : null;
    if (nodes) {
      const texts = nodes.filter((n) => n.type === "Text" && hasLetters(n.data));
      // An <option> with no value attribute submits its text, so translating the text would change the data sent.
      const optionValue = parent?.name === "option" && !(parent.attributes ?? []).some((a) => a.name === "value");
      if (!texts.length || SKIP_PARENTS.has(parent?.name) || optionValue) return;
      const exprs = nodes.filter((n) => n.type === "ExpressionTag" || n.type === "RenderTag" || n.type === "HtmlTag");
      const inline = nodes.filter((n) => n.type === "RegularElement" && INLINE.has(n.name));
      for (const tn of texts) {
        const english = norm(tn.data);
        if (!worthIt(english)) continue;
        const simple = texts.length === 1 && !exprs.length && !inline.length;
        found.push({ kind: simple ? "text" : "mixed", english, start: tn.start, end: tn.end, raw: tn.raw, data: tn.data, file });
      }
    }
    const attrs = node.attributes;
    if (Array.isArray(attrs) && (node.type === "RegularElement" || node.type === "Component" || node.type === "SvelteComponent")) {
      for (const a of attrs) {
        if (a.type !== "Attribute" || !ATTRS.has(a.name)) continue;
        const v = Array.isArray(a.value) ? a.value : null;
        if (!v || v.length !== 1 || v[0].type !== "Text") continue;
        const english = norm(v[0].data);
        if (!worthIt(english)) continue;
        found.push({ kind: "attr", english, name: a.name, start: a.start, end: a.end, file });
      }
    }
  });
  return { ast, found: found.filter((f) => !inScript(f.start)) };
}

const mode = process.argv[2] ?? "scan";
const all = [];
for (const file of files(WEB)) {
  const source = readFileSync(file, "utf8");
  try { const { found } = analyse(relative(ROOT, file), source); all.push(...found); }
  catch (e) { console.error(`skip ${relative(ROOT, file)}: ${String(e.message).split("\n")[0]}`); }
}

if (mode === "scan") {
  const by = (k) => all.filter((f) => f.kind === k);
  const uniq = (xs) => new Set(xs.map((x) => x.english)).size;
  console.log(`files with words: ${new Set(all.map((f) => f.file)).size}`);
  for (const k of ["text", "attr", "mixed"]) console.log(`${k.padEnd(6)} ${String(by(k).length).padStart(5)} found, ${String(uniq(by(k))).padStart(5)} unique`);
  console.log(`all unique English words: ${new Set(all.map((f) => f.english)).size}`);
  const j = process.argv.indexOf("--json");
  if (j > 0) writeFileSync(process.argv[j + 1], JSON.stringify(all.map(({ raw, data, ...r }) => r), null, 1));
  const mixed = by("mixed").slice(0, 8).map((f) => `  ${f.file}: ${f.english.slice(0, 70)}`);
  console.log("sample mixed:\n" + mixed.join("\n"));
} else if (mode === "words") {
  // The words the pages ask for: one list with the core, which registers them when a language is seeded.
  const { uiWords } = await import("../apps/core/src/ui-words.ts");
  const out = process.argv[3];
  const words = uiWords(WEB);
  if (out) { writeFileSync(out, JSON.stringify(words, null, 1)); console.log(`${words.length} words -> ${out}`); } else console.log(words.map((w) => w.en).join("\n"));
} else if (mode === "apply") {
  const byFile = new Map();
  for (const f of all.filter((x) => x.kind !== "mixed")) { if (!byFile.has(f.file)) byFile.set(f.file, []); byFile.get(f.file).push(f); }
  let changed = 0; const skippedFiles = [], renamed = [];
  for (const [rel, items] of byFile) {
    const path = join(ROOT, rel);
    let src = readFileSync(path, "utf8");
    // The function is called t. A page that already has any name t (a loop variable, a callback argument, a prop) gets the
    // first of tx, tl that it does not use, so a translated word can never be shadowed by something else called t.
    const existing = src.match(/const\s+(\w+)\s*=\s*useT\(\)/)?.[1];
    const name = existing ?? ["t", "tx", "tl"].find((n) => !new RegExp(`\\b${n}\\b`).test(src));
    if (!name) { skippedFiles.push(rel); continue; }
    if (name !== "t") renamed.push(`${rel} (${name})`);
    const call = (text) => `{${name}(${JSON.stringify(text)})}`;
    const edits = items.map((f) => {
      if (f.kind === "text") {
        const lead = f.raw.match(/^\s*/)[0], trail = f.raw.match(/\s*$/)[0];
        return { start: f.start, end: f.end, text: `${lead}${call(f.english)}${trail}` };
      }
      return { start: f.start, end: f.end, text: `${f.name}=${call(f.english)}` };
    }).sort((a, b) => b.start - a.start);
    for (const e of edits) src = src.slice(0, e.start) + e.text + src.slice(e.end);
    if (!existing) {
      if (rel.endsWith("routes/+layout.svelte")) {
        // The root layout provides the words, so it cannot read them back from context: it translates from its own data.
        src = src.replace(/(  provideWords\(\(\) => data\.ui \?\? \{\}\);)/, `$1\n  const ${name} = (english: string) => translate(data.ui ?? {}, english);`)
                 .replace('import { provideWords } from "$lib/i18n";', 'import { provideWords, translate } from "$lib/i18n";');
      } else {
        const m = src.match(/<script(?![^>]*\bmodule\b)[^>]*>/);
        const lines = `\n  import { useT } from "$lib/i18n";\n  const ${name} = useT();`;
        src = m ? src.slice(0, m.index + m[0].length) + lines + src.slice(m.index + m[0].length)
                : `<script lang="ts">${lines}\n</script>\n\n` + src;
      }
    }
    writeFileSync(path, src); changed++;
  }
  console.log(`rewrote ${changed} files; renamed t in ${renamed.length}: ${renamed.join(", ") || "none"}; skipped: ${skippedFiles.join(", ") || "none"}`);
}
