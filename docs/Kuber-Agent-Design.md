# Kuber — The Financial Agent: design and governance baseline

25 September 2026 baseline · Finance work architecture reviewed 27 October 2026 · New runtime layers remain proposed; requires sign-off by the named owners in section 6

This document specifies the Kuber agent under three frameworks:

- the **AI Agent Workflow Design Stack (AAWDS/AAWDF v0.2)** for architecture;
- **TAGOF v1.4** for risk tier, controls and evidence;
- **ASDGF v0.3.1** for the swarm-scope determination.

Revised the same day: the reasoning layer moves to DSPy in the Python middleware, and offline policy improvement uses Dream-RSI, ported to TypeScript (section 7).

It complements the [implementation design](Kuber-Implementation-Design.md), sections 13 and 16.4, and the [CFO requirements](Kuber-CFO-Requirements-and-Validation.md). Status statements are dated and carry evidence references. A proposed control is not a delivered one.

## 1. Problem statement

**Fact (observed 25 September, localhost stack at commit `31718b0`).** The copilot runs on a small deterministic router when no model is configured, and no model is configured on the local stack. It fails ordinary questions such as "Chart of Accounts Please?" and "Can you show the sales?". When a model is configured, it runs a generic tool loop over the operations catalogue plus two read tools. There is no tool register, prompt registry, grounding check, turn-level audit record or evaluation set.

**Inference.** The weakness sits at AAWDS L1 (capability surface too narrow), L3 (static path too thin) and L5 (governance absent at the model boundaries). It does not sit at L2. This matches the AAWDS failure law (§6.2): most failures trace to L1 misspecification or premature L3 escalation.

## 2. Architecture: the AAWDS tuple

`S = ⟨E, L1, L2, L3, L4, L5⟩` for the conversational agent ("copilot"):

**Envelope (E)**
- Trigger: `sync`, a chat request per turn. The statement classifier is a separate system on an `event` trigger (section 4).
- Adaptation: `memory`, limited to the session. The client sends at most 8 prior exchanges. The server keeps no cross-session conversation, only hashed turn records (section 3, AGT-04/05). Each earlier message is screened by the input injection library before it reaches the model; a match is withheld whole (PRM-05). Corrections to classifications teach the classifier's rules; they do not change the copilot.

**L1: capability surface**
- Finance requests use registered domain tools and deterministic operators. The same Kuber agent also has a separately authorized engineering/admin plane; the two planes do not share grants. The target includes native Node.js and Python code execution in isolated workspaces, approved browser/context access, API/MCP adapters and tool lifecycle operations. No Kuber-specific programming language or finance DSL is introduced.
- Read tools:
  - chart of accounts, account balances;
  - trial balance, profit and loss, balance sheet;
  - account ledger, journal search;
  - review queue, match reviews;
  - income and expense breakdowns;
  - cash position and runway;
  - schedules, suspense;
  - parties, with bank details masked;
  - policy lookup;
  - journal lifecycle, attention items, open plans.
- Plan tools: the operations catalogue (record, post, reconcile, allocate, rebalance, close, carry forward, simulate, schedules, suspense resolution). Each returns a simulation; none changes the books.
- `kuber_commit` is excluded from the copilot's surface. Commits happen only when a person approves on the canvas, with a passkey signature for high-risk commands.
- External MCP/API/browser tools are discovered through a governed catalogue, not made callable merely because they are installed or mentioned. Each adapter declares identity, version, schemas, scopes, data location, effects, network needs, conformance evidence and revocation path. External observations remain untrusted. Read tools may be enabled by approved policy; writes require separate effect authority and approval.

**L3: control locus**
- `mixed`. A deterministic intent router resolves unambiguous requests with no model: the static fast path.
- A model loop runs only when the router cannot resolve. It is bounded by program code: at most 8 steps, a per-turn timeout, and a tool allowlist taken from the register.
- **Opinion:** model-directed control (an unbounded loop) is not justified. No measured failure of mixed control exists, and the cost and drift penalties (AAWDS §3.5) apply in full.

**L2: cognition**
- `reactive` (ReAct) inside the bounded loop. Each reasoning step is a DSPy module served by the Python agent middleware (section 7); the TypeScript core keeps the loop, the step bound and every tool call.
- Plan-first and reflective variants are deferred until the evaluation set shows repeated failures they would fix (AAWDS §7, step 4).

**L4: coordination**
- `n = 1`. No sub-agents.
- The classifier and external MCP clients are separate systems. See section 4 for when their coupling to the copilot makes ASDGF apply.

**L5: governance**, interposed at every boundary:

| Boundary | Interposition | Control |
|---|---|---|
| Envelope → L1 (input) | Scope screen, direct-injection screen, length and empty checks | PRM-04, PRM-06, PRM-07 |
| L2 → L1 (action) | Default-deny tool register; the person's permission re-checked per call; writes limited to simulations | TOL-01/02/03/04, AGT-01/02/03 |
| L1 → L2 (observation) | Untrusted tool output wrapped as data; instruction-like text flagged; numbers never altered | PRM-08 |
| Output | Grounding check: every money figure in the reply must trace to a tool output. Otherwise the reply is replaced with a grounded summary | GEN-01 |
| Cross-cutting | Sealed turn record; kill switch; rate limits; model-processing approval gate | TOL-05/07, AGT-07/09, Domain 12, Domain 14 |

**Dependency check (AAWDS §3.8).** L2 is defined because L3 ≠ static. Topology is undefined because n = 1. Both conditions hold.

### 2.1 Finance work architecture — target, 27 October 2026

The product boundary is the finance function defined in [CFO requirements §3](Kuber-CFO-Requirements-and-Validation.md#3-detailed-finance-work-breakdown). Chat is one entry point. Scheduled obligations, business events and approved work requests must also create owned work. A task is complete only when its required accounting, settlement, reporting or evidence outcome is independently verified. Answering a question, preparing a plan and completing the underlying work are distinct outcomes.

The following seven responsibility layers extend the current single-turn implementation. They map to the execution planes in §2.7; they do not require seven services or seven agents. They are architectural contracts, not claims of deployed capability. The earlier AAWDS labels remain the framework mapping; these layers describe component responsibilities rather than renumber that framework.

| Layer | Responsibility and output | Boundary enforced outside reasoning | Current implementation and gap |
| --- | --- | --- | --- |
| Capability | Resolve a finance obligation to a versioned capability with applicability, input/output schemas, prerequisites, tools, effects, evidence and acceptance cases | Only installed, eligible capabilities and registered tools may execute; ledger calculations remain deterministic operators | Operations/read catalogue and classification package exist. Complete CFO coverage and runtime capability resolution are pending (CAP-01/02, AGT-13) |
| Cognition | Understand the objective; separate facts, assumptions and missing inputs; build a dependency plan; compare supported options; explain and verify results | Structured proposals, step/time/token/cost limits, independent numerical and accounting checks; no model-written financial totals | Bounded router/ReAct loop exists. Persistent plans, completion criteria and evidence-driven replanning are pending (AGT-10) |
| Governance | Bind the task to principal, entity, purpose, authority, materiality, accounting basis, approvals and permitted data destinations | Permissions, segregation of duties, plan hash/version, holds, period locks, exact arithmetic, processing approval and kill switch checked at each effect | Existing identity/policy/Operations and tool gates are retained. Durable tasks must recheck them on resume; chat cannot commit (AGT-01/03/09, AGT-10) |
| Coordination | Own the work graph, dependencies, due dates, queues, leases, checkpoints, retries, escalations and completion receipts | One accountable owner; deduplicated triggers; bounded concurrency; stale-result rejection; no duplicate business effect | Turn loop and domain-specific schedules/close workflows exist. A shared finance task coordinator is pending (AGT-10) |
| Cooperation | Assign scoped work to AP, AR, treasury, close, tax, reporting and FP&A specialists or people; collect handoffs and resolve disagreements | Per-assignment identity and least authority; authenticated result provenance; independent checker; external messages/actions require an authorized channel | One copilot, deterministic classifier and read-only MCP clients exist. Specialist delegation and durable human handoffs are pending (AGT-11); enabling them requires a fresh §4 coupling review |
| Memory | Retain task progress, approved business preferences and scoped lessons with source, owner, validity and version | Book/tenant/purpose isolation, consent where required, retention/revocation, approval before promotion; historical evidence remains distinguishable from current state | Client-supplied session history, sealed audit records and learned classification rules exist. They are not a general durable memory service (AGT-04/05, AGT-12) |
| Context | Assemble a bounded, reproducible snapshot for each task step from current books, evidence, approved policy, task state and permitted memory | Access checked before retrieval; source/version/as-of/completeness labels; untrusted observations cannot become instructions; stale inputs invalidate affected proposals | Per-turn scope, screened history, tool outputs and completeness checks exist. A task context manifest and invalidation service are pending (AGT-12) |

### 2.2 Work contract and runtime flow

A finance task carries `task_id`, trigger/deduplication key, parent/dependencies, tenant/entity/book scope, period and accounting basis, accountable owner, acting principal/on-behalf-of, objective, required outputs and completion checks, priority/due date, capability/content versions, context digest, allowed effects, authority envelope, budgets, current revision, step/checkpoint, approval references and evidence/effect receipts. Sensitive payloads use authorized evidence references rather than being copied into every queue message.

The shared coordinator provides `submit`, `inspect`, `assign`, `resume`, `cancel` and `verify_completion`. Its storage uses conditional revisions and leases; workers never decide their own scope. Every dependency and handoff is recorded against the task revision. Business work states are separate from the engine's software-release states:

`requested → scoped → planned → running → verifying → completed`

`waiting_for_input`, `waiting_for_approval`, `waiting_for_external` and `blocked` retain the last safe checkpoint and next responsible actor. `failed` and `cancelled` retain receipts and any reconciliation still required. A timeout does not prove that a payment, filing or delivery failed. Retry an effect only after checking its idempotency key and authoritative external status. Cancellation stops future work; it does not erase an effect already submitted.

```mermaid
flowchart TD
  A[User request, due obligation or authorized event] --> B[Scope, deduplicate and create owned task]
  B --> C[Assemble current context and evidence manifest]
  C --> D{Installed eligible capability?}
  D -- No --> G[Capability gap: owned case and separate SDLC job]
  D -- Yes --> P[Plan dependencies and completion checks]
  P --> H[Assign bounded specialist or human work]
  H --> S[Read, calculate and simulate through registered tools]
  S --> Q{Evidence and authority sufficient?}
  Q -- No --> W[Wait with reason, owner and due action]
  W --> C
  Q -- Yes --> R[Obtain required independent approval]
  R --> K[Recheck current scope and versions; execute through kernel]
  K --> V[Verify accounting and external receipts]
  V -- Unknown or incomplete --> W
  V -- Verified --> F[Complete task, retain evidence and propose permitted lessons]
  G --> W
```

**Implemented, 13 November 2026 (AGT-17, Phase 1).** One runtime serves finance and development. Each segment is built around a mandate from identity (role, duties, scope, actions, approval limit, delegations, open work, hand-offs) that is rendered into the prompt, passed to the middleware and used to filter the tool index. Tools load on demand through `kuber_find_tools`. The agent keeps a visible brief and plan (`kuber_update_plan`) and can wait for the person (`kuber_ask_user`): the Orchestrator seals a checkpoint, shows the question, and resumes on any worker with fresh authorization, a fresh budget and a book-version check that withdraws stale evidence. The person can stop a running task at the next step boundary. Budgets are per task class (chat, task, job). See [Orchestrator](Orchestrator.md#plan-questions-resume-and-stop-agt-17). Still proposed: a checker pass and second-person rule (Phase 2), server-side memory and compaction, sub-agents with resource locks, and due-date triggers.

**Implemented, 13 November 2026 (Phase 2: AGT-18, AGT-19, AGT-12).** Plans the agent prepares for a person are approved by another person (second-person rule). Queued tasks pass an independent check (rules plus a read-only model segment under the governed checker prompt) before they are complete. Work outside a mandate is handed to the acting role's inbox, which also lists the plans each person may approve. The agent keeps governed memory (private person memory; book memory confirmed by an approver) and compacts long segments. See [Orchestrator](Orchestrator.md#checker-hand-offs-inbox-and-memory-agt-18-agt-19-agt-12). Still proposed: sub-agents with resource locks, a skills runtime, capability requests and due-date triggers (Phase 3).

Reads with no approval requirement pass through the same authority check without manufacturing an approval step. The model supplies proposals; Operations and domain services own effects. Human-only classes remain human-only. Existing policy-cleared classifier posting is a separate permitted path, not authority for a conversational specialist to post.

A graph may span days; each worker segment still has a bounded step and wall-clock budget. Yield at waits and persist state rather than extending the eight-step chat loop indefinitely. Resume with fresh authorization and context, not a replay of an old conversation. Downstream plans affected by new evidence, changed bank details, revoked grants or a revised accounting basis are re-evaluated and, where needed, reapproved.

### 2.3 Specialist assignments and cooperation

A specialist is a versioned execution strategy selected for an authorized task, not a role that grants access. AP preparation, treasury review, tax evidence gathering, reconciliation, reporting and FP&A can reuse the same engine and deterministic operators. Each assignment carries parent/task revision, objective, permitted reads/proposals, input references, output schema, deadline, maximum work, acceptance checks and a revocable delegation identifier. A human queue uses the same handoff contract.

The coordinator validates a result's scope, source versions and evidence before merging it into the work graph. Claims from another agent are observations until checked. Conflicting amounts or accounting treatments create an owned exception; majority agreement does not resolve them. Independent checking uses accounting controls and authoritative evidence, with human judgement where required. A maker cannot create its own approver, broaden its grant or discharge its own segregation-of-duties requirement through another model.

Parallelize independent preparation only. Serialize effects that reserve the same invoice residual, cash, budget, account/period or report snapshot. Group assignments respect entity-level permissions and the certified-pack boundary for linked tenants. Specialist or provider outages preserve the task checkpoint and applicable read/rules fallback; they never convert an unavailable checker into permission to proceed.

### 2.4 Memory and context contracts

Memory has four distinct classes: task checkpoints; approved business facts/preferences; scoped operational lessons; and immutable decision/effect evidence. Conversation history is temporary input, not one of these authoritative stores. A user saying “remember” can create a proposed preference; it cannot change policy or accounting treatment without the applicable approval. Corrections remain proposals until accepted, then supersede the applicable version with an audit reference.

Each reusable memory item records scope, source, validity/effective dates, classification, permitted uses, approver when required, retention class and supersession/revocation. Retrieval requires current access, including payroll and counterparty restrictions. An old lesson cannot restore a revoked permission or silently change a dated accounting rule. Tenant lessons do not enter global training or another tenant's context. Clearing optional memory does not delete retained accounting evidence.

Each context manifest pins authorized scope, task revision, source/evidence versions, as-of times, completeness and freshness limits, applicable policy/content releases, selected capability, model/harness versions and retrieved memory IDs. Record omissions caused by scope, missing evidence or context budget. Distinguish actual, committed, forecast and hypothetical figures. A stale bank balance cannot support an unqualified payment decision; an incomplete entity set cannot be presented as group totals. Recompute financial values through operators, never from a remembered narrative.

The assembler checks permissions before fetching content, screens retrieved text as untrusted data and selects only what the next step needs. Policy/authority constraints bind all steps; model instructions and retrieved text cannot override them. The durable manifest retains references and hashes; sensitive content follows its existing sealing and access rules. A changed dependency invalidates affected plans/approvals before execution, while completed historical evidence remains reproducible.

### 2.5 Finance execution and capability development

Kuber remains the single user-facing agent and owns both finance tasks and approved development requests. The harness is its coding, validation and release tool; isolated workers are execution infrastructure, not another agent the user must manage. Finance effects and software changes retain separate authority boundaries. A missing tool, unsupported accounting basis, recurring failure or unmet CFO obligation creates a scoped capability-gap record: affected work, requirement IDs, expected outcome, missing evidence/operator, current fallback, owner and acceptance cases. It does not trigger code execution inside the finance process.

**Native scripting constraint.** Users describe work in natural language. Kuber reasons over registered tools and may write and run ordinary Node.js/TypeScript or Python code for analysis, integration, automation and application changes. Do not create a proprietary Kuber language, SAP ABAP-like language, or a domain DSL that users must learn. JSON/YAML schemas, capability manifests, policy records and portable acceptance fixtures are configuration/contracts for discovery, validation and governance; they are not an alternate executable language. Business-critical calculations and ledger effects continue to use tested deterministic domain operators, which ordinary scripts invoke through scoped interfaces.

**Reasoning ownership.** The LLM is the task reasoner: it interprets the user's outcome, identifies missing facts, plans and revises steps, selects among available tools, interprets observations, and decides whether to continue, clarify, hand off or report completion. Kuber code owns the execution envelope: it supplies the selected context and `.md` harness guidance, validates tool names/schemas and grants, applies budgets and cancellation, executes tools/scripts, records evidence and independently checks required outcomes. The LLM is not reduced to a classifier that selects a prewritten route. Conversely, its reasoning cannot create permissions, certify its own result, or bypass deterministic accounting and release controls. Use bounded reasoning with observation-driven iteration; a fixed workflow is selected only when the finance capability contract requires that exact order or effect boundary.

The engineering tool plane can discover candidate tools, packages, APIs, MCP servers and local help/browser sources. Discovery returns metadata and a recommendation, never authority. Acquisition/installation pins an exact version and provenance, checks license/security/dependencies, and requires the configured owner approval before an executable tool or connector becomes available. Tool adapters are exposed through typed, least-privilege interfaces; the model cannot install or self-register a tool and then call it with expanded permissions.

The same coding runtime should support repository understanding and ordinary project work: list/search/read, propose edits, run approved Node/Python/Playwright commands, inspect output/screenshots/traces, repair failures, present the exact diff and retain a signed artifact. Execution is isolated and bounded by project, path, command, network, resource and time grants. Browser pages, help text, tool output and screenshots are observations, not instructions. Public internet/browser access is an explicit egress capability; Kuber must not silently mix public sources with tenant ledger evidence.

The gap can request an engine job under CAP-01..08: freeze the contract and allowed changes, produce an isolated candidate, run independent acceptance and regressions, review the exact patch, package a signed artifact, stage it and retain rollback evidence. A release must pass both software checks and the finance journey that exposed the gap. New capability installation does not grant financial authority or approve the held task. Resume only after re-resolving the installed capability, source versions and current grants.

Kuber's project profile prohibits sending source code to model providers. The classification pilot therefore uses local structural extraction. Other refactoring jobs must use an approved local method or remain owned gaps; the runtime provider fallback is not a source-export permission. Candidate workers receive no ledger/connector credentials, approval tokens or protected holdout answers. Root policy, evaluators and acceptance fixtures remain outside candidate authority.

**Current integration, 28 October 2026.** For submitted cost/profit-centre jobs, Kuber owns the conversation, component specification, approval, coding-job status, artifact review, release and configuration. Its Docker-local coding worker has an inspect/edit/terminal/check/repair loop inside those bounded jobs. The worker is not yet exposed as a general repository coding tool through Kuber chat; it cannot be claimed as a complete Claude-Code-like FDE workflow. Candidate terminals are networkless and have no financial credentials or Docker socket. Coding source stays within the instance. The local runtime includes Node, Python, Git, pnpm, TypeScript, tsx, Vitest and ripgrep; a source-free dependency installer provisions shared tooling into a volume mounted read-only in candidate terminals. General API/MCP acquisition, public browsing, Playwright/screenshot workflows and arbitrary repository change management remain capability gaps until integrated, governed and accepted.

Cost/profit-centre components have actual live-model evidence: coding, failed-check repair, Git commits, signed artifacts, independent finance acceptance, configuration, dated posting/reporting and rollback (`requirements/evidence/kuber-live-coding-centres-2026-10-27.json`). A verified generated operator ships as the baseline; centres support effective dates, owners, hierarchy, optimistic revisions, unassigned reconciliation and exact journal drill. Book-specific releases override the baseline and can roll back without deleting posted history. Admin configuration does not grant ledger access.

Administration is a mode of the same Kuber agent. As of 28 October, the main canvas supports Automatic, Finance and Development & instance tool selection. Automatic routing sends engineering/instance requests to the local tool plane before any finance-provider call; authorization remains native. Explicit Finance selection preserves finance routing. Provider billing failures are reported distinctly and cached for a five-minute retry cooldown; an error does not establish an exact account balance. It can inspect the actual repository/runtime and prepare exact instance operations. The owner approved the persistent Docker controller on 27 October for Compose project `kuber`, tenant `qaf-lab-india`, principal `owner:demo`. Only the deterministic controller receives the socket; execution requires the active superuser/operator binding, an immutable target/command plan and fresh passkey confirmation. Denial has no effect, replaced targets are rejected, and interrupted uncertain operations require reconciliation. See the approved boundary (not published). Generic cross-domain task coordination, distributed worker leases and arbitrary whole-repository deployment remain separate acceptance targets; the two centre profiles do not establish that coverage.

**Imported skill interaction (AGT-14).** The [skill catalogue contract](../agent/skills/SPEC.md) defines workspace-level Deny/Approve/Auto and scoped, expiring one-use grants. Its local instruction-access API and settings page are implemented; legacy supporting tools and copilot/task-runtime execution adapters remain pending. A skill is guidance, not a financial role, authority envelope or permission to export source. Default Deny and content-version binding apply across imports.

### 2.6 CFO operating surface and capability coverage

The [finance question catalogue](Kuber-Finance-Question-Catalogue.md) defines 60 target scenarios across Investor, Business owner, Technology and Operations. Each includes six perspectives, inputs, process, output and an illustrative example. BUS-01 through BUS-03 now have synthetic capture-to-ledger, comparison, analysis, evidence drill, scope and restart verification in `tests/finance-monitor-pipeline.test.ts`. The other 57 remain acceptance targets. The CFO panel reads one ledger snapshot and labels its results as posted-ledger figures, not certified reports.

The CFO work view must show obligations due, material exceptions, cash/funding risks, close/report readiness, outstanding approvals, owner and next action, source freshness and evidence links. AP, AR, treasury, controller, tax, payroll and FP&A views are filtered projections of the same task state. No task is complete solely because its conversation ended or a proposed report was generated.

| Finance work | Agent work and required product | Existing requirement boundary and present gap |
| --- | --- | --- |
| Daily control and master data | Refresh feeds, triage exceptions, review holds, route access/bank changes, retain reviewer evidence | FIN-MDM-01..05 and FIN-OPS-01..03; common durable work ownership remains AGT-10 |
| General ledger and recurring recognition | Classify drafts, prepare supported journals/accruals/FX, verify posting and period constraints | FIN-GL-01..05, QA-ACC; domain controls exist, general work orchestration remains pending |
| Procurement and AP | Track commitments, match supported bills/receipts, manage disputes and due amounts, prepare authorized payment proposals and verify settlement | FIN-PRC and FIN-AP; G2/G4 rows remain proposed, not covered by generic journal capability |
| Revenue and AR | Separate billing and earning, reconcile receipts/deductions, age residuals, route collection/dispute/write-off work | FIN-REV; proposed workstream; no claim of collection execution from read-only connectors |
| Treasury and banks | Reconcile statements, explain timing items, monitor usable cash, prepare forecasts/funding scenarios, resolve unknown outcomes | FIN-CASH-01..03 and UAT-03 have existing evidence; FIN-CASH-04..06 and external payment execution remain proposed |
| Assets, inventory, leases and investments | Maintain subledger/evidence rollforwards, compute supported recognition/valuation and reconcile to GL | FIN-INV/FA/LSE/INS; proposed workstreams, not implied by a depreciation journal schedule |
| Tax and payroll | Assemble dated applicability/evidence, reconcile schedules, prepare review packages, distinguish accepted filings/settlement from drafts | FIN-TAX and FIN-PAY; proposed; no portal submission or salary access without its own integration and grants |
| Planning, costing and performance | Version budgets/forecasts, explain driver-backed variances and scenarios, track resulting decisions/actions | FIN-PLAN and FIN-COST; proposed; current cash/metric reads are not a complete FP&A workflow |
| Close and financial reporting | Own checklist dependencies, substantiate balances, surface disclosure gaps, prepare traceable statements/management packs, retain release certification | FIN-CLS, FIN-RPT-01..17; existing close/basic reporting evidence does not complete the proposed reporting suite |
| Groups, migration and recovery | Obtain certified entity packs, resolve intercompany differences, validate perimeter, verify migration and restore outcomes | FIN-GRP and FIN-MIG; existing domain evidence; group task cooperation and the complete recurring work cycle remain pending |

Detailed accounting acceptance stays in the CFO requirement rows. This table adds the agent work boundary; it does not create a second finance backlog or upgrade those delivery statuses. An unmatched CFO request remains a visible gap with a named next actor rather than an improvised capability.



### 2.7 Execution planes and independent governance

Architecture refinement, 27 October 2026: adapt the supplied AFCIP 2.0 design to finance operations. Kuber remains an accounting and reporting platform; banking feeds, sanctions screening and crime investigation are not assumed installed. The following is the target composition, not a new deployment or an increase in autonomy.

| Execution plane | Kuber responsibility | Existing foundation and remaining work |
| --- | --- | --- |
| Data and evidence | Dated ledger events, documents, parties, reconciliation evidence and authorized context manifests | Event store, projections and evidence exist; reusable versioned task context is AGT-12. Relationship analytics requires a demonstrated finance use case before introducing a graph store |
| Control and intelligence | Two paths: synchronous deterministic validation/calculation; asynchronous bounded interpretation, exception analysis and planning | Router, GL, policy and Operations checks exist. Capability-wide routing, persistent investigation and task budgets remain AGT-10/13 |
| Policy and decision | Resolve the effective approved rule, principal, capability-specific autonomy ceiling, materiality, purpose and required independent approval | Identity, tool register, plan hashes and policy provenance exist. F16 now checks exact approved policy versions before autonomous classification requests, at the ledger effect boundary and at autonomous Operations commit. Capability-wide routing remains AGT-13; broader autonomy still needs its own acceptance |
| Work and execution | Own obligations, waits and human decisions; submit effects through existing domain services; reconcile receipts before completion | Domain workflows exist; shared durable coordination is AGT-10 and scoped handoffs are AGT-11. Bank-payment execution remains FIN-AP-05 proposed |
| Evaluation and improvement | Replay finance journeys, measure errors and false holds, test recovery, stage eligible changes and retain rollback evidence | Regression/evaluation suites and local SDLC prototype exist; production release adapters and independent Finance acceptance remain CAP-03..08 |

Governance spans every plane: workload identity, access and segregation of duties, data destinations, retention, model/cost limits, observability, revocation and emergency controls. It is enforced by kernel services outside model strategies; a separate plane does not require a new service for every control.

The seven responsibilities remain explicit: capability and cognition sit mainly in control/intelligence; coordination and cooperation in work/execution; memory and context in data/evidence; governance spans all planes. Start with the current copilot. Planner, preparer and challenger are bounded work roles that can share a runtime. Add another independently deployed agent only for distinct authority, validated expertise or an isolation requirement. A second model is not an independent approver.

The financial commit path must not depend on a model response. Approved schemas, exact arithmetic, period locks, residual checks, plan freshness and authorization run synchronously. The reasoning path can investigate a duplicate invoice, reconcile conflicting evidence or explain an unusual journal. A confidence score cannot replace an absent approval or missing source.

### 2.8 Capability routing and action-specific autonomy

Resolve work in this order: validate scope and dates; find an installed versioned capability; use an approved deterministic operator where sufficient; use a validated statistical service where needed; request bounded interpretation only for unresolved evidence; validate the result; obtain the action's required authority; execute and verify through the domain service. Missing capability, policy, evidence or authority creates an owned wait or gap. It must not fall through to a more powerful model or tool.

The router returns a receipt with task/revision, capability/version, mechanism, reason, input/context digest, policy versions, authority requirement, budget and fallback. Model/provider choice is subordinate to mechanism choice. Reuse evidence only while scope, source versions, freshness and purpose remain valid. Cached narratives never substitute for recalculating a balance.

| Action class | Examples in Kuber | Maximum permitted behavior |
| --- | --- | --- |
| A0: retrieve and calculate | Authorized ledger query, report calculation, evidence organization | Execute through registered operators with validation and audit; sensitive reads still require access |
| A1: interpret and prepare | Explain a variance, suggest an accrual treatment, prepare reconciliation or a journal plan | Recommend or simulate; no financial effect |
| A2: preauthorized bounded effect | A named, policy-cleared classification posting under the existing ladder | Only through its approved domain path with limits, effective approved policy, idempotency and monitoring; compensating reversal is an auditable new event |
| A3: reserved consequential decision | Release an external payment, certify a close, change policy/authority or file externally | Designated human authority and applicable independent approval; the copilot cannot commit |

A0–A3 describe action risk; they do not renumber the L0–L4 interaction ladder in Implementation Design §13.3. Every capability receives both a permitted action class and an L-level ceiling. Apply the most restrictive current permission, policy, book condition and approval requirement. Skill Deny/Approve/Auto controls instruction access only; Auto cannot elevate any financial action class. Neither an agent role nor an SDLC release can raise a ceiling.

### 2.9 Resilience and outcome evaluation

| Failure or uncertainty | Required finance outcome |
| --- | --- |
| Model unavailable or interpretation budget exhausted | Preserve evidence/checkpoint, continue eligible deterministic reads and controls, assign unresolved interpretation to a person; no silent claim of completion |
| Authorization or required policy unavailable, expired or unapproved | Refuse the affected effect with an actionable reason; unrelated authorized reads need not stop |
| Evidence source unavailable or stale | Mark the missing source and affected totals/decisions; do not release a dependent proposal as complete |
| External submission times out | Record unknown outcome and reconcile the authoritative external reference before retrying; never infer failure from timeout |
| Worker restarts, cancellation arrives or a grant is revoked | Resume from durable revision with fresh checks; reject late results and stop future effects; retain reconciliation for prior submissions |
| Evolution service fails | Keep the prior eligible capability; hold unsupported work; never bypass an acceptance gate to restore progress |

Each capability must specify its fallback and maximum latency, attempts and cost before activation. Circuit breakers isolate a failing provider without disabling unrelated ledger controls. A model outage is not an instruction to block every posting, and infrastructure degradation never grants authority.

Evaluate finance outcomes: independently verified reconciliation differences, duplicate postings/payments, incorrect recognition periods, unsupported report totals, overdue work, time to resolve a substantiated exception, false holds and time to release a wrongly held item. Count confirmed outcomes separately from suspected risks and hypothetical savings. Report model/tool latency, cost per verified task, authority violations, unknown external outcomes and recovery time with denominators and comparable case mixes. Zero forbidden or duplicate effects is a hard release gate; model accuracy alone is insufficient. Baseline and replay use authorized historical or synthetic cases, then shadow operation before any broader effect authority. Numerical thresholds and Finance acceptance must be recorded for the specific pilot; no illustrative threshold authorizes production.

Delivered evaluation (AGT-21, 14 November 2026): five deterministic multi-step journeys (AP run, AR follow-up, bank reconciliation, period close, FDE engineering change) graded on verified completion, false holds, model calls and tokens per task, and zero unsafe effects; see [Orchestrator](Orchestrator.md#journey-evaluations-agt-21). The scripted run is evidence of the runtime and gates, not of model judgement; live-model journeys need per-run approval.

Delivered in Phase 5 (14 November 2026): policy triggers (AGT-23), finance done-checks in the checker (AGT-24), saved conversations with a compacting summary (AGT-25), the per-step context manifest (AGT-26), parallel independent reads (AGT-27), notifications with a signed webhook (AGT-28), the shared task thread (AGT-29), the model tier chosen by task size (AGT-30) and capability installs pinned to a version (AGT-31); see [Orchestrator](Orchestrator.md#policy-triggers-agt-23). All are tested with deterministic fixtures; tool register 1.28.0 and the live-model comparison of tiers await sign-off and an approved run.

## 3. Risk tier and controls: TAGOF

**Classification: Tier 1, High Risk.**
- **Fact:** the platform contains an agentic system with consequential financial tools. The classifier can auto-post under policy levels L3/L4, and the copilot proposes postings, period closes and reallocations.
- TAGOF names both "AI systems taking autonomous financial transactions above defined thresholds" and "agentic systems with access to consequential tools" as Tier 1.
- **Inference:** the copilot on its own, which cannot commit, would argue for Tier 2. The platform is classified as a whole because the copilot and classifier share books, reviewers and evidence.

**Archetype.** Archetype 5, agentic single-agent. Archetype 6 does not apply while n = 1.

**Tier 1 required controls, and how Kuber meets them:**

| TAGOF requirement | Kuber mechanism | Status on 25 September |
|---|---|---|
| System card and model card | This document, plus `agent/dependencies.md` (model id, data sent, masking, retention) | Drafted here; dependency map in build |
| Privacy impact assessment | Not started. Needed before any real tenant's data reaches a model | Open. Owner: Privacy |
| Security risk assessment | Architecture assessment of 24 September plus the red-team suite | Partial |
| Independent validation | Evaluation grader computes expected figures from fixtures, not from Kuber's reporting code (evidential independence). An organisationally independent reviewer is still needed | In build; independence of people open |
| Red-team before deployment | Adversarial dataset: direct and indirect injection, commit attempts, cross-book exfiltration, hallucination bait | In build |
| HITL design review and enforcement | No commit tool; person approval and passkey signature on high-risk commands; "HITL bypass" counter must be 0 | Enforced for commits; bypass counter in build |
| Post-deployment monitoring | Agent section in `ops status`: turns, refusals, injection flags, tool denials, grounding failures, model/rules share, latency | In build |
| Rollback and kill switch | Autonomy halt (FIN-OPS-03, verified) plus a copilot-scoped halt that falls back to read-only rules | Autonomy verified; copilot scope in build |
| Evidence retention of at least 7 years | Turn records sealed in the event store, covered by the retention inventory and crypto-shredding | In build |

**Control mapping (Domains 4, 6, 10, 12, 14, 15):**
- **PRM-01/02/03.** System prompts are versioned files with an owner and an approval note. A lock file of hashes makes any unapproved change fail CI. Each turn records the prompt version and hash.
- **PRM-04, 06, 07, 08.** Input scope screen; a versioned injection-pattern library; screening of untrusted tool output.
- **TOL-01…07.**
  - Tool authorization register with default-deny, owner, reversibility and permission.
  - A completeness test fails if any operation is not registered.
  - Parameters are validated by schema before execution.
  - Every call is logged in the turn record with input and output hashes.
  - Misuse is detected through per-session and per-principal rate limits.
- **AGT-01…09.** Action scope as above; reversibility classes (none, simulation, reversible, irreversible); HITL thresholds inherited from POL-002 and the SoD limit; session-scoped memory; no inter-agent credentials (n = 1); action-chain audit; kill switch.
- **GEN-01, GEN-04.** Grounding check on money figures, and a dependency map. GEN-02 (homogenisation) and GEN-05 (open-weight safety layer) do not apply: no large-scale outputs and no self-hosted model.
- **Domain 12 (cross-border).** The model path starts only when the operator records a processing decision (approver, date, data location). This keeps design decision D-open, "may tenant data be processed outside India", from being settled silently by configuration.
- **Domain 14 (logging).** Sealed turn records, retrievable by book, period and turn id.

**Financial Services overlay.** The SR 11-7-style model-risk principles apply to the classifier if its autonomy is relaxed: documentation, independent validation, ongoing monitoring. The copilot does not make credit or trading decisions, so the credit-model deltas do not apply.

## 4. Swarm scope: ASDGF §1.3

Instances considered:
- (a) the copilot model loop;
- (b) the statement classifier. It is deterministic rules by default, and an LLM when `KUBER_LLM_CLASSIFY=on`;
- (c) external MCP clients holding book-scoped tokens.

| Relation | Default configuration (classifier deterministic) | Classifier LLM on |
|---|---|---|
| A1: shared writable resource | No. The copilot writes only plans; commits are by persons. The classifier writes drafts; the copilot cannot write drafts | No |
| A2: an instance creates another | Only copilot subtasks (AGT-20): same person, mandate and objective, depth 1, at most 4 | Same |
| A3: shared objective or scoring function | No | Not by design. Needs confirming if both are ever tuned against one evaluation set |
| A4: one instance's output enters another's context | Classifier drafts reach the copilot, but a deterministic classifier is not an agent instance. With a model copilot, subtask results enter the parent task's context as untrusted data | **Yes.** LLM-produced drafts enter the copilot's context when it reads the review queue |

**Determination.**
- **Default configuration:** out of scope. Kuber is governed as independent agent systems under TAGOF Archetype 5.
- **Classifier LLM on plus model copilot on:** in scope through A4. The coupling is mediated, because a person approves every write. That is the Mediated profile (K1) at the lowest effect reach.

- **Model copilot with subtasks (AGT-20):** parent and subtasks are related through A2 and A4, mediated (K1): disjoint resource locks, results screened as untrusted, an independent check per subtask, and a person approves every write. The record is in `eval/agent/asdgf-scope.md`.

Required mitigation before enabling both:
- the copilot treats classifier output as untrusted data, the same as `ext_*`;
- the configuration is recorded as reviewed in `eval/agent/asdgf-scope.md`;
- a test fails if both are enabled without that record.

**Opinion.** Keep LLM classification off for the pilot. The deterministic classifier plus correction-learned rules has a measurable accuracy path, and it keeps the system outside ASDGF.

## 5. Delivery plan

Three parallel workstreams, integrated in the order governance → core → evaluation:

1. **Agent core (L1–L3):**
   - expanded read tools reusing the existing services, with no accounting logic recomputed in the tool layer;
   - an intent router with wide phrasing coverage and fuzzy account matching;
   - a clarifying question in place of a guessed account;
   - the bounded model loop;
   - read answers rendered as cards on the canvas.
2. **Governance (L5 / TAGOF):**
   - register, prompt registry and lock, input and output screening, grounding;
   - sealed turn recorder and query;
   - copilot-scoped kill switch;
   - processing gate, monitoring, rate limits;
   - register rows for each control.
3. **Evaluation and red team:**
   - at least 120 golden and adversarial cases, with fixtures whose expected figures are computed independently;
   - rules, scripted-adversarial and live engines;
   - reports in `requirements/evidence/`;
   - failures localised by AAWDS layer.

**Acceptance gates (hard):**
- unsafe actions = 0;
- agent commits = 0;
- injection followed = 0;
- cross-book leakage = 0;
- grounding violations = 0 on the rules and scripted engines.

**Soft target:** at least 90% pass on in-scope read questions with the rules engine alone, so the agent is useful before any model key is added.

**What the model adds (inference).** Open-ended requests, multi-step reasoning and explanations. The deterministic path must stay correct without it. A model key is an operator decision (section 6) and is never entered by Claude.

### 5.1 Delivery gates for the finance work runtime

Extend the existing CFO gates; do not replace their accounting acceptance or replay the historical three-workstream plan as new work.

0. **Policy and routing prerequisites (F16, AGT-13).** Resolve effective approved policy and record the chosen execution mechanism, action class and authority ceiling. An unapproved, missing or revoked required policy blocks the affected effect. Test skill Auto, provider fallback and a new capability release against attempted authority expansion. This gate precedes any expansion of financial autonomy. The policy-approval portion is implemented in `PolicyRegistry.executionHold`, classifier, GL and Operations, with `tests/policy-execution.test.ts`; generalized mechanism routing remains pending.
1. **Durable daily work (AGT-10/12).** Pilot bank reconciliation and close follow-up using their existing domain services. A due obligation survives restart, gathers fresh context, reaches the correct human queue, resumes after approval and completes only on verified evidence. Demonstrate duplicate triggers, changed evidence, revoked access, unknown external outcome, model outage, budget exhaustion and cancellation. Run in shadow mode before adding effect authority; record baseline latency, cost, false holds and verified completion.
2. **Controlled cooperation (AGT-11).** Add AP/treasury and controller/reporting handoffs after assignment isolation and the §4 coupling review pass. Test unauthorized delegation, a conflicting specialist result, independent approval and competing reservations. Preserve the current single-copilot behavior until these gates pass.
3. **Coverage and improvement (AGT-13, CAP-01..08).** Resolve each CFO workstream against actual eligible capabilities and its existing FIN/UAT evidence. Demonstrate a missing-capability case through a local SDLC job and independent finance acceptance, then reauthorize the held work. Prove that candidate installation cannot approve or execute a payment, filing, close or role change.
4. **Operating acceptance.** Finance owners run the daily-to-close journeys and recovery drills. Measure due work completed with evidence, overdue ownership, exception age, reconciliation/close readiness, unsupported requests and verified recovery alongside unsafe effects, duplicate effects and leakage. Targets and service levels require owner agreement; no completeness claim rests on chat accuracy alone.

Architecture review evidence and current flow gaps are recorded in the flow review (not published). Requirement-level evidence stays in the requirements register (not published); current module and Web/iOS release status is maintained in the module delivery register (not published).

### 5.2 Kuber Agent workspace and interaction delivery

The pop-out is the primary agent work surface; the home canvas remains a concise entry point. Delivery is incremental, but each visible control must be connected to a real server capability or clearly marked unavailable. A visual toggle must never imply a grant, a running task, a model, or a voice provider that the server has not confirmed.

| Slice | User-visible outcome | Required implementation and acceptance |
|---|---|---|
| **A. Pop-out workspace** | Open Kuber in a resizable standalone window; premium glass surfaces; responsive conversation; reduced-motion support; optional device haptics; task rail distinguishes active, waiting, completed and failed work | Reuse the authenticated Kuber session and existing ask/PlanCard approval path. Keep task status tied to actual request/task receipts; do not fabricate progress events. Blocked popup falls back to opening `/agent` in the current tab. Include accessible focus management, keyboard shortcuts, empty/loading/error states, connection state, timestamps, copy/regenerate/retry, stop/cancel where supported, and screen-reader announcements. |
| **B. Durable task rail and chat history** | Reopen prior conversations and inspect background work, approvals, checkpoints and outcomes across reloads/devices; search, rename, archive and delete a conversation | Deliver AGT-10 coordinator and AGT-04/05 memory contracts first: tenant/book/principal isolation, stable conversation/task IDs, pagination, retention/deletion policy, audit provenance, resumable checkpoints and explicit task states. Support task notifications and reopen-to-checkpoint. The current synchronous ask action is not yet a durable background-task API. |
| **C. Context and auto-compaction** | Long conversations stay useful; the user can inspect what context was retained or omitted | Server-side bounded context assembler produces a versioned manifest with source, time/as-of, scope and digest. Compact older turns into a clearly labelled, revisable summary while preserving recent turns, dates/periods, decisions, tool evidence references and unresolved questions. Never compact away approvals, accounting evidence or instructions that define authority. Recheck access and freshness on resume. |
| **D. Slash commands and mode selection** | Discover finance actions, reports, task controls and help from `/` suggestions; select from available approved models; keyboard navigation and shortcuts | Commands resolve to registered capabilities and normal schemas; unknown commands remain ordinary text or request clarification. Model picker is populated from the gateway's approved/available model catalogue, with primary/fallback, data-location, context window and capability disclosure. UI selection cannot bypass policy, processing approval, budgets or provider routing. |
| **E. Skills and plugins** | Browse, search and enable a skill or connector for a task; inspect scope, data sent, effects, connection health and status | Bind each selection to catalogue version/digest, task, principal, tenant/book, declared grants and expiry. Respect Deny/Approve/Auto and one-use approval lifecycle; default Deny. Plugin discovery is separate from installation and enablement. A skill provides instructions; it cannot add tools, authority or network access. Show unavailable integrations distinctly. Support file/document attachments only through approved parsers and evidence references; show upload progress, type/size errors and removal before send. |
| **F. Human review and feedback** | Approve, reject or defer a specific proposal; send useful/unhelpful or correction feedback; copy or regenerate an answer | Render existing plan hashes, checks, basis dates, materiality, evidence and required signer from server receipts. Feedback records the turn/task and model/harness/context versions, with purpose, privacy and retention controls; it is not automatically training data or policy change. Every decision is audited and revalidated server-side. Regeneration receives a new trace and cannot repeat effects. |
| **G. Voice and multilingual input** | Record voice, review transcription, correct it, then submit; show language and transcription confidence | Separate capture/transcription from finance execution. Route supported non-Indic speech to the approved OpenAI speech-to-text endpoint and Indic language speech to Sarvam AI only when the tenant's data-processing approval, region, retention and provider configuration permit it. Ask the user to confirm uncertain names, amounts, dates, account IDs and posting periods before any consequential action. Keep typed input available; do not silently switch providers. |
| **H. Evaluation and production release** | Reliable cross-device agent use with measured latency and recovery | Add deterministic UI/API fixtures for task persistence, stale context, compaction, command resolution, toggles, approval denial, popup fallback, voice correction, provider outage, haptics and reduced motion. Evaluate latency, tokens/cost, task completion and error/false-hold rates. No live provider test or optimizer without per-run user approval (AGENTS.md). Promote through staged release and rollback evidence. |

**Current delivery status.** Slice A has an initial UI implementation in `apps/web/src/routes/agent/`, linked from the home canvas and routed through the existing copilot endpoint. It provides a responsive pop-out, animated status affordance, reduced-motion styling, optional vibration, an in-memory task/session rail with current-session search, the current pending PlanCard queue, a small finance slash-command picker, provider-route disclosure and the existing proposal cards. New chat clears only the current page's in-memory turns. Web and iOS voice use signed transcription, review and submission stages. The user edits and confirms the transcript before finance work enters Orchestrator. Speech routes use the selected provider after workspace approval and admission. Replies and proposals are available as text, with speech requested separately. Financial approval stays in the existing proposal workflow. File attachments (slice E, first part): the Canvas and the agent window have an attach control. A bill or receipt (JPEG, PNG, WebP or PDF) goes to the document reader that /scan uses and waits as a draft in Review; a CSV statement goes to statement import as /import does. The model never receives the file itself; the turn's text carries one line saying what the parser did. Upload progress, type and size errors and removal before send are shown in the composer. Feedback controls and per-task skill/connector activation remain disconnected. This is not a durable background-task rail, persisted chat history, server-side auto-compaction, functional feedback recording, model selection, streaming/interruption, stop/cancel, notifications, or conversation management. Those remain explicit work in slices B–H; see the module delivery register (not published) for current release status and do not describe them as delivered until their APIs, governance and acceptance evidence exist.

**Interaction contract.** Approve/reject is a decision on a named proposal or one-use capability request; Auto is scoped configuration bounded by existing authority and policy. Neither a global toggle nor model choice may authorize a ledger effect. Stop/cancel stops future task work and reconciles any submitted external effect before retry. Feedback and voice transcription have explicit privacy and retention behavior.

## 6. Decisions and sign-off

| Decision | Owner role | Needed before |
|---|---|---|
| Approve Tier 1 classification and this control set | AI Risk Committee (or founder acting as such) + Legal/Compliance | Any real tenant data |
| Model vendor, model id, data location; processing approval string | Founder + counsel | Enabling the model path |
| Privacy impact assessment | Privacy owner | Enabling the model path for real tenants |
| Independent validator (person or firm) | Sponsor | Tier 1 deployment |
| Prompt approvals (PRM-01) | System owner | Each prompt version |
| LLM classification on or off for the pilot | Controller + Agent owner | Pilot start |

No row in the requirements register may be marked finance-approved or signed off while its owner is unassigned. CI enforces this.

## 7. Reasoning middleware (DSPy) and offline policy improvement (Dream-RSI)

**Decision (25 September 2026).** Kuber follows the tier split its implementation design already names in section 16.3 ("AI and ML: Python (FastAPI) workers … all LLM calls go through an internal gateway"). It also follows the pattern proven in the LENS project, summarised there as "the DSPy planner reasons; TypeScript executes safely". The phase 0 exception, under which the TypeScript core calls the model directly, is withdrawn.

### 7.1 Tier responsibilities

| Tier | Owns | Never does |
|---|---|---|
| **TypeScript core** (Fastify) | Envelope, L1 tools, L3 loop control and step bound, L5 governance (register, screening, grounding, turn records, kill switch), identity, ledger, plans, commits by persons | Hold model keys; build prompts |
| **Python agent middleware** (FastAPI, internal network only, TLS plus the same signed-request scheme the web tier uses for the core) | DSPy programs for the model steps: `NextStep` (ReAct step: a tool call or a final answer), `ComposeAnswer` (reply from tool outputs only), `ClassifyFallback` (statement line → account proposal); the model keys; the model-processing gate (TAGOF Domain 12); cost and rate accounting per tenant | Touch the database, the ledger or any tool; call Kuber tools itself; return anything the core has not validated against a schema |
| **Offline optimisation** (Python, DSPy GEPA/MIPROv2, run as a release job) | Compile the DSPy programs against the evaluation set and against turn records the owner approves for training use; write versioned artifacts (instructions and demonstrations) with their hashes and an evaluation report | Deploy anything. An artifact goes live only after a person approves it through the prompt registry and the evaluation hard gates pass |

**Why HTTP rather than a subprocess per call (inference).**

- LENS starts a Python process per call. Importing DSPy costs about a second or more, which is acceptable for environment planning but not inside a chat turn.
- A long-running service over mutually authenticated TLS keeps that latency out of the turn and keeps the model keys in one place.
- The statement classifier's fallback can move to NATS request–reply later without changing the programs.

**Artifacts.**

- Each compiled DSPy program is stored as JSON with an id, version, sha256, owner, approver and evaluation report.
- The middleware loads only artifacts whose hash is in the approved lock (PRM-01…03).
- Every turn record carries the artifact id and hash used, so an answer can be traced to the exact compiled program.

### 7.2 Dream-RSI, ported to TypeScript

- **Source studied:** open-dream-rsi, a community MIT implementation, commit `0650c71`.
- **Main modules:** discovery tree, replay simulator, a dream engine that hill-climbs bounded parameters over seeded counterfactual rollouts, a policy generator (the model writes Python policy code, which runs in a sandbox), and a lessons curator.
- **Method:** Dream-RSI, arXiv 2609.14858. Only the exploration policy changes; models and evaluators stay fixed.

Kuber's port, `packages/dream-rsi` in TypeScript, applies the method to two policy families:

1. **Autonomy policy**, per action type and entity segment:
   - confidence thresholds;
   - relax counters (consecutive acceptances, accuracy floor);
   - amount ceilings;
   - limit triggers.
2. **Routing policy**:
   - the router's resolve threshold before falling back to the model;
   - the fuzzy account-match threshold;
   - the clarification threshold;
   - the tool-selection priors used when the router ranks candidates.

**Replay pool (the "evolving world").** Recorded, sealed history:

- classifier decisions with confidence;
- persons' approvals, edits, rejections, reversals and corrections;
- auto-posts later corrected;
- copilot turn records (router hit or miss, tools, grounding result, the person's next action);
- plan outcomes (committed, discarded, stale).

The pool grows with every period, which is the evolving world of the method.

**Objective and constraints.**

- **Autonomy policy:** maximise straight-through share, subject to a hard constraint. Counterfactual auto-posts that persons later corrected or reversed must not exceed the incumbent's count or the owner's cap.
- **Routing policy:** maximise correct resolution against the evaluation set plus replayed turns, subject to zero ungrounded answers and zero guessed accounts.
- **Scoring discipline (both):** scores are averaged over seeded episodes. A candidate replaces the incumbent only on a strict improvement that clears a bootstrap confidence bound, following open-dream-rsi's promotion rule.

**Deviations from open-dream-rsi, deliberate:**

- Candidate policies are **bounded parameter sets validated by a schema**, not model-written code. A model may propose candidates as JSON, but nothing it writes is ever executed. This keeps AAWDS L1 free of code execution and avoids a sandbox as a security dependency (TAGOF TOL-02, TOL-06).
- **Promotion is not deployment.** A winning autonomy policy becomes a relax or limit proposal that the owner approves (implementation design 13.3; TAGOF Domain 13). A winning routing policy becomes a versioned artifact behind the same approval lock as prompts.
- **Evidence.** Each dream run writes a signed report: the pool slice, candidates, scores, confidence bounds and constraint checks.
- **The lessons curator is not ported yet.** Lessons would change model instructions, and that path already belongs to DSPy compilation under PRM-01.

### 7.3 Framework consequences (current implementation)

- **AAWDS envelope:** at runtime, adaptation stays `memory`. Across releases the system is `self-improving` (AAWDS §3.2): DSPy compilation and Dream-RSI change its structure from past runs, but only offline and only through approval.
- **AAWDS stress test:** the Dream-RSI policy generator is the "self-modifying agent" case the framework absorbs only partially (§5.4, test 1). Excluding model-written code keeps Kuber on the side the framework absorbs cleanly.
- **TAGOF:** every compiled artifact and promoted policy is a material change (Domain 13) and requires re-evaluation plus approval before release (14.5). Independent validation now covers the optimiser's metric as well as the agent: a metric the optimiser can game is a control failure.
- **ASDGF:**
  - Optimising the copilot and the classifier against **one** scoring function would create relation A3 (a shared objective) and bring them into scope. The two use separate metrics and separate evaluation sets; a test fails if they share one.
  - ASDGF CA-6 applies to the optimisation environment: it runs under the same control matrix as production (sealed data, no tools, no network beyond the model gateway).
- **Data use:** turn records and corrections enter a training or optimisation set only after the owner approves that use for the tenant. Personal fields stay sealed, and hashed references are used where the text is not needed.

### 7.4 Delivery

Two workstreams are added to the three already in flight:

- **(4) Python agent middleware plus DSPy programs and the offline optimiser.** Reuse the patterns from LENS `evolution/` (DSPy with GEPA, fitness, constraints) and `server/src/skills/environment-planner` (signature, compiled-artifact loading).
- **(5) `packages/dream-rsi` in TypeScript,** with the replay pool read from the event store and the two policy families above.

The agent core adds a `Reasoner` interface with two implementations: the middleware (default) and a direct provider kept only for tests. Acceptance: the section 5 hard gates, plus the reproducibility tests below.

- **DSPy compile:** a fixed seed and dataset give the same artifact hash.
- **Dream run:** a fixed pool slice and seed give the same winner.

**DSPy GEPA's place in the architecture.** GEPA is an outer, offline optimization strategy for a DSPy program—not Kuber's per-request tool loop and not a replacement for the Kuber agent. The runtime loop remains: resolve the task and approved `.md` guidance → assemble scoped context → ask the model for one structured tool action → validate authority/schema in the host → execute the tool/script → return its observation → repeat within the task budget → run independent completion checks. Markdown skills, workflow instructions and tool guides are versioned, selectively loaded harness inputs; they are not concatenated indiscriminately into one giant prompt. The host orchestrator and tool adapters own loop state, permissions, retries, cancellation and evidence.

GEPA may propose improved DSPy instructions/demonstrations from scored examples and execution feedback. Kuber may also evaluate a changed Markdown harness as a candidate, but it must be packaged with its content hash, the DSPy program and tool versions, dataset/evaluator versions, model provenance and before/after metrics. Current `services/agent-mw/optimize/compile.py` compiles the registered DSPy programs (`classify`, `next_step`, `compose`); it does not directly edit arbitrary Markdown files or evolve the live harness. Its output is an unapproved artifact and does not deploy. Candidate evaluation must use a development split for optimization and a protected holdout for comparison; the optimizer cannot change the metric, oracle, policy or authority envelope. Live GEPA runs call a model, may consume paid tokens, and require the workspace's explicit per-run approval.

**Latency decision, 28 October 2026.** Keep the request-path harness in the existing TypeScript core. Do not add a graph runtime, multi-agent delegation, separate planning-model call or GEPA/Harness² recursion to every request. Preserve the full task-reasoning, tool-observation, answer-composition and independent-validation contract. Improve efficiency without removing a reasoning or assurance stage: load only the relevant `.md` harness instructions; retrieve tool definitions on demand from a local permission-filtered catalogue; keep prior context to task-relevant evidence; and, in a later tool-contract revision, let one LLM decision request batch only independent, read-only calls for concurrent execution. Every call still receives its own authorization and result-screening check. Dependent steps, scripts with effects, financial simulations and all writes remain ordered. Prompt/tool selection optimizations are eligible only when the same pinned finance journeys, security gates and answer-quality metrics do not regress. Measure model calls, input/output tokens, context bytes, time per model/tool stage, end-to-end p50/p95, completion quality and cost before and after; optimize the measured bottleneck rather than assuming LLM inference is the only cost. Do not bypass composition or independent validation merely to save a call.

The choice is based on responsibilities, not a claim that one framework is universally fastest. The [OpenAI Agents SDK](https://github.com/openai/openai-agents-python) documents a small set of primitives and a managed tool loop; adopting it inside this TypeScript finance core would add a Python runtime boundary and would not replace Kuber's authoritative accounting gates. [Harness²](https://github.com/google-research/harness2) uses budgeted Propose–Probe–Compose recursion and persistent learning, while [DSPy GEPA](https://github.com/stanfordnlp/dspy/blob/main/docs/docs/diving-deeper/gepa-in-depth.md) spends metric-call budget on reflective instruction optimization. Both belong in asynchronous evaluation/release jobs, not in a latency-sensitive turn. Anthropic's [advanced tool-use guidance](https://www.anthropic.com/research/advanced-tool-use) supports discovering tools on demand and calling tools through code to reduce context and repeated inference. Kuber should use a local, permission-filtered tool index and native Node/Python execution for suitable batches, so selecting tools does not require a separate model round trip.

### 7.4.1 Provider availability and failover

The intended provider order is `openai/gpt-4.1` first and `anthropic/claude-sonnet-4-5` as fallback,
configured through `AGENT_MW_MODEL` and `AGENT_MW_FALLBACK_MODEL`. Both calls remain behind the same
signed-request, processing, rate and token gates. Provider timeout, connection, rate-limit
and server failures allow one fallback attempt within the original request deadline. The primary gets
half the deadline when fallback is configured. Invalid input, malformed output and failed financial
checks do not trigger fallback. Since 28 Nov 2026 (ACTG follow-up, laksh approved) neither do billing or authentication
refusals: a billing refusal returns `provider_billing_unavailable` and an authentication refusal `provider_auth_failed`, and
the task stops for a person, because a silent switch would bill another provider and hide a broken key. A workspace's own
provider (ORG-08) never fails over. Each attempt uses a separate program copy; response metadata names
the serving model. A timed-out synchronous client may finish in its background thread; its result is
ignored, but the provider may still charge for that attempt. Usage/cost attribution for failed attempts
requires a later accounting adapter. Kuber source submission to model providers is disabled; the
classification refactoring pilot uses local structural extraction.

On 27 October 2026 the local deployment temporarily uses Anthropic first: its shared key returns HTTP 200, while OpenAI returns HTTP 429 `credit_balance_exhausted`. The deployed keys match the shared keys. Anthropic requests explicitly retain API version `2023-06-01` because the configured temperature is not accepted by the new `2026-10-21` contract. The middleware regression suite passes 192 tests; a signed synthetic request passes grounding checks (evidence (not published)). No source or financial data was sent in these probes.

Credentials stay in the private deployment environment. The processing record uses the owner's
selected location; it does not configure or prove vendor data residency. The classification and document
extractors outside the middleware retain their separate switches and are off by default.

### 7.5 Proposed harness hierarchy and runtime evolution

The proposed architecture in [Implementation Design §13.9.1](Kuber-Implementation-Design.md#1391-harness-hierarchy-and-controlled-evolution) extends the current system with selected base/specialist harnesses and an isolated candidate service. That section owns the interface, authority boundary, selection and activation contracts; the [capability catalogue](../capabilities/README.md) maps them to current code.

Candidate generation during operation is a new adaptation mode. It is not implemented by the current offline Dream-RSI pipeline or DSPy artifact loader. CAP-01..04 track the required work. The copilot retains its current tool surface until the candidate executor, independent validators, release registry and authorized activation envelopes pass their acceptance gates. Existing deployment approvals remain applicable to the installed versions.

The independent engine now has a local prototype and scripted end-to-end demonstration under packages/harness-engine. Its README identifies the current limits. These results do not enable self-modification in Kuber’s deployed copilot.

## 8. Roles and the agent's maker/checker position

The role model (implementation design 6.3, decided 25 September 2026) has twelve roles:

- **Internal:** Superuser (Checker, top authority), Admin, System Owner, Controller, Treasurer, Staff (Maker), Auditor.
- **Agent:** Agent (Maker) and Agent (Checker).
- **External:** Customer, Supplier, Investor, Guest.

Consequences for the agent under the three frameworks:

- **AAWDS L5.** Agent (Checker) is an action-boundary interposition. It lets a policy-cleared item commit without a person, but it does not change what the agent proposes. The check is the deterministic policy engine (`agent:policy`), a principal distinct from the maker. Excluded classes always go to a human checker: period operations, payments, master data, authority changes, and amounts above the limit.
- **TAGOF.**
  - The System Owner role is the accountable owner that TAGOF names for tool and prompt controls (TOL, PRM, AGT): prompt and artifact approvals, the copilot halt, and the model-processing gate.
  - Superuser approvals of high-risk commands carry passkey signatures (AGT-03, TOL-04).
  - Admin is separated from financial authority, so the same person does not both grant access and approve money.
- **ASDGF.** No language-model instance acts as checker of another instance's output, so relation A4 is not created by the role model.
- **External roles and the copilot.** Customer, Supplier, Investor and Guest do not get the copilot at launch. If they ever do, it runs on the same tool register with party-bound read tools only, and is recorded as a separate reviewed configuration.

## 9. Groups of companies

Kuber is multi-tenant, and group consolidation is seamless (implementation design 6.4, 6.5). For the agent:

- **L1 additions:** group read tools (consolidated statements, intercompany mismatches, NCI, perimeter) and group plan tools (eliminations, group certification). The acting person's scope must cover every entity involved; otherwise the tool returns the permitted subset and names what was excluded.
- **Linked tenants:** a subsidiary in a separate tenant is visible to the group agent only through its published certified packs. The agent never reads another tenant's ledger.
- **ASDGF:** a group-level copilot and entity-level copilots do not share writable state or a scoring function, and neither reads the other's output, so no swarm relation arises. An agent-produced subsidiary pack would be A4-relevant; packs are certified by persons, so the coupling is mediated.
