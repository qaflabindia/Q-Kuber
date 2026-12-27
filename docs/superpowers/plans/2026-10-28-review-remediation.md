# Kuber review remediation implementation plan

> **For agentic workers:** Use Superpowers systematic debugging, test-driven-development and dispatching-parallel-agents; verify the combined tree and request independent review.

**Goal:** Resolve all ten findings in review/Codebase-Review-2026-10-28.md and its typecheck/test failures.
**Spec:** review/Codebase-Review-2026-10-28.md, accepted by the user with “fix all”.
**Architecture:** Preserve the modular monolith. Repair module contracts and add regression coverage, rather than redesign the platform. Financial ambiguity must fail explicitly; approval authority must remain independently checked.
**Tech Stack:** TypeScript, PostgreSQL, Vitest, Node coding executor.

## Global constraints
- Preserve existing uncommitted changes; do not reset or commit unrelated work.
- No live model tests, inference, provider probes or source egress.
- Database tests use disposable kuber-review-fixes-db on localhost:55433 only.
- Keep executor identity in audit evidence; never loosen domain authorization.

## Review focus
- Compound journals with ambiguous cash attribution must not receive misleading certification.
- Non-controlled ancestor boundaries must not leak descendants into full consolidation.
- Revoked authority and wrong hashes must fail on execution and replay.
- Legacy account projections must not expose groups to any classifier path.
- Retried jobs and failed dead-letter persistence must neither lose work nor repeat successful effects.

## Tasks (each: failing regression → minimal fix → focused green tests)
- [ ] 1. Governance: check lock independently; review catalogue and synchronize its hash; repair required account field call sites.
- [ ] 2. Reporting: compound cash/noncash attribution regression and explicit handling in statements.ts.
- [ ] 3. Consolidation: ancestor-method regression and supported perimeter enforcement.
- [ ] 4. Ledger: reject settlement of reversed invoices.
- [ ] 5. Approval execution: propagate checked authority without replacing audit executor.
- [ ] 6. Replay: preserve and reauthorize approved execution context.
- [ ] 7. Classification: project posting eligibility, migrate old rows, exclude groups across all paths.
- [ ] 8. Development bootstrap: resolve bundled artifacts consistently.
- [ ] 9. Development retry: approved-contract-bound attempts with history.
- [ ] 10. Bus: bounded recovery after dead-letter persistence failure.
- [ ] 11. Full offline tests, core/web checks, register validation, fresh independent review, evidence report.

## Execution ledger
- Baseline: review reproduced seven findings plus failing core typecheck in prior turn; three other findings backed by prior review evidence.
- Ruling: work in place because the reviewed implementation includes extensive uncommitted/untracked changes that a new HEAD worktree omits. Separate agent file ownership preserves those changes.
- Ruling: user approved the repair sequence from the preceding review; proceed without repeating approval gates. Parallel independent module repair follows dispatching-parallel-agents.
- No deployment or merge is part of this repair.
