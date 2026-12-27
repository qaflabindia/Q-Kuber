# UI wiki, phase 2: what is converted and what is left

Written 12 Dec 2026. The wiki is the core table `ui.uiwiki` (one row per English word, one column per language); the web pages
ask it for their words through `t("English")`, and show the English text when a language has no translation yet.

## Done
- `scripts/ui-strings.mjs` reads every Svelte page with Svelte's own parser. `apply` rewrote 103 pages: text that is alone in its
  element, and the label attributes (placeholder, title, aria-label, alt, label), now go through `t()`. 63 pages use the name `t`;
  40 already had something called `t`, so they use `tx` (or `tl`) instead. An `<option>` with no value attribute is left alone,
  because it submits its own text.
- 2,771 distinct English words are registered in the wiki. 36 technical tokens (CSV, JSON, IFSC, GST, 80G, SHA-256 …) were copied
  into every language as they are.
- `apps/core/src/ui-wiki-cli.ts`: `add`, `keep`, `coverage`, `missing <lang>`, `fill <lang> <file>`, `export <lang>`. None of it
  calls a translation service.

## Left
1. **Translation** (about 2,738 words in each of 8 languages): not run. It is a paid provider run and needs approval.
2. **Mixed text** (853 places, 710 distinct pieces): sentences broken up by `{values}` or inline tags (`<b>`, `<a>`, `<code>`). Translating
   the pieces separately would break the grammar in other languages, so they are untouched. Convert them by hand to one phrase
   with placeholders, for example `t("Posting date is in a {state} period")` and a small helper that fills the placeholders.
3. **Words in scripts** (labels in arrays and objects, error messages the web server builds) and **words the core sends** (error
   messages, agent replies, report text) are not covered.
4. Words with several meanings ("To", "No", "In") share one row, so they get one translation. Add a context-specific key if that
   matters for a language.

## Biggest places for hand conversion (mixed text)
| page | places |
|---|---|
| routes/valuations/report/+page.svelte | 34 |
| lib/components/SubledgerPage.svelte | 31 |
| routes/settings/members/+page.svelte | 30 |
| routes/settings/learning/+page.svelte | 24 |
| routes/cash/+page.svelte | 22 |
| routes/agent/+page.svelte | 21 |
| routes/migration/+page.svelte | 21 |
| routes/reports/runs/+page.svelte | 21 |
| routes/+page.svelte | 20 |
| routes/inbox/+page.svelte | 20 |
| routes/sales/+page.svelte | 20 |
| routes/loans/+page.svelte | 19 |
| routes/settings/skills/+page.svelte | 19 |
| routes/journals/+page.svelte | 18 |
| routes/settings/organisation/+page.svelte | 18 |
| routes/orchestrator/+page.svelte | 17 |
| routes/budgets/[id]/+page.svelte | 16 |
| routes/purchasing/+page.svelte | 16 |
| routes/stock/+page.svelte | 16 |
| routes/analysis/+page.svelte | 14 |
| routes/assets/+page.svelte | 14 |
| routes/budgets/+page.svelte | 14 |
| routes/statements/+page.svelte | 14 |
| routes/close/+page.svelte | 13 |
| routes/fx-rates/+page.svelte | 12 |

Full list: `KUBER_SVELTE_DIR=<dir with svelte> node scripts/ui-strings.mjs scan --json out.json`, and read the entries with kind "mixed".

## Seeding a language from the app

Admin settings → Interface languages (`/settings/languages`), for the deployment's operator only (a bound instance
operator or platform operator). It shows each language's coverage and seeds what is missing: the core reads the words
from the pages (`apps/core/src/ui-words.ts`), registers new ones, translates them with Sarvam on the operator workspace's
`SARVAM_API_KEY`, and stores each batch as it goes (`apps/core/src/ui-seed.ts`). The meaning check is on by default.
The words come from the core image's copy of the web pages, so rebuild core together with web when pages gain words.
