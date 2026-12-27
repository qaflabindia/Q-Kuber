# Kuber capability catalogue

The architecture is defined in [Design §13.9–13.9.1](../docs/Kuber-Implementation-Design.md#139-skills). Use [the engine capability template](../packages/harness-engine/templates/capability/README.md) for package authoring. This inventory distinguishes existing code from the proposed extraction boundary; requirement delivery status stays in the requirements register (not published).

| Current capability | Existing implementation | Package content to extract/reuse | Operator or control retained | Acceptance references |
| --- | --- | --- | --- | --- |
| Capture/classification | modules/agent/src/classify.ts; eval/classifier/ | Category table extracted to JSON; merchant knowledge and extraction instructions remain to migrate | Account existence, ambiguity handling, confidence limits, party/control-account checks | QA-ACC-01/02; tests/classifier.test.ts; tests/classifier-eval.test.ts |
| Intent routing | apps/core/src/copilot/router.ts | Vocabulary, applicability descriptions, routing lessons and context preparation | Scope, tool authorization, bounded execution and exact date/amount parsing | tests/agent-eval.test.ts; tests/agent-context.test.ts |
| Policy resolution | modules/policy/src/index.ts; policies/ | Existing dated policy content and approved tunings | Authority intersection, immutable provenance and mandatory restrictions | F16; tests/policy-provenance.test.ts; tests/rules-engine.test.ts |
| Record/post/allocation | modules/ops/src/operations.ts; modules/gl/src/book.ts | Operation contracts, planning instructions, approved allocation drivers | Journal balance, control accounts, period locks, plan hashing, atomic commit | FIN-GL-01; UAT-COM; tests/ledger-correctness.test.ts |
| Bank reconciliation | modules/bank/src/reconcile.ts; modules/bank/src/service.ts | Matching strategy guidance, exception triage and input contracts | Settlement conservation, source integrity, opening items and certification | FIN-CASH-01..03; tests/fin-cash.test.ts |
| Close | modules/close/src/template.ts; modules/close/src/service.ts | Task definitions, dependencies, applicability facts and review instructions | Evidence resolution, independent approval, consistent close and withdrawal | FIN-CLS-01..04; tests/fin-close.test.ts |
| Financial reporting | modules/reporting/src/fin/; modules/reporting/src/metrics/; modules/reporting/src/mappings/ | Reuse existing mappings/metrics; add obligation, disclosure and lineage contracts | Exact aggregation, contextual inputs, reconciliations and version binding | FIN-RPT-01..17; tests/fin-report.test.ts |
| Consolidation | modules/consolidation/src/engine.ts; modules/consolidation/src/register.ts | Basis/perimeter content, source contracts and supporting workflow | Tested elimination, ownership, currency and calculation operators | FIN-GRP-01..04; tests/consolidation.test.ts |
| Evidence and identity | modules/evidence/; modules/identity/; packages/eventstore/ | Descriptions and tool contracts | Kernel-owned isolation, history, keys, grants and approval binding | ROLE-01..08; tests/isolation.test.ts; tests/evidence.test.ts |

Start by wrapping these implementations behind contracts. Data extraction and new harness strategies must preserve existing acceptance cases. Classification has an initial [contract package](core/classification/SPEC.md) with portable cases for the existing category selector; the category table has been extracted through the local harness and integrated into the existing operator. It does not cover the full transaction pipeline or enable live evolution.

## SDLC capability

The development lifecycle uses the same whenwords package pattern as business capabilities. [the engine SDLC package](../packages/harness-engine/capabilities/sdlc/SPEC.md) supplies the lifecycle specification, portable examples, generation instructions and verification requirements. The independent engine implements a partial local prototype; production Git, release and distributed execution adapters remain pending. Harness-family source trees are references or adapter providers; package contracts remain authoritative.

Kuber now has cost/profit-centre discovery and sealed development scope approvals in `apps/core/src/capabilities`, plus a reusable [interactive coding tool](../packages/harness-engine/capabilities/coding/SPEC.md). The live local executor, production repository/release/configuration adapters and the centre master/reporting components are not implemented. Approval therefore remains blocked; it is not a running coding job.

## Harness releases

A base harness composes declared tools through one interface. Specialists inherit strategy methods and add targeted behavior. The kernel, golden oracles and authority checks sit outside this hierarchy. The package manifest pins the complete parent lineage, implementation and content dependencies; inheritance does not permit an override of a binding accounting requirement.

Runtime chooses a frozen eligible release. A separate worker can propose and evaluate descendants while the platform is running. Activation is scoped and policy-bound; every task pins its chosen release. The complete SDLC, shipping and installation contract is in [Design §16.10.1](../docs/Kuber-Implementation-Design.md#16101-autonomous-development-and-application-delivery). Harness provides development infrastructure, Harness² candidate search, and OO-Harness the selected base/specialist hierarchy. The concrete envelope template is [the engine evolution template](../packages/harness-engine/templates/capability/evolution.yaml). It defaults to disabled.

## Sources

- whenwords, commit 1472e9d: portable behavior specification and fixture distribution.
- [OO-Harness v1, §§3, A.4](https://arxiv.org/html/2610.28380v1#A4): shared base, specialized classes and routing. Kuber's continuous candidate service is an extension, not a result established by that paper.
- [Harness²](https://github.com/google-research/harness2), commit 1cfe254e8d25b15f37048c3730134686abe60335: optional candidate-search integration. Its benchmark executor configuration must not be used against Kuber production services.

- [Harness Open Source](https://github.com/harness/harness), commit 4c67e4c4f1a6be71e777cfaab53917ad9936588d: developer-platform source reviewed in the adoption assessment (not published).
