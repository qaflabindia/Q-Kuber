# Icon themes

Add a JSON file beside the existing packs. The registry discovers it automatically.
Each pack provides a unique `id`, a user-facing `name` and `description`, and an
`icons` object keyed by the semantic names in outline.json. Each icon contains
either a 24 × 24 SVG `path` or a local static asset `src` (for example
`/icons/bank.png`). No raw SVG markup is rendered.

Keep all semantic names covered. Run `pnpm exec vitest run tests/web-icons.test.ts`
from platform to check coverage. Missing icons fall back to the outline pack.
The picker offers whole themes only; the choice is saved in browser localStorage
under `kuber:icon-theme` and synchronized across tabs. It is not account-synced.
