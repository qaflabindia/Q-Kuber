# Modular autonomous SDLC engine specification v0.1.0

Status: proposed. This specification owns generic engine behavior. Consuming projects own their domain semantics. The engine may generate code, content, instructions, workflow composition or adapters; automatic installation depends on its scoped authority envelope and independently verified evidence.

## 1. Public integration contract

Supply a ProjectProfile containing project/scope identity, requirements source, repository reference, supported capabilities, provider bindings, model profiles, trusted acceptance contracts, compatibility rules, release environments, telemetry and authority envelopes. A provider binding identifies a typed port implementation with its exact version/digest and granted permissions. The engine has no ambient host credentials.

Public operations are submit_change, inspect_job, cancel_job, list_capabilities, execute_task, propose_candidate, evaluate_candidate, release_artifact, activate_release, suspend_release and restore_release. Requests carry authenticated scope, correlation/idempotency key, expected revision and authority reference. Results carry outcome, authoritative evidence and stable error codes. Inspecting a job never advances it. Polling is optional; subscribers can consume recorded lifecycle events.

All project domain functionality enters through capability packages and tool adapters. Accounting, legal, healthcare, ecommerce or other subject rules do not belong in the engine. A domain validator can reject a change independently of a model's confidence or a provider's successful build status.

The consuming application owns the user conversation and development request. The harness is its execution engine; specialist selection and isolated coding workers do not require a second user-facing agent. The [interactive coding contract](capabilities/coding/SPEC.md) adds an inspect/edit/check/repair generator behind the existing port.

## 2. Modules and dependency direction

| Module | Owns | Depends on |
| --- | --- | --- |
| contracts | Portable types, schemas, errors and adapter interfaces | None |
| coordinator | Durable jobs, stage transitions, leases, idempotency, cancellation and budget accounting | contracts and injected ports |
| capability_catalogue | Manifests, compatible contracts, exact dependency resolution and installed versions | contracts |
| harness_runtime | Shared execution interface, selected base/specialist instance, context and tool loop | contracts, catalogue and tool/model ports |
| evolution | Candidate generation, proposal/probe/composition and hypothesis/attempt records | contracts and injected search/execution ports |
| evaluation | Trusted suites, discovery/holdout separation, cluster and inherited regression evidence | contracts and evaluator/runner ports |
| release | Artifact eligibility, signature/compatibility verification, deployment receipts, canary, revocation and restoration | contracts and artifact/deployment/observation ports |
| learning | Scoped execution history, reviewed design/routing lessons, consent and retention bindings | contracts and storage ports |
| providers | Optional repository, workspace, runner, registry, model and deployment adapters | contracts and provider-specific dependencies |

The coordinator calls module ports; modules do not import the coordinator or each other's databases. Shared enforcement includes authentication, authorization, schema validation, effect dispatch and evidence recording through injected services. These execute outside overridable harness methods. A provider cannot expand the caller's grants. A minimal deployment can compose modules into one process; worker or release isolation follows execution authority rather than language/package count.

## 3. Required ports

Repository: read/pin, branch/apply, compare and merge at expected target. Workspace: provision/start/stop/inspect/delete. Runner: schedule/watch/cancel, exit status and retained logs. Validator: trusted suite resolution, exact-tree results and independent domain checks. Artifact: publish/read/verify/revoke by digest. Deployment: stage/activate/observe/suspend/restore with receipts. Model: versioned structured requests, usage and cancellation. Storage/events: durable append and atomic expected-revision updates. Identity/secrets: scoped identity, stage credentials and revocation. Telemetry: required observations and freshness.

Each port declares request/result schemas, authority, idempotency, timeout, retry conditions, cancellation acknowledgement and error semantics. Use capability discovery to reject unsupported operations before a job starts. Missing capabilities produce UNSUPPORTED_PROVIDER; missing or expired authority produces AUTHORITY_REQUIRED; exhausted budget produces BUDGET_EXHAUSTED; stale revisions produce STALE_REVISION. An adapter timeout never implies a remote mutation did not happen: reconcile by idempotency key before retry.

## 4. Harness representation and evolution

A base harness and its specialists implement prepare_context, plan, interpret_observation, verify_result and explain_result. A specialist pins its parent and declares applicability, editable seams and inherited acceptance obligations. A child reuses parent strategy code; mandatory authorization and verification execute independently. Reject cycles, incompatible parents and unresolved digests. A parent update creates a new lineage and reruns affected descendant checks.

The router receives the task, authorized capability catalogue, frozen lessons and an observable read/simulation trajectory. It returns an installed compatible harness ID and reason. Invalid or unsupported selection falls back to the base; a missing valid base returns NO_ELIGIBLE_HARNESS. Selecting a specialist does not create extra agents or grant tools. The underlying model is fixed and recorded per evaluation job; provider/model changes have their own conformance evidence.

Candidate search is replaceable. A Harness² adapter can implement propose/probe/compose; another search method uses the same contract. OO-Harness provides the specialization pattern, while its original study freezes learned harnesses before held-out evaluation. Generating candidates continuously during operation is an engine extension and must pass the lifecycle below.

## 5. SDLC and deployment

The [SDLC capability specification](capabilities/sdlc/SPEC.md) owns exact stage and release-eligibility helper behavior. The coordinator binds those transitions to authenticated provider results, fixed acceptance contracts and durable attempts. Event records link change intent, capability contract, source tree, parent harness, model/prompt, evaluator, artifact and installation receipt.

New need → authorized intent → pinned workspace → bounded generation/search → independent evaluation → exact-revision merge → retained signed artifact → staging/canary → eligible release → observation. Failed attempts can retry within budget; cancellation and revocation reject late output. A release controller can restore a verified compatible previous artifact without an LLM decision. Work completed before a worker crash is recovered by recorded stage identity and reconciled external receipts.

The application runtime uses installed versions while a separate worker develops candidates. Build once; promote the identical digest. Pin in-flight tasks. Apply scoped eligibility updates atomically with expected-incumbent checks. Incompatible schema/data migrations have explicit compatibility and recovery plans. An application/code restoration does not reverse external business effects; the consuming project's domain compensation workflow does that.

## 6. Autonomous authority

A preauthorized envelope specifies change classes, allowed artifacts/seams/tools, independent checks, resource/cost limits, release scope, canary and rollback rules, expiry and issuer. It may allow a qualifying job to complete every SDLC stage automatically. Absent authority or a failed mandatory gate blocks progression; do not replace the gate with a request for a model's approval.

Protect the engine's root policy, evaluator, acceptance fixtures, release identities and credential issuer from the candidate workspace. Changes to these contracts follow a separate root release process. Authoring, validation and deployment have distinct identities. Sandbox restrictions and egress are enforced by the worker platform. Holdout answers and other projects' lessons are not candidate inputs. Scope/version the learning store, and retain failed as well as accepted attempts.

## 7. Shipping and reuse

Distribute the engine contract/template, validated engine runtime, initial capability/operator set and release client. A project adds its profile and adapters. Host the evolution/control services centrally, self-host them or disconnect them according to the profile; installed capabilities continue under their normal operational contracts. No model or evolution service availability is required merely to retain the previous eligible implementation.

Keep the engine independent of a particular Git service, cloud, database, LLM provider and industry. Provider replacements pass the same port conformance cases. Profiles configure differences without forking the engine. Version public contracts; retain old artifacts for replay. Preserve upstream attribution when adopting code, and record exact source digests for the reference implementations.

### Provider and worker conformance

A provider chain records the model that supplied the candidate. It may switch providers on
transport, authentication, quota or server failures within the original job budget. Cancellation,
invalid candidate serialization and failed acceptance checks must not trigger a second-provider
bypass. Credentials are supplied by the host and excluded from source, reports and worker environments.
A project may prohibit source submission and require a local transformation; its adapter must enforce
that profile before choosing a generator.

A container worker receives only candidate files and test inputs. Expected outputs remain in the
trusted evaluator. Disable network, writable root/source mounts and elevated privileges; bound time,
processes, memory, CPU and output. Cancellation must remove the worker, not merely its client process.
Bind every result to the candidate tree and pinned oracle.

## 8. Acceptance

Independently validate portable fixtures, required-check resolution, exact-tree binding, isolated workers, parent/descendant compatibility, scope denial, cancellation and late outputs, durable restart, concurrent target changes, package signatures, canary failure and restoration. Prove at least one fully autonomous authorized change and one failure/recovery drill for a consuming project. Report module and provider conformance separately. A passing normalized lifecycle fixture is not evidence that deployment or isolation is implemented.
