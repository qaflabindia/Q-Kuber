# Accounting date and period capability

Version 0.1.0. The shared contract is implemented by `packages/contracts/src/accounting-period.ts` and used by the UI and agent adapters. The UI behavior and effect boundary are defined in Implementation Design §16.4.1.

A report range has inclusive `from`/`to`; position reports use `to` as their as-of date. The posting date is independent. Default to the selected book's financial year to the current accounting date, not a hardcoded April year or a future year end. Month/quarter/year-to-date end today. Previous periods are complete periods. Fiscal quarters follow the book's year-start month. Reject impossible dates and reversed explicit ranges. Date changes never rewrite journals, grant authority, lift locks or infer a revenue/expense recognition schedule from payment timing.

`tests.yaml` contains portable input/output examples for the deterministic selector. Expected outputs remain with the evaluator. `scripts/harness-accounting-period.ts` runs the real compiled helper through the local SDLC engine and a network-disabled container worker; no source is submitted to a model. The resulting signed local artifact is evidence for this helper only, not certification of every UI route or finance workflow.
