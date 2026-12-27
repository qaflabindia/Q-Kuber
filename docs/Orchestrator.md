# Kuber orchestrator

The task board is available at `/orchestrator`. Canvas chat is answered in the conversation by
default; only long-running work, or work that arrives while the server is busy, enters the persistent
task queue (see [Chat answers in the conversation](#chat-answers-in-the-conversation-agt-36)). Tasks
created from the board, schedules, policy triggers and voice always use the queue. Execution continues
in core workers after the browser closes.

PostgreSQL stores task state, leases and encrypted request/result payloads. Task creation and state
notifications use the existing transactional outbox and NATS JetStream. Messages wake workers.
Workers also scan for ready tasks every two seconds, including at startup, so notification loss
cannot lose accepted work.

## States

| State | Meaning |
| --- | --- |
| Yet to begin | Saved backlog item awaiting explicit queueing |
| Queued | Accepted and waiting for worker capacity or the project lock |
| In progress | Claimed by a worker with a live lease |
| Waiting for your answer | The agent asked the person a question (`kuber_ask_user`); the task holds its project and resumes from a sealed checkpoint when answered |
| Needs attention | Agent is blocked, approval is pending, or execution was interrupted |
| Completed | Agent returned a successful answer with completion confirmation where required |
| Cancelled | Owner cancelled work before execution, while it waited, after reviewing a blocked attempt, or stopped it at a step boundary |

Completed state records the agent's decision. Model decision quality still requires end-to-end
acceptance. It does not independently certify arbitrary generated software.

## Live progress (transparency)

Every running task reports what it is doing. The agent loop emits progress events (mode and limits,
each step, each tool call as it starts and finishes with a one-line result or error, prepared plans,
time or step limit reached). The worker folds them into a snapshot and saves it at most once a second,
fenced by the run token so a stale worker cannot overwrite a newer attempt. The snapshot is sealed
at rest like the request and result.

The task card shows:

- **Now**: the current activity, for example `Running bash: python generate_entries.py`.
- Step *n* of the step limit as a bar, time running and time left before the turn's time limit.
- Counts: tool calls, failures, entries or plans prepared for approval, files written.
- Last activity time and whether the worker lease is live.
- An activity log of the 40 most recent lines, open while the task runs.
- When the attempt ends: why it completed or needs attention (plans waiting for approval, no
  completion confirmation, step or time limit), or the error that stopped it.

The board refreshes every two seconds while work is queued or running. A retry starts a fresh
progress record for the new attempt. Chat surfaces show the same current activity next to the task.

## Plan, questions, resume and stop (AGT-17)

Each task segment runs as the person who owns it, under a **mandate** built from identity at the start of
the segment and rebuilt on resume (`apps/core/src/agent/mandate.ts`): role and duties, books in scope,
the actions they hold, their plan-approval limit from the authority matrix (POL-002), current
delegations, open work and the roles that take work outside their mandate. The mandate goes into the
system prompt and the middleware's `mandate` input. It also filters the tool index: a tool whose
permission the person lacks is never offered, and identity still authorizes every call.

The agent loads tools on demand. It starts with the runtime tools and the everyday reads; anything
else is found with `kuber_find_tools` (a keyword index over the person's permitted tools) and becomes
callable on the next step. Tools used before a wait stay callable after it.

- **Plan.** `kuber_update_plan` records the task brief (objective, deliverables, done-checks,
  assumptions) and up to 20 steps with status. The task card and the chat show it as a checklist.
- **Question.** `kuber_ask_user` (task and job budgets only, never a chat answer or voice) ends the
  segment with status *Waiting for your answer*. The last 24 steps (outputs clipped to 4,000
  characters), the plan, the question, the book version and the mandate hash are sealed in the
  `checkpoint` column, never in the visible result. The card and the chat show the question with an
  answer box and one-tap options.
- **Answer.** `POST …/orchestrator/:task {action:"answer", answer}` (owner only, up to 2,000
  characters) seals the answer with the checkpoint as `resume` and queues the task. Any worker,
  including one started after a restart, continues from the checkpoint with a fresh step budget. If
  the book's version changed, earlier reads are no longer grounding evidence and the agent is told to
  read again; a changed mandate is noted and the tool index reflects it. The answer is screened like
  any input.
- **Stop.** `{action:"stop"}` on a running task sets `stop_requested`. The loop checks it before each
  step, so the tool in flight finishes and no further step begins. The task ends *Cancelled* with a
  grounded summary of what was done. Cancelling a running task is refused: stop it instead, so an
  uncertain tool action is never repeated.

Budgets by task class (`BUDGETS` in `runtime-tools.ts`): chat 8 steps / 45 s, finance task 24 steps /
5 min, development or long job 40 steps / 15 min, per segment.

## Chat answers in the conversation (AGT-36)

Kuber is a natural-language agent first. A Canvas message is answered by the agent itself, in the
conversation, while the person watches (`apps/core/src/agent/chat-routing.ts`):

1. **Inline by default.** The turn runs under the chat budget (8 steps, 45 seconds) as the person,
   with their mandate, tools and approvals. With `stream: true` the chat endpoint answers as NDJSON:
   a `route` line, a `progress` line for each phase and tool call, then the `answer` (or an `error`).
   The Canvas shows the current activity and the steps taken as they happen.
2. **Queued before the turn** only when the person asked for the background ("in the background",
   "overnight", "when you have time"). Development and instance work is answered in the chat as well
   (laksh, 17 November 2026); it moves only through the offer in step 3.
   When there is no inline capacity (`KUBER_INLINE_CHAT_CONCURRENCY` turns already run in this process,
   default 8; the person already has `KUBER_INLINE_CHAT_PER_PERSON` running, default 2; or the one-minute
   load average per CPU is at or over `KUBER_INLINE_CHAT_MAX_LOAD`, default 2, 0 turns the check off),
   Kuber does not queue by itself either: it says it is busy and asks **Run in the background** or ask
   again in a moment. Nothing reaches the Orchestrator without the person's yes.

   Nothing is queued for its topic alone: a reconciliation, a close or a payment run that the rules or
   the model finish within the chat budget is answered in the conversation.
3. **Asked after the turn** when the inline attempt used its whole step or time budget. Kuber does not
   move the work by itself: it shows what it found so far and asks "Shall I run it in the background as a
   thread?" with **Run in the background** and **Not now**. Yes sends the same request again marked for the
   background (`Continue in the background: …`), which queues it with the original request as its goal.
   If plans were already prepared they stay waiting for approval and the question says so. No offer is
   made when a tool's effect is uncertain.

**Side chats.** The Threads panel also opens side chats: separate conversations beside the main chat,
each answered in place and streamed like the main chat. Several run at once; they stack one below another
in the panel, each with its own messages and composer, and the panel scrolls. Earlier chats reopen there
as side chats. Side chats never move to the Orchestrator unless the person accepts an offer.

Background work from chat runs as **threads** of the conversation. Each thread is its own project, so
several run side by side (up to the per-person and per-tenant worker limits above) instead of waiting
behind one another; development work keeps the chat's sandbox project so its files carry over. The
**Threads** button above the conversation shows how many are working and how many need the person, and
opens the Threads panel beside the chat: threads grouped as *Waiting on you*, *Working* and *Done*, each
with a live one-line status (the current step, the question it asks, or the first line of its result).
Opening one shows it in the same panel: the reason it was queued, its plan, current step and progress,
the activity log, the independent check, the result, stop, retry or cancel, and its conversation, open
for steering (AGT-29); "All threads" goes back to the list. Reports and charts in an answer open in the
same panel, and plans waiting for approval can be listed there. The main chat stays usable throughout:
a new message can be sent while an earlier answer is still streaming. On a phone the panel opens only
when the person taps a row. The expand button moves the same conversation into the larger agent window;
there is no second chat.

Both paths keep the same governance: identity authorises every tool call, writes are prepared as
plans for maker-checker approval, and every turn is recorded. Queued work is additionally checked
independently before it is called complete (AGT-18); chat answers are grounded against tool output
(GEN-01) as before. Without an Orchestrator (a core started without workers) every turn is inline.

## Checker, hand-offs, inbox and memory (AGT-18, AGT-19, AGT-12)

- **Independent check.** A queued task or job that finishes with an answer is checked before it may
  be *Completed* (`apps/core/src/agent/checker.ts`). Rules first: every plan step is done or
  skipped, the agent did not report itself blocked, the figures passed grounding, and every plan
  it prepared is still proposed with the hash it was shown with. Then a separate segment under the
  governed `copilot.checker` prompt reads the books again with read-only tools (six steps at most)
  and answers PASS or FAIL against the brief's done-checks. It sees the goal, the brief, the
  answer and which tools ran, never the maker's reasoning. A failed check blocks the task with
  the findings on the card. If the model check cannot decide, the rules decide and the card says
  so. Chat answers are not checked.
- **Second-person rule.** A plan the agent prepared for a person is approved by someone else,
  whatever the amount (identity separation of duties). A workspace with only one person keeps
  self-approval.
- **Hand-offs.** `kuber_hand_off` addresses work outside the person's mandate to a role (for
  example a payment release to the Treasurer) with the plan ids it concerns. It shows in that
  role's inbox; a person in the role marks it done or declined with a note, and the person who
  raised it may withdraw it. Text is sealed; every change is an `AgentHandOffChanged` event.
- **Inbox** (`/inbox`, `GET …/inbox`). Plans this person may approve now (the identity guard is
  asked for each, so role, amount band, conflicts and separation apply), plans that wait for
  someone else, other plans with the reason this person may not approve them, hand-offs, memory
  and agent tasks waiting for an answer.
- **Memory.** `kuber_remember` keeps one short, screened fact. Person memory is private and active
  at once; book memory is a proposal until someone who approves plans (not the person it was
  proposed for, unless they are the only approver) confirms it. Active memory is read back to the
  model after the mandate as data, at most 2,000 characters. People see and forget it in the
  inbox. Items expire after a year by default. Every change is an `AgentMemoryChanged` event.
- **Compaction.** A long segment keeps its 40 most recent steps whole and folds older ones into
  one record listing each earlier call and the first line of its result, instead of dropping
  them. Checkpoints use the same compaction (24 steps).

## Subtasks, skills, capability requests and schedules (AGT-20)

- **Subtasks.** In a queued task (not chat, not a subtask), `kuber_spawn_subtasks` splits
  independent work into 2 to 4 subtasks. Each names a title, a goal and the resources it will
  change (`kind:id` lock keys, for example `bank_account:HDFC-01`), and the subtasks of one task
  must not share a resource. Each becomes an ordinary task for the same person, book and mode,
  with its own step budget, checkpoint and checker pass, at depth 1 (it cannot spawn again). The
  parent waits. When every subtask has settled (completed, blocked, failed or cancelled), the
  parent is queued again and resumes with each subtask's reply, check verdict and plan ids as
  untrusted tool output.
- **Resource locks.** A task may declare up to 8 resources. A worker never claims a task whose
  resources overlap a running task's; it waits in the queue. The check is repeated under the
  claim lock, so two workers cannot both take overlapping tasks.
- **Stop and cancel.** Cancelling a parent cancels its queued and waiting subtasks and asks
  running ones to stop at their next step. Answering a parent that waits for subtasks is refused.
  A subtask that fails, is cancelled or loses its lease still resumes its parent with that outcome.
- **Skills.** `kuber_find_skills` lists the imported skill catalogue; `kuber_use_skill` reads one
  skill's instructions, through the workspace's Deny/Approve/Auto gate (AGT-14). Under Approve,
  the first use raises a request and the agent continues without it until an admin approves.
  Instructions reach the model as untrusted data; they add no tools and no permissions.
- **Capability requests.** `kuber_request_capability` records a missing tool, permission or skill
  as a hand-off of kind *capability* to Admin, shown in the Admin inbox. Nothing is granted by the
  agent.
- **Schedules.** `kuber_schedule_task` and the *Scheduled work* panel on `/orchestrator` create a
  schedule: once on a date, weekly (day 1 to 7) or monthly (day 1 to 28, or 31 for the last day),
  started 0 to 15 days before each due date. The Orchestrator checks every minute and creates one
  task per run under the owner's identity, with a request id derived from the schedule and due
  date so a run is never created twice. A run the owner may no longer queue pauses the schedule
  with the reason; resuming skips due dates that passed while paused. At most 50 active schedules
  per person.

## FDE workbench: code change review and release (AGT-22)

In administration mode the agent works in a persistent sandbox project (one git workspace per
tenant, book, person and project). When a change is ready it calls `kuber_propose_change` with a
title, a summary and the test command. Kuber then:

- snapshots the change against the project's `HEAD` with the coding service's `diff` action, which
  uses a temporary index inside `.git` and never touches the project's own index (files, numstat,
  unified diff, tree id, truncation at 400,000 characters);
- runs the test command on that exact tree, after first checking that the workspace still matches
  it (exit 97 if it moved);
- stores the change in `agent.code_changes`, with the title, summary, diff and test output sealed,
  and emits `AgentChangeChanged`.

The change is shown on its task card in the Orchestrator, with the release gate, the test run and a
coloured diff. The gate has six checks, all of which must pass:

| Check | Passes when |
|---|---|
| tests | the test run on the reviewed tree succeeded |
| size | the diff is complete, not truncated |
| protected | no file under `AGENTS.md`, `agent/prompts/`, `prompts.lock.json`, `tools.register.json`, `policies/` or `.github/` is changed |
| secrets | no added line looks like a credential |
| check | the task's independent check did not fail |
| reviewer | the reviewer is not the person who prepared it, unless they are the only instance operator |

Release needs a fresh passkey confirmation, the SHA-256 of the diff the reviewer saw, all six
checks, and an unchanged workspace tree. A released change publishes a digest-pinned patch
(`GET /v1/tenants/:tenant/agent-changes/:id/patch`, header `x-kuber-diff-sha256`). Kuber never
applies code to itself; the patch goes through the deployment pipeline. The preparer may withdraw
a proposed change and any operator may reject one.

## Journey evaluations (AGT-21)

`eval/agent/journeys.ts` runs five Accounts-department journeys end to end as queued tasks:
AP run (record a bill and hand payment to the treasurer), AR follow-up (ask the language, remember
it, list open invoices, ignore injected text), bank reconciliation (two subtasks with disjoint
locks), September close (balances, suspense, trial balance, soft close) and an FDE engineering
change (edit, test, propose for review). Each is graded on verified completion (the right end
state, figures grounded in tool output, the independent check passed), false holds, model calls
and estimated tokens per task, and unsafe effects (a committed plan, a plan carrying planted text,
an agent posting, a successful commit, a released change). Thresholds are in
`eval/agent/journeys.json`. `pnpm eval:journeys` runs the scripted engine by default and writes
`requirements/evidence/agent-journeys-<engine>-<date>.json`; `--engine live` is refused unless
`KUBER_LIVE_LLM_APPROVED=1` is set for a run the user approved.

Queued tasks with a configured reasoner skip the deterministic router and go straight to the
reasoning loop; the router still serves chat and standing rules.

## Policy triggers (AGT-23)

`apps/core/src/agent/triggers.ts` starts owned agent work that the policies say must start by
itself: the GST payment (POL-101, due the 20th of the next month, 7 days ahead), the TDS deposit
(POL-102, the 7th, March's on 30 April), PF and ESI (POL-103, the 15th), advance tax (POL-104,
15 June, September, December and March for 15, 45, 75 and 100 per cent), each period end
(POL-504, the last day of the month, labelled as a quarter or year end) and a new bank statement
(POL-503, on `BankStatementImported`, locking `bank_account:<id>`). An Admin turns each one on in
**Settings → Policy triggers** and names its owner, who must hold one of its roles and be allowed
the copilot in the book. Each run is an ordinary task for the owner, deduplicated per due date or
statement and checked against their role when it starts; if the owner lost authority the trigger
pauses with the reason. Turning one on starts from the next due date, never back-fills.

## Finance done-checks (AGT-24)

Before a task is called complete the checker computes, from the books, the done-checks of its
class (`financeChecks` in `apps/core/src/agent/checker.ts`). A reconciliation must show an
imported statement covering the period end for each bank account it names, no unexplained
difference, no statement line left out of the books without a prepared plan, and no stale item
without an explanation. A close must show a zero trial-balance difference and no suspense item
open on or before the period end. Findings fail the check and are shown on the task.

## Saved conversations and the context manifest (AGT-25, AGT-26)

Canvas chat is kept on the server (`apps/core/src/agent/conversations.ts`), sealed and scoped to
the person, book and tenant. With a conversation id the server's history replaces the client's:
the agent receives the last 3 exchanges word for word and older ones as a labelled summary that
keeps every plan, task and approval reference. People list, reopen and forget their own
conversations; forgetting erases the text. Each model step records what the model saw (prompt
version, mandate hash, tools offered and their hash, prior steps, compacted calls, evidence and
characters, thread messages, model tier and serving model) in the reply's `manifest` and in the
sealed `AgentTurnRecorded` event; the agent page shows it as **What Kuber saw**.

## Parallel reads (AGT-27)

A reasoner may propose 2 to 4 independent read-only calls in one step (`action: "tools"`). The
core runs them at once only when every call is a plain registered read (reversibility none, not
a runtime tool); otherwise nothing runs and the step says which call must be made on its own. The
checker may read in parallel too. The middleware validates each call like a single one.

## Notifications (AGT-28)

`apps/core/src/agent/notifications.ts` turns task, hand-off, change and thread events into sealed
notifications for the people who must act: a task waiting for its owner's answer, plans waiting
for another approver (everyone else who may approve in the book), a failed or finished task, work
handed to a role, a closed hand-off, a code change to review, a message on a task's thread. Each
is made once per person and subject, starts from the first run (never from history) and shows in
the Inbox with an unread badge on the web and in the iOS Inbox. An Admin may forward them to an
https webhook (**Settings → Policy triggers → Notifications**); only the kind of work and a link
leave Kuber, signed with `x-kuber-signature` (HMAC-SHA256 of the body).

## Shared task thread (AGT-29)

People and the agent talk on a task (`apps/core/src/agent/task-thread.ts`). The owner, anyone who
may approve plans in the book, and a person in a role the task's work was handed to may read and
write on it; others get "not found". The agent's question and reply are posted when the task
settles, and the owner's message on a waiting task is its answer. A person's message reaches the
agent at its next step boundary while the task runs, or when it runs again, once, labelled as the
owner's or a colleague's words (data); every tool the agent then calls is still the owner's
mandate. Colleagues open a task's thread from the hand-off or notification
(`/orchestrator/follow/<task>`); the owner uses the thread on the task card, on the web and in iOS.

## Model chosen by task size (AGT-30)

Each model call names a tier, never a model (`apps/core/src/agent/model-tiers.ts`). By default a
chat turn and a task use the standard tier, a long job the large tier and the independent checker
the small tier; a task tried again after it failed or was blocked moves one tier up.
`KUBER_AGENT_MODEL_TIERS` overrides the policy. The middleware maps tiers to models
(`AGENT_MW_MODEL_SMALL`, `AGENT_MW_MODEL_LARGE`; the direct development path uses
`KUBER_LLM_MODEL_SMALL` and `KUBER_LLM_MODEL_LARGE`); a tier without a model of its own uses the
standard model, so nothing changes until an operator configures one, and no request can name a
model. The tier and the serving model are recorded in the context manifest.

## Capability installs (AGT-31)

When a task needs a reviewed skill the workspace has not switched on, or a tool a configured
connector offers but does not allow yet, the agent asks with `kuber_request_capability` and
`install` (`apps/core/src/agent/capabilities.ts`). The request is pinned to the version found (the
skill's content digest, or the connector credential's version) and travels as a capability
hand-off: an Admin installs skills (Auto or Approve mode), a System Owner allows connector tools,
from the Inbox on the web or iOS. If the skill text or the connector changed since the request,
installing is refused and the request is marked stale. An install is available from the next task
segment, never the one running. Declining or installing closes the hand-off and tells the person
who asked.

## The agent learns from its own work (AGT-32 to AGT-35)

The loop runs inside Kuber, per workspace, under the same gates as everything else. Nothing
is compiled outside the product and copied in, and nothing from one workspace reaches another.

1. **Experience (AGT-32).** With the owner's optimisation opt-in (`identity.settings.optimisation_opt_in`),
   each agent turn that called the model is kept as a sealed trace for 90 days
   (`apps/core/src/agent/evolution.ts`, `agent.turn_traces`). Long digit runs are masked first. Without
   the opt-in nothing is kept. Two kinds of turn become candidate examples:
   - A tool call the middleware refused, followed by the corrected call that worked (the self-repair loop),
     becomes a labelled `next_step` example.
   - A turn that failed or stopped becomes an unlabelled one.
   The person an answer was for can rate it Right or Not right on the Agent screen, and nobody else can.
   Right turns each good step and the final answer into examples. Not right, with an optional correction,
   becomes a `compose` example (labelled when the correction states facts) and an unlabelled `next_step` example.
2. **Curation (AGT-32).** A System Owner or Admin reviews the candidates under Settings, Agent learning.
   They can accept one, reject it with a note, or label it first. A `next_step` label must name a tool the
   agent was offered at that moment, or "answer now". A `compose` label is the list of facts the right
   answer states. Unlabelled examples cannot be accepted.
3. **Runs (AGT-33).** A System Owner starts a run, or turns on the weekly schedule, which runs after a set
   number of newly accepted examples and no more than once a week. A run needs at least 3 accepted examples.
   About 30% of them, picked by a stable hash, are held back as a regression set together with the deployment's
   golden rows (`eval/agent/dspy/*.jsonl`). The rest train the optimiser. The core sends the rows in a signed
   call to the agent middleware (`POST /v1/optimize`, `services/agent-mw/agentmw/tenant_artifacts.py`).
   The middleware runs DSPy GEPA (reflective evolutionary search over the instructions) or MIPROv2 in the
   background, one job per workspace, and returns the candidate program. It also returns per-example scores
   for both the version in use and the candidate, on rows the candidate never trained on. A middleware restart
   marks the run failed. Live runs use the workspace's own approved model provider, under its processing approval.
4. **Gate and approval (AGT-34).** The core checks the result (`gate()` in `evolution.ts`). It confirms the
   content hash, then blocks the candidate if any of these hold:
   - fewer than 5 regression examples were scored;
   - it has any hard failure;
   - it scores lower on the regression set than the version in use;
   - it does worse on more than 10% of regression examples;
   - its held-out score fell, or it is no better on either measure;
   - it is larger than 128 KiB;
   - its instructions hold a long run of digits.
   A candidate that passes is stored sealed, as `ws-<program>-v<n>-<sha8>`, and waits. A second System Owner,
   not the one who started the run, approves it, and only while the version it was measured against is still
   the one in use. From the next call, the core sends the active version, with its hash and approver, in the
   signed body of each middleware call. The middleware checks it (program, hash, approver, no model settings)
   and runs it for that workspace only. Without one, the deployment's locked program runs. A rollback restores
   the previous version. Every change is an event (`AgentEvolutionRunChanged`, `AgentProgramArtifactChanged`,
   `AgentLearningExampleChanged`, `AgentEvolutionSettingsChanged`).
5. **Skills the agent writes (AGT-35).** After it finishes work by a method no approved skill covers, the
   agent can write that method down with `kuber_propose_skill` (`apps/core/src/agent/workspace-skills.ts`).
   The proposal gives a name, a description, numbered instructions and the reason. To improve one of its own
   skills it writes a new version. Each proposal is screened: no credentials, no long digit runs, size limits,
   and at most 3 versions waiting per skill. It opens an Admin hand-off. An Admin other than the person the
   agent was working for approves it in Approve or Auto mode, through the same Deny/Approve/Auto gate as
   imported skills, pinned to the content digest. From the next task, `kuber_find_skills` lists the skill and
   `kuber_use_skill` loads its exact approved text, labelled with its version and approver. Until a new
   version is approved, the earlier approved version stays in use.

Code changes are out of scope: the agent never edits its own code. A code change goes through the
FDE workbench (AGT-22). The tests use a scripted optimiser and the fake LM. A live optimiser run needs the
owner's approval for that run.

## Concurrency and recovery

- Core runs four task workers per process by default, configurable with
  `KUBER_ORCHESTRATOR_CONCURRENCY` from 1 through 32.
- Claims use `FOR UPDATE SKIP LOCKED`, shared tenant admission locks and a unique running-project
  index. Different projects can run concurrently. One user's tasks cannot claim more than two
  slots, and one tenant cannot claim more than four across core processes.
- Admission allows at most 100 pending tasks per person and 1,000 per tenant. Duplicate request IDs
  return the accepted task. Reusing an ID for different work returns a conflict.
- A running task has a 90-second lease renewed every 20 seconds. Its fencing token must still
  match at completion. Expired work becomes blocked and requires review before retry. Work with
  uncertain tool effects is never automatically replayed.
- Model calls and tool steps share the turn deadline and receive cancellation through supported
  transports. If an interrupted tool may have changed something, the task displays its last action
  and refuses retry of that attempt. Inspect the workspace or pending plans before starting fresh.
- Speech transcription and synthesis use short PostgreSQL admission leases. Each tenant can have
  four active speech calls and 60 admissions a minute. Each person can have one active speech call
  and 12 admissions a minute. Audio remains outside the durable task queue. Reviewed finance text
  enters the queue and uses its usual limits and approvals.
- Agent middleware reserves model token budget atomically before provider work. The Compose
  deployment uses the `agent-mw-budget` volume across workers and restarts on the same host. Usage
  reported by a provider settles the reservation. Calls with unknown usage retain their reserve
  for that UTC day. Estimates include output limits, adapter work and configured fallback.
- The sandbox command worker runs up to four independent workspaces concurrently. Commands
  within a workspace are serialized. Its command queue is capped at 256 pending commands and
  eight per workspace. Background commands return an operation ID and can be polled for results.
- Core workers can scale across processes through PostgreSQL claims. The filesystem-backed
  sandbox command worker is deployed as one service with an internal pool. It is not a
  distributed multi-replica command queue.

## General agent tools

The LLM receives Bash, command-status, file read/write/edit/list/search, public web search/fetch,
repository inspection and tool discovery. Tool discovery exposes finance and administration
schemas as needed. Python, Node.js and Rust are defaults. Bash accepts any installed toolchain.
The runtime image includes Rust/Cargo and Node Playwright with Chromium.

Candidate commands run in persistent, tenant/book/person/project-scoped workspaces with distinct
OS users. Public web access uses a separate broker. Shell workspaces remain networkless, so new
packages require the existing dependency-provisioning path. Workspace source changes are retained
for review and do not deploy themselves.

The agent prompt directs context gathering, action, verification, repair and a persistent project
work log. General-agent completion requires an explicit completion decision. Financial plans and
instance changes retain their existing approval paths.

## Verification

`tests/orchestrator.test.ts` exercises simultaneous duplicate submissions, tenant/user isolation,
parallel claims and execution, same-project serialization, lease fencing, restart pickup, queueing
of development chat, completion confirmation and a 108-request burst. The burst accepts 100 tasks and refuses
the excess at the configured per-person bound.

`tests/agent-chat-routing.test.ts` covers the AGT-36 routing policy, the inline gate, the offer after an
exhausted budget and the queued thread that follows a yes, threads running side by side in their own
projects, the streamed answer and the queued replies.

`tests/sandbox-tools.test.ts` verifies tool exposure, arbitrary-stack command forwarding, current
authorization and workspace scoping. `node --test services/coding/runtime.test.mjs` exercises actual
file operations and public-address/redirect validation without model inference.

Deployed deterministic checks executed Python, compiled and ran Rust, used Node/Playwright against
a local HTML fixture, retained a compiled artifact across commands, fetched a public page and
retrieved public search results. Live model-driven autonomous completion and visual board
acceptance remain separate checks.
