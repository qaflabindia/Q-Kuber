# Autonomous SDLC specification v0.1.0

Status: proposed contract; a local prototype implements the portable helpers and a subset of the coordinator/provider behavior. The implementation language and backend are replaceable. Exact financial behavior remains in capability specifications and kernel contracts. This package defines how a running installation can obtain a new validated capability or application release.

## Operations

| Operation | Contract |
| --- | --- |
| propose_change | Convert a need and cited observations into a structured intent: desired outcome, requirements, scope, input versions, affected artifacts, authority envelope and acceptance references. Return missing facts as blockers. No production effects. |
| prepare_workspace | Create an isolated checkout of the pinned source with declared dependencies, toolchain, scoped credentials and limits. Repeated job/attempt keys recover the same operation or its recorded outcome. |
| generate_candidate | Use the capability specification and discovery evidence to produce a patch/content release, proposed tests and instructions. Preserve independent acceptance fixtures and protected kernel paths. Record model/prompt/source versions. |
| evaluate_candidate | Run a protected pipeline against the exact candidate tree; collect required checks, independent domain results, inherited regressions and resource usage. A candidate cannot designate its own result authoritative. |
| advance_change | Apply the lifecycle transition table below to a validated event. Preserve prior events and reject out-of-order, stale, unauthorized or post-cancellation events. |
| eligible_release | Resolve the required check set from trusted policy, then match all check records to the exact tree, parent and oracle. Every mandatory check must pass without skips before eligibility. |
| activate_release | Verify artifact digest/signature, scope, compatibility, current incumbent and rollout authorization. Switch eligibility atomically, pin in-flight tasks, retain the previous artifact and record the installation receipt. |
| stop_or_restore | Cancel attempts and revoke expiring credentials; reject late output. Suspend affected eligibility and restore a verified prior release. Financial history stays immutable; domain corrections are separate tasks. |

## Lifecycle

`requested → authorized → candidate_ready → validated → merged → packaged → canary → active`.

Each adjacent transition requires its named trusted event: `authorize`, `candidate_built`, `checks_passed`, `merge_verified`, `artifact_verified`, `canary_started`, `canary_passed`. The state service checks the authoritative record before applying an event; an LLM assertion is not evidence. Generation/evaluation retries are attempt records on the job and do not skip lifecycle stages.

From any state before active, `cancel` moves to cancelled after authorization to cancel; the controller also records cleanup/termination acknowledgement. From active, `suspend` moves to suspended. From suspended, `restore_previous` moves to rolled_back only if the prior artifact is available, verified and schema-compatible (`prior_verified` in normalized fixtures represents all three checks). A missing prior artifact leaves the release suspended and returns NO_PRIOR_RELEASE. Other out-of-order transitions return INVALID_TRANSITION. Duplicate event IDs replay the original outcome; a changed payload under the same ID returns EVENT_CONFLICT. Cancellation races and incumbent/source revisions are resolved atomically by the state store.

## Deterministic fixture boundary

The portable `advance_change` examples operate on a normalized state and an event already authenticated and validated by the adapter. They return the next state only. All unlisted transitions return INVALID_TRANSITION. The `canary_passed` event is accepted only after the required domain and observation-window checks are complete; the pure transition helper cannot establish that fact.

The `eligible_release` examples take an exact tree digest, required check identifiers, and normalized trusted check records with id, tree and outcome. Return eligible true only if each required identifier has exactly one record for that tree and outcome passed. Missing, failed, skipped, duplicated or wrong-tree records make the release ineligible. Extra unrelated records do not substitute for a required identifier. A trusted controller supplies the required set from protected policy; user/model-provided empty checks cannot waive it. These examples establish the acceptance boundary, not cryptographic verification.

## Generation and runtime evolution

The LLM may propose specification refinements and code. The baseline specification, oracle and authority envelope are read-only during a candidate attempt; changing them uses a separately authorized contract release and independent review. Prefer declarative packages and existing operators. Retain any generated code, dependency lock and build evidence instead of regenerating deployed versions on every request.

Use Harness-style workspace/pipeline/merge/artifact adapters, Harness² candidate search where appropriate, and OO-Harness shared/specialist execution strategies. The SDLC package's contracts take precedence over provider defaults. Task models, routing and accounting content are versioned inputs. Evolution while the application runs means asynchronous development and validated version activation; an installed process does not rewrite its own active financial transaction.

## Effects, isolation and failure

Use separate authoring, evaluating and releasing identities. Deduplicate work by job and stage attempt; enforce scope, budget, timeout and cancellation outside the LLM. Keep raw production data outside workspaces unless the scope explicitly permits an approved copy. Do not expose acceptance holdout answers to candidate generation or routing.

Before activation, verify the actual merged tree, signed artifact, compatible parent dependencies, canary results and expected incumbent. Expired authority, a stale target, unavailable telemetry or missing previous artifact prevents activation. After suspension, application/data rollback follows schema compatibility and domain rules. A code rollback never deletes posted events or issued reports.

## Completion

A successful job has a retained source/content artifact, exact revision-bound acceptance evidence, authorized release decision, installation receipt and observation result. A failed/cancelled job has a reason, preserved attempts and cleanup result. See VERIFY.md for provider and failure-path acceptance beyond the portable examples.
