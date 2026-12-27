---
policy_id: POL-507
title: Scanned document review
event: EVT-DOC-INGESTED
class: control
subtype: bookkeeping
autonomy: L1
approver: Preparer
escalate_to: Controller
priority_rank: null
amount_limit_inr: null
sla: Review queue cleared weekly
control_refs: [IFC-GL-01]
framework_refs: [Companies (Accounts) Rules r.3(1) audit trail]
owner: Controller
status: active
version: 1
effective_from: 2026-09-29
review_by: 2027-03-31
---

# POL-507 — Scanned document review

## Intent

A photographed or uploaded bill is read by a model, not typed by a person: every one of them is
reviewed before it posts, the same discipline POL-502 applies to an unfamiliar bank line, until
there is a track record of accepted extractions to justify anything more automatic.

## Trigger

A document draft is queued from an extracted bill, invoice, GRN, credit/debit note or tax document
(`EVT-DOC-INGESTED`).

## Checks

- Document type is one this build can turn into a posting (a purchase bill, today).
- The deterministic validations passed: GSTIN check digit, line totals, tax arithmetic, document
  date, not a duplicate of an already-posted document.
- A party is named on every control-account line.

## Decision

- Always queue for the preparer (L1). No document type auto-posts in this build.

## On failure or shortfall

- A document that fails a blocking validation is still queued, with the failure shown beside the
  extracted fields and the original — never silently discarded.

## Evidence to keep

- The original document (sealed, with its content hash)
- The extraction and its per-field confidence
- The validation result
- Model and prompt version
- The person who approved or rejected it, and any party they assigned

## Exceptions

- Entries to control accounts need a party, same as a manually typed voucher; a draft cannot be
  approved without one.

## Notes for the agent

- Raising a specific, high-confidence path to L3 (post then ratify) is a later, separate policy
  change once there is a track record of accepted extractions — the same bar POL-502 sets for
  itself. Not proposed here.

## Change log

- v1 · 2026-09-29 · Initial version: document understanding, purchase bills only (see the roadmap
  plan). Always L1 in this build.
