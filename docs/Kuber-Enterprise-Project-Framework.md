# Kuber Enterprise Project Framework

Status: working architecture standard for the Kuber modular monolith. This document governs new capability work and staged refactoring; it does not claim every legacy route already conforms.

## 1. Product unit: capability, not screen

A capability is an owned finance outcome with one domain owner, versioned contract, state transitions, permissions, evidence and acceptance criteria. A page, menu item, agent prompt, API route, event handler and report are surfaces of that capability. They must not each become separate implementations of the same finance rule.

Examples:

| Capability | Domain owner | Reused surfaces |
| --- | --- | --- |
| Account master | `modules/gl` | account screen, journal selector, agent tools, account reports |
| Period close | `modules/close` + `modules/ops` | close workbench, agent plan, close evidence, reporting snapshot |
| Financial statements | `modules/reporting` | statement tabs, API, agent reads, exports, close pack |
| Cost/profit centres | responsibility module (current implementation staged) | centre setup, entry allocation, reports, agent tools |

Before adding a route or screen, identify the existing capability, its owning operation and the user task. Add a view or action to an existing workbench when it shares the same lifecycle and authority. A new route needs a distinct user task, access boundary or workflow that cannot be represented clearly in the current surface.

## 2. Runtime shape: modular monolith, explicit seams

Keep one deployable core and web application until measured scale, isolation or release needs justify splitting a process. Organize code by business capability and enforce ownership inside the monolith; do not create a service for every screen or CRUD noun.

```text
apps/web       presentation and signed BFF client; no finance calculations or database access
apps/core      transport, authentication, composition and adapter wiring
modules/*      domain ownership, invariants, workflows and read models
packages/*     stable shared contracts and infrastructure primitives
capabilities/* portable specifications, fixtures and release/evolution metadata
```

Dependency direction:

```text
apps/web ──signed API──▶ apps/core ──contracts/operations──▶ modules
packages/contracts ◀────────────── modules and apps
modules communicate through owned contracts/events, never another module's tables
```

The core is the composition root. HTTP registration, agent routing and UI page loads adapt inputs to domain operations; they do not restate account, period, posting, approval or statement rules. Event schemas and event ownership remain in `packages/contracts`; each event has one owning module. Projections are derived, idempotent and rebuildable unless explicitly documented as immutable evidence/history.

## 3. Capability contract and implementation layout

Each capability has a portable contract in `capabilities/<domain>/<capability>/` and executable ownership in one module. Use the existing `manifest.yaml`, `SPEC.md`, `tests.yaml` and optional `evolution.yaml` pattern. Keep one authoritative copy of each artifact; link to shared schemas and instructions instead of copying them.

```text
capabilities/<domain>/<capability>/
  manifest.yaml       identity, owner, version, requirements, interfaces, authority, evidence
  SPEC.md             finance behavior, date basis, states, exceptions and acceptance meaning
  tests.yaml          portable input/output and boundary cases
  evolution.yaml      optional bounded candidate-generation seam and release policy

modules/<owner>/src/<capability>/
  model.ts            domain types and invariants
  service.ts          use cases / transaction boundary
  projection.ts       rebuildable reads, when required
  adapter.ts          boundary to another module or external system
```

Keep existing module layout where it is clear. Split a large file when separate workflows have independent owners, inputs, effects or review cycles—not to satisfy an arbitrary line count. Extract pure rules from coordinators; a coordinator should sequence domain operations, not contain their accounting math.

The manifest names stable identities and references contracts. It does not become a second source of runtime permissions. Enforcement stays in `modules/identity`, policy in `modules/policy`, effects in domain operations and the kernel. A capability registry may generate descriptive indexes and navigation, but access is always rechecked by the server/domain boundary.

## 4. Surface rules: fewer screens, shared behavior

- **Navigation:** `apps/web/src/lib/shell.ts` is the single menu/command-palette source. New pages do not add a second menu or duplicate authorization logic. Direct page requests still pass server authorization.
- **Page load:** `+page.server.ts` parses/validates route input and calls the BFF API. It does not calculate balances or encode workflow policy.
- **Page view:** `+page.svelte` renders data and collects intent. Repeated date range, account selection, status, table and approval patterns belong in shared components.
- **Actions:** all book changes go through `Operations.plan()` and then the established approval/commit lifecycle. UI and agent clients call the same operation; neither posts events directly.
- **Reports:** report definitions own their basis, aggregation and checks in `modules/reporting`. UI, API, close and agent surfaces render the same result.
- **Agent:** intent routing selects an operation; the model may interpret or explain but cannot reimplement accounting arithmetic or bypass permissions, policy or approval.
- **Subpages:** use a subpage only when it has a separate task flow, permission boundary or durable URL. Related filters, drill-downs and variants remain in the owning workbench.

## 5. Financial statement registry

`packages/contracts/src/financial-statements.ts` is the canonical identity list for statement keys, API route names and neutral display labels. The reporting bundle is typed from those keys; API lookup and UI tabs consume the same catalogue. Entity-specific labels come from the statement result (for example, “Income and expenditure statement” for a not-for-profit book), not from a duplicate page list.

The statement calculation is owned by `modules/reporting`. Each statement has an explicit date basis, current/comparative periods, status, reasons, exceptions and checks. Cash flow and fund flow are separate calculations. A fund-flow mapping must explicitly classify balance-sheet lines as current or non-current. A certification status must never be inferred from a balanced total alone.

Extend the catalogue only for a distinct statement type. Do not copy the same labels and keys into another route, tab, agent prompt or close operation. Workflow bundles may select statements by key, while returned statement metadata remains the source of display title and figures.

## 6. Delivery and harness boundary

Borrowed from the inspected `superpowers` repository: portable, discoverable skills; a short behavior specification; bite-sized implementation tasks; a persistent progress ledger; explicit review and completion evidence. Kuber's existing `capabilities/` package pattern is the appropriate home for domain specifications and fixtures.

Do not adopt process instructions as product architecture. In particular, sub-agent dispatch is optional, generated code is an untrusted candidate, and no LLM or optimizer can change financial invariants. The deterministic module contract, authorization, double-entry checks, policies, acceptance fixtures and release controls remain authoritative.

For each change, track:

1. The business requirement and owning capability.
2. The single source of truth changed (contract, event, policy, mapping or calculation).
3. Every affected surface discovered from the capability manifest/catalogue.
4. Acceptance evidence and any intentionally unrun checks, including live-model consent.
5. Release/rollback and compatibility impact when persisted events, APIs or saved plans change.

Routine changes should not require a new framework, service or screen. Prefer the smallest change to the owning capability and its shared surfaces.

## 7. Current architecture review and staged correction

Existing foundations to preserve:

- `modules/*` already separates ledger, operations, reporting, close, bank and identity ownership.
- `packages/contracts` centralizes events and other cross-layer contracts.
- `Operations` is shared by web, agent and MCP callers, with planning and approval outside page logic.
- `shell.ts` already drives navigation and command-palette search from one role-aware list.
- `capabilities/` already carries specs, portable cases and harness metadata.

Observed coupling to reduce:

- `apps/core/src/server.ts`, `apps/core/src/agent-tools.ts` and `modules/ops/src/operations.ts` are composition/coordinator files with unrelated route or operation families; keep them as registrars and extract by capability as each family changes.
- Reporting identity and labels had been repeated across API routes, web tabs, menus and close/agent bundles. The shared statement catalogue now removes the API/UI identity duplication; remaining display copy should refer to catalog titles or capability specs.
- The web has 33 page views. That count alone is not a defect, but onboarding and configuration flows should not create a route for each action. Consolidate same-lifecycle work into domain workbenches and keep external-party/access boundaries distinct.
- Several high-churn pages (`record`, `members`, `help`) mix rendering, state transitions and interaction details. Extract shared components at the next behavior change; do not perform a broad cosmetic rewrite without acceptance evidence.

Migration order:

1. Finish the statement catalogue rollout and remove any remaining duplicated statement identity/label mapping.
2. For each touched capability, write or reconcile its manifest and acceptance cases; document sources of truth and affected surfaces.
3. Split core/API registrars by capability while preserving route contracts and auth hooks.
4. Extract shared UI primitives from repeated behavior (date/period controls, status/check summaries, tables, approval panels), then migrate pages incrementally.
5. Add architecture checks for forbidden dependencies, unowned events and manifest/catalogue drift. Do not add a checker until its rule and allowed exceptions are explicit.

The implementation plan and progress record belong in `requirements/` and `requirements/evidence/`; this standard defines the reusable architecture and is not a duplicate status ledger.
