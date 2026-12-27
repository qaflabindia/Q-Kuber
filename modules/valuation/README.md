# Valuation & Risk — Premium (AVM-001)

Values a company, its total equity or a specific security for an investment decision, a market-value study or a fair value measurement for financial reporting. It is a controlled workflow, not a calculator: every value traces to a frozen mandate, verified evidence, recorded assumptions, a pinned model version, an independent review and a recorded approval.

This is enterprise and security valuation. Employee-benefit actuarial valuation (gratuity, leave encashment under AS 15 / Ind AS 19 / IAS 19) is a separate concern and is not part of this module.

## Workflow

| Step | Who (action) | Record |
| --- | --- | --- |
| Scope the mandate | `valuation.prepare` | `ValuationEngagementCreated`: subject, purpose, basis, framework, unit of account, valuation date, information cutoff, currency |
| Register evidence | `valuation.prepare` | `ValuationSourceRegistered`: document reference, passage, declared SHA-256, evidence class, availability date (never after the cutoff) |
| Verify evidence | `valuation.review`, not the registrant | `ValuationSourceVerified`: observed SHA-256; a match verifies, a mismatch rejects. Final for that source version |
| Freeze inputs | `valuation.prepare` | `ValuationRunPrepared`: method, sorted assumptions, source pack, model version, scenario, seed; checked against the model before it is recorded |
| Execute | `valuation.run` | `ValuationRunExecuted`: result, fair value assessment, engine and model versions, result hash. Idempotent: a run executes once |
| Review | `valuation.review`, not the preparer or executor | `ValuationRunReviewed`: accepted or challenged, against the result hash the reviewer saw. The latest review stands |
| Approve | `valuation.approve`, not the preparer or executor | `ValuationRunApproved`: binds input, result and report hashes; supersedes the engagement's previous approved run |

Changed inputs are a new run; a run cannot be edited. A reviewer may also approve, so two people are the minimum: one who prepares and runs, one who reviews and approves. Agents and external roles have no valuation authority. Results never post to the ledger: an approved report is evidence for a journal proposed and approved through the normal workflow.

For a fair value measurement (basis `fair_value` or purpose `financial_reporting`, which must use fair value), approval also requires every source in the pack to be verified and no framework blockers: illustrative (S1) or disputed (X1) evidence, illustrative assumptions, or a control premium on a single security.

## Models (engine `kuber-valuation-engine-1.0.0`)

Inputs are assumption lines: `key`, decimal `value`, unit, evidence class (D1 derived from cited data, A1 judgement, S1 illustrative), optional source and a rationale. Unknown keys are refused.

- **`dcf-v1`**: `fcff.1..N` (up to 30 years), `discount_rate` or `discount_rate.1..N` (period-varying, cumulative factors), `net_debt`, and either `terminal_growth` (growing perpetuity, at least 0.5 pt below the final rate) or `exit_multiple` with `terminal_metric`. Optional `mid_year`, `non_operating_assets`, `minority_interest`, `units_outstanding`. Output: enterprise and equity value, per unit, period table, terminal share, and a 3×3 sensitivity (rate ±1 pt; growth ±0.5 pt or multiple ±1.0x) that sets the range.
- **`comparables-v1`**: `subject_metric`, at least three `peer.<id>` multiples, `net_debt` for enterprise multiples or `equity_multiple = 1`. Optional `control_premium`, `dlom`. Median multiple (type 7 quartiles for the range), then premium and discount on equity.
- **`simulation-v1`**: the DCF inputs with a growing perpetuity plus `iterations` (1,000–20,000), `discount_rate_sd`, `terminal_growth_sd`, `fcff_sd` and a seed. A xoshiro128** generator seeded through splitmix32 drives normal shocks to the rate, growth and a mean-preserving lognormal cash-flow level. Draws that put growth within 0.5 pt of the rate are redrawn and counted. Value is the mean; range is the 5th–95th percentile.

Arithmetic is IEEE double; outputs are rounded once to two decimals, half away from zero. Amounts above 90 trillion currency units are refused rather than lose cents. Hand-computed parity fixtures in `tests/valuation-engine.test.ts` validate each model; any change to the arithmetic needs a new model version.

## Fair value frameworks

`frameworks.ts` classifies the measurement by its lowest-level significant input (IFRS 13.73, ASC 820-10-35-37A): no model here uses a quoted price for the identical asset, so the result is Level 2 when every significant input is D1 from market data (F4) and Level 3 otherwise. It lists the disclosures each framework requires, marked as provided by the report or as a preparer action:

- IFRS 13 and Ind AS 113: 93(b), 93(d), and for Level 3 93(e), 93(g), 93(h)(i).
- ASC 820: 50-2(b), 50-2(bbb), and for Level 3 50-2(c) and 50-2(g).
- FRS 102: section 2A hierarchy, 11.43 and 11.41.
- Indian AS: no fair value measurement standard; the result supports AS 13 carrying amounts (current investments at the lower of cost and fair value; other-than-temporary decline for long-term investments). No hierarchy level.

## Commercial activation

The provider issues a signed v2 licence using the existing key infrastructure:

```sh
pnpm licence issue --key /provider/keys/licence-signing.key --tenant acme --seats 10 --plan premium --features valuation --until 2027-03-31 --grace 14
```

The plan string is descriptive; `features: ["valuation"]` is the grant. v1 keys remain valid for seats without the feature. Run the `identity-016-premium-features` migration (existing migration job) before starting the new core; it defaults existing licences to no features. Every write rechecks the grant inside the identity lock. Expiry or removal stops new work; authorized members keep reading engagements, results and reports. Membership revocation removes reads too.

## API

Base `/v1/tenants/:tenant/books/:book/valuations`, signed requests only.

| Method and path | Result |
| --- | --- |
| GET `/access` | Licence state, models with their inputs, and what this member may do |
| GET `/`, GET `/:id`, GET `/:id/lineage` | Engagements; one engagement with sources, runs and states; its events |
| POST `/engagements` | Mandate (`engagementId` is the idempotency key) |
| POST `/:id/sources`, POST `/:id/sources/:sourceId/verify` | Register; verify against the observed hash |
| POST `/:id/runs` | Freeze inputs (`runId` idempotency key); 422 lists every input problem |
| POST `/:id/runs/:runId/execute` | Compute once and record |
| POST `/:id/runs/:runId/reviews` | Accept or challenge (`reviewId`, `resultHash`) |
| POST `/:id/runs/:runId/approve` | Release (`resultHash`, `reportHash`, `statement`) |
| GET `/:id/runs/:runId/report` | Report rebuilt from events as of its approval, with `integrity` |

Identical retries return the stored record; a reused ID with different content is 409. Errors from separation of duties are 403.

## Boundaries

Depends only on contracts, eventstore and the PostgreSQL transaction type. Identity (membership, roles, premium grant) and the GL's public book-existence query are injected by the core cell. One encrypted, tenant-RLS event stream per tenant and book; no new tables. State is rebuilt from the stream per request; add a projection before engagement volumes grow large.

## Not built

Native iOS screen; document upload with server-side hashing (verification is a person comparing hashes); market data feeds; precedent-transaction and asset approaches; option-pricing and waterfall allocation for complex capital structures; calibration to a transaction price (IFRS 13.64); an approved-value-to-journal proposal through Q-Kuber Ops; signing reports with a platform key (the report hash is bound in the approval event).

## Validation

```sh
pnpm typecheck
pnpm --filter @kuber/web check
pnpm exec vitest run tests/valuation.test.ts tests/valuation-engine.test.ts tests/web-valuation.test.ts
KUBER_VALUATION_POSTGRES=1 pnpm exec vitest run tests/valuation-postgres.test.ts
```

PostgreSQL tests use `TEST_DATABASE_ADMIN_URL` through `startCell`, create disposable databases and cover signed routes, RLS, migration defaults, licence persistence, concurrent retries, the execute-review-approve path, expiry and downgrade.
