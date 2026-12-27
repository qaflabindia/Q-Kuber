# Finance control UAT pack

This pack is the hand-off from engineering evidence to Finance acceptance. Engineering may run the
fixtures and attach the output; only a named Controller/Finance owner may accept accounting
behavior for a release.

## Scope and dependencies

- Scope: certified-book journeys across GL, bank statement intake/matching/reconciliation,
  reporting freshness/export, and period close/reopen.
- Technical dependencies: D02 recovery evidence and D03 identity/authorization evidence are
  present but still partial; this pack does not waive their open operational gates.
- Out of scope for this pack: live bank connectors, external LLM extraction, regulatory filing
  approval, multi-currency entity translation, and production-volume capacity certification.

## Acceptance scenarios

| ID | Journey | Finance observation required | Engineering evidence |
|---|---|---|---|
| UAT-GL-01 | Post a valid balanced journal, then attempt an unbalanced/invalid-date/closed-period post | Valid journal appears once; rejected attempts leave no committed financial effect and remain explainable | `tests/fin-gl.test.ts` |
| UAT-GL-02 | Recurring accrual and reversal across periods | Each occurrence and reversal is at-most-once, with schedule and policy visible | `tests/fin-gl.test.ts` |
| UAT-GL-03 | Foreign-currency open item and revaluation | Rate source/date, realized/unrealized split, rounding and second-person approval are visible | `tests/fin-gl.test.ts` |
| UAT-CASH-01 | Import overlapping statements with control totals and source lineage | Unique rows retained, duplicates identified, bad running balance blocked or explicitly flagged | `tests/fin-cash.test.ts` |
| UAT-CASH-02 | Match exact, ambiguous and fee-bearing settlements | References/counterparty drive matching; ambiguity becomes review; fee remains separately evidenced | `tests/fin-cash.test.ts` |
| UAT-CASH-03 | Certify reconciliation with an outstanding cheque/timing item | Adjusted difference can be zero while the timing item remains open and aged; self-certification is refused | `tests/fin-cash.test.ts` |
| UAT-RPT-01 | Read/export statements and drill to source | Report and export agree, freshness is disclosed, and figures do not include stale projections | `tests/fin-report.test.ts` |
| UAT-CLS-01 | Create and complete a period checklist with substantiation | Required evidence and owners are visible; unsupported tasks cannot be represented as reconciled | `tests/fin-close.test.ts` |
| UAT-CLS-02 | Race a backdated post against close and reopen a soft close | One ordered outcome; stale close is refused; reopening withdraws affected certification and records reason | `tests/fin-close.test.ts` |

## Sign-off record

Complete this section outside engineering automation:

- Finance owner: **unassigned**
- Controller/independent reviewer: **unassigned**
- Test data and period accepted: **unassigned**
- Exceptions and remediation owners: **unassigned**
- Finance decision: **pending**
- Date / release commit: **pending**

An engineering test pass is not Finance sign-off. The D04 register row must remain partial until
the named owner witnesses representative journeys, reconciles expected values to an independent
reference, records exceptions and accepts the release scope.
