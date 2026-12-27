# Finance execution routing contract

Version 0.1.0 — proposed. No runtime adapter is implemented by this package.

The normative architecture is Agent Design §2.7–2.9. This package defines portable acceptance examples for the AGT-10/12/13 implementation gates. It does not replace the GL, policy, Operations, payment or reporting contracts.

A trusted resolver supplies capability identity/version, authorized scope, required action class and mechanism, policy requirement/status, current authority, evidence freshness, accounting-period eligibility, remaining work budget and any unresolved external effect. Model output cannot supply or override these trusted facts. Capability lookup precedes routing; action class is never inferred from an agent's self-description. Skill access mode is deliberately non-authoritative.

`tests.yaml` is a YAML-compatible JSON document. Each case overlays `defaults` with `input` (shallow field merge). A future implementation returns exactly the expected normalized disposition:

- `execute_operator`: dispatch an eligible deterministic read/calculation; completion still requires its validated output.
- `invoke_model`: interpretation is eligible within budget; it cannot create a financial effect or mark the task complete.
- `execute_domain`: dispatch a specifically preauthorized A2 effect through the domain service; acceptance still requires a valid receipt and financial checks.
- `wait`: retain the task and name the blocking reason/next actor. No effect is authorized.
- `deny`: reject the requested authority or prohibited action. No effect is authorized.
- `reconcile_external`: do not resubmit; inspect the prior effect with its authoritative idempotency/reference contract.

Order: deny invalid scope/authority; hold missing capabilities; apply required effective approved policy and period checks for effects; reconcile unresolved prior effects before any new submission; hold stale evidence; require designated human approval for A3; route eligible deterministic work without consulting a model; enforce reasoning budget and provider availability for interpretation. Every case produces an audit receipt. A valid context includes the selected accounting range and independent posting date; a range change never unlocks a posting period.

The disposition helper alone is not an execution authority. The domain dispatcher must repeat current policy, permission, segregation-of-duties, period/residual, version and idempotency checks at the effect boundary. A passing fixture run would prove routing behavior only. Durable restart, authority races, receipt reconciliation and real domain acceptance require integration tests under existing requirements.

Implement locally in the chosen language, generate tests from the fixtures, run the inherited finance regressions, and retain exact-source evidence. Candidate workers may not edit trusted expected outputs. Kuber source may not be submitted to model providers. Do not activate A2/A3 extensions from this specification without the prerequisite delivery gates.
