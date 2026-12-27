# Kuber mobile/web parity plan

This is the shared delivery track for the SvelteKit web client and the native SwiftUI iOS client.
The core contracts, event flow, policy gates and ledger remain the source of truth; neither client
may create a second accounting implementation.

**Current module status:** Module Delivery Register (not published) is the authoritative
module-by-module deliverable and release-status record. This document is intentionally limited to
Web/iOS surface parity; it must not be used to infer that a feature is production-ready.

## Delivery sequence

1. **Contract first** — update `packages/contracts`, core routes and module events together.
2. **Staging flow** — capture, extract/parse, validate and queue a provisional or document draft.
3. **Human boundary** — show the original source, proposed channel, accounts, amounts and checks;
   production posting requires the existing approval gate.
4. **Web surface** — update the SvelteKit BFF/API types and responsive route.
5. **iOS surface** — update `APIClient.swift`, Codable models and native SwiftUI views; use the
   shared web workspace for role-aware product pages not yet native.
6. **Parity verification** — run TypeScript/Svelte checks, an iOS SDK build (simulator and device
   where runtimes are available), focused tests and
   Docker rebuild/health checks in the same change.

## Current surface parity matrix (evidence status)

Status is deliberately conservative: **Fully delivered** means the scoped behaviour is implemented
and verified in the repository; **Partially delivered** means code exists but a production proof or
important surface is still missing; **Not delivered** means it is still planned; **Blocked** means a
platform or release constraint prevents the requested behaviour as stated.

| Capability | Status | Web | iOS | Shared authority / evidence / gap |
|---|---|---|---|---|
| Shared contract and deterministic validation | **Fully delivered** | BFF/API types and routes | Codable request/response models | Shared contracts, staging gates, and focused document/message tests are aligned; this status covers deterministic repository behaviour, not live provider or production operations. |
| Full workspace navigation | **Partially delivered** | SvelteKit shell and routes | `WKWebView` workspace tab | Shared core routes/gates; web check passes, but iOS device UI/E2E and native parity are not release-verified. |
| Raw document capture | **Partially delivered** | `/scan` | Native Scan tab | `DocumentReceived` + expanded document classes and LLM prompt; live provider extraction, confidence/quality tests, and production credentials are not verified. |
| Document staging/review | **Partially delivered** | `/review` | Native Review tab | `agent.document_drafts` and human approval boundary are implemented; deterministic voucher tests pass, but database integration/UAT and real extraction evidence are still missing. |
| Payment-message capture | **Partially delivered** | `/scan` › Paste a payment message (SMS, app notification or email; provisional until the statement confirms it) | Native Capture tab: paste, or Share › Kuber from Messages, PhonePe, Google Pay, Paytm or Mail | provisional `SignalReceived`; PhonePe/GPay/Paytm parsing tests pass. The `KuberShare` extension saves shared text to an App Group inbox and holds no signing key; the Capture tab sends each item only on the user's Send, with the shared date as `on` so a retry is the same signal (`ios/Kuber/Tests/SharedInboxTests.swift`). Bank and UPI alert emails arrive through the approved mailbox connector (ORG-10, Settings → Admin on the web; read-only IMAP, approved senders only, provisional email captures). Signed-device share acceptance and a live provider mailbox read are open. |
| Recurring payments from confirmed messages | **Partially delivered** | `/cash` "Recurring payments seen in your messages" with Add to forecast / Dismiss | Capture tab "Recurring payments" card with the same decisions | `modules/cash/src/recurring.ts` proposes a weekly or monthly pattern from three or more bank-confirmed SMS, notification or email captures (same payee, identical amount, steady day). A person with `cash.manage` accepts it as a recurring forecast assumption (projected cash, never a journal) or dismisses it; decided patterns are not proposed again (`RecurringProposalAccepted` / `RecurringProposalDismissed`). `tests/recurring-proposals.test.ts` and `ios/Kuber/Tests/RecurringProposalsTests.swift` pass; physical-device and finance-owner acceptance remain open. |
| Bank final reconciliation | **Partially delivered** | `/bank` and operations | Workspace tab | Authoritative statement path exists; production bank connector, reconciliation exception UAT, and operational monitoring are not evidenced. |
| Projected vs confirmed cash | **Partially delivered** | Dashboard projection cards | Workspace tab | Deterministic ops overlay separates projected and bank-confirmed cash; IOU/petty-cash persistence, realtime push, and end-to-end acceptance coverage remain open. |
| Production approval | **Partially delivered** | Web passkey/role gate | Signed device request + core gate | Core/GL policy boundary exists; release signing, device acceptance tests, security review, and production key/secret setup are not complete. |
| Governed voice conversation | **Partially delivered** | Browser MediaRecorder capture, editable transcript, Orchestrator submission and reply audio | Native AVAudioRecorder capture, editable transcript, Tasks submission and reply playback | Indic locales route to Sarvam Saaras/Bulbul. Other locales route to OpenAI Whisper/TTS. Reviewed text uses the same finance queue and plan approval on both clients. Live provider and physical-device acceptance remain open. |
| Agent tasks, inbox and scheduled work | **Partially delivered** | `/orchestrator` (task thread), `/orchestrator/follow/<task>`, `/inbox` (notifications, install requests) | Native Tasks tab (waiting lane, question and answer, plan, independent check, subtask and locks, stop) and Inbox tab (notifications with mark read, install requests, plans for you, hand-offs, waiting for others, memory, schedules); task thread on the task detail | Same core routes. `tests/ios-contracts.test.ts` checks every required field of the Swift models against real core responses because there is no Swift toolchain in CI; plan approval stays in the workspace with a passkey. Swift compile and device acceptance remain open. |
| iOS Liquid Glass / accessibility polish | **Partially delivered** | Web theme remains source of truth | Swift 6 mode, iOS 26 `glassEffect` with iOS 17 fallback | The 30 October Web/SDK checks and CoreDevice enumeration passed; on 22 Nov 2026 a build without the App Group installed and ran on the iPhone with pairing, Workspace sign-in and the phone layout passing; the full signed build is blocked by the Apple account and App Group profile. VoiceOver, Dynamic Type, contrast, offline/network, and physical-device visual QA remain open. See `docs/Web-iOS-Parity-Device-Acceptance.md`. |

### Not delivered or constrained

- **Not delivered:** full browser and iOS UI
  acceptance suites; signed TestFlight upload (scripted in `ios/scripts/release.sh`, needs the Apple account); privacy/terms, production observability,
  backup/restore, incident runbook, and release sign-off evidence.
- **Blocked by iOS platform policy:** Kuber cannot silently read the Messages inbox. The supported
  design is explicit Share Sheet/paste or the approved mailbox connector (ORG-10); no implementation should
  claim background SMS access.
- **Blocked by repository safety:** the local `master` branch is ahead of `origin/master`, but the
  shared default-branch push was not performed without explicit destination approval.

## Release decision

**Current release status: internal staging / pre-release. Not enterprise publish-ready.**

The implementation is a meaningful parity slice, not a publish certification. The repository checks
currently provide this evidence: `pnpm run typecheck` passes, web `pnpm check` reports zero errors and
warnings, focused shared-behaviour suites pass, and an Xcode 26.6 Swift 6 device SDK build succeeds.
On 22 Nov 2026 a build without the App Group was installed on the iPhone, and pairing, Workspace sign-in and the phone layout passed. The rest of
the physical-device checklist is not claimed; see `docs/Web-iOS-Parity-Device-Acceptance.md`. These checks do not replace live LLM/provider tests, database/UAT, signed
archive/TestFlight validation, or the production security and operations checklist.

The publish gate is closed until the missing items above are accepted and evidenced in CI/release
artifacts. The web and iOS clients will continue to move together through the shared-contract,
staging, human-approval, and parity-verification sequence below.

## Toolchain audit

- Web/core: Node 22+, pnpm 10, Svelte 5, Vite 8, TypeScript 5.9, Fastify 5, and Vitest 3. These
  are the repository's current declared versions; no legacy UI framework is being introduced.
- iOS: Xcode 26.6 with Swift 6 language mode, iOS 17 deployment floor, and conditional SwiftUI
  Liquid Glass on iOS 26 with a material fallback for iOS 17–25. `WKWebView` is the current Apple
  platform API for embedding the shared workspace; deprecated `UIWebView` is not used.
- Local-only transport exception: `Info-Dev.plist` contains the local development ATS exception;
  Release uses `Info.plist` without `NSAllowsArbitraryLoads`.

## Recurring payments from confirmed messages

Repeated payment messages become a forecast proposal only when the bank has confirmed every one of them. The rules are
deliberately strict so that a person can check a proposal at a glance:

- only confirmed, unreversed entries that came from an SMS, notification or email capture count; typed chat entries,
  unconfirmed captures and statement-only entries do not;
- the payee must be known (a party on the counter line, or the payee named in the message); amounts must be identical
  to the paisa, so a variable bill is never proposed;
- monthly means at least three consecutive calendar months on a steady day (within three days, month ends treated as
  one day); weekly means at least three payments seven days apart (within one day);
- one missed occurrence is tolerated because statements arrive after the payment; two missed occurrences end the pattern.

Accepting writes a recurring manual forecast item (FIN-CASH-05) from the next expected date, with the evidence journal
ids recorded beside it. The item is projected cash only: usable cash still comes from bank evidence, and each payment
still needs its statement line. A live recurring assumption of the same direction, amount and rhythm suppresses the
proposal, so a pattern the user already entered by hand is not offered twice. Recurring *journals* (FIN-GL-02) are not
created from messages, because a scheduled bank posting and the next captured message would record the same payment twice.

## Payment-message rule

PhonePe, Google Pay, Paytm, bank and email confirmations can be submitted as `sms`, `notification`
or `email` message captures. They are provisional and can affect the realtime projected balance, but
the bank statement remains the binding checkpoint. A matching statement confirms the provisional
journal; an ambiguous or conflicting match goes to review. iOS cannot silently read the Messages
inbox, so mobile capture is explicit through Share Sheet/paste or a future approved connector. The Share Sheet
extension only stores what the user shared, on the device, in Kuber's App Group container (bounded to 50 messages,
10,000 characters each, 30 days); the app sends a stored message through the signed capture route when the user taps Send.

## Voice provider configuration

The core keeps provider credentials server-side. In Compose, set `KUBER_VOICE_OPENAI_API_KEY` for
non-Indic speech and `KUBER_VOICE_SARVAM_API_KEY` for Indic speech. These set `OPENAI_API_KEY` and
`SARVAM_API_KEY` in the core process. Set `KUBER_VOICE_OPENAI_DATA_LOCATION` and/or
`KUBER_VOICE_SARVAM_DATA_LOCATION` to the verified processing location for each configured provider.
The selected provider's location must match the workspace's current processing approval in Admin
Settings before transcription or reply synthesis. These settings record the approved location for
the operator's provider deployment. The adapter calls the providers' standard HTTPS endpoints.
The workspace has one approved location. If the two providers are configured for different
locations, only the matching route is enabled for that workspace.

Defaults are `whisper-1` plus `gpt-4o-mini-tts` on the OpenAI route, and `saaras:v4` plus
`bulbul:v4-flash` on the Sarvam route. Sarvam chooses the selected model's default speaker unless
explicitly configured. Override models and speakers in the core environment with
`KUBER_VOICE_OPENAI_STT_MODEL`, `KUBER_VOICE_OPENAI_TTS_MODEL`, `KUBER_VOICE_OPENAI_TTS_VOICE`,
`KUBER_VOICE_SARVAM_STT_MODEL`, `KUBER_VOICE_SARVAM_TTS_MODEL`, and
`KUBER_VOICE_SARVAM_TTS_SPEAKER`. A missing approval or credential blocks speech for that provider.
Both clients also accept typed requests.

Clients discard clips after transcription. Capture stops after 29 seconds for Indic locales and
60 seconds for US English, with a 5 MiB upload limit. The core seals confirmed text and its bounded
history in the existing task store. Both clients request synthesis explicitly and keep the text
reply available through a speech outage. The older `/voice/turn` endpoint returns a transcript and
review instructions. Submit the reviewed text using `/voice/submit` to start a finance task.

## Every parity change must leave

- one shared core/API contract change (if needed);
- web and iOS UI/model updates, or an explicit reason why one surface is intentionally deferred;
- a focused test covering the shared behaviour;
- `pnpm run typecheck`, web `pnpm check`, iOS simulator build, and `git diff --check` evidence;
- a note here when a capability moves from staged to production-ready.

## Workspace provider and message service (ORG-08/09)

Web: Settings → Admin has the Model provider, Message service and OTP service panels (ORG-11), and business
setup offers them as an optional step 2 (ORG-12); the view's `llmReadiness` says whether the agent really uses the model. iOS needs, at minimum, a read-only
status row on its Admin screen (provider, model, key stored with its last four characters, last check, and
which service is in use: workspace, platform or none) from `GET /settings/integrations`, and a button that
opens the web Admin page. Entering or rotating a key on iOS would need the same passkey step-up as the web
(the app's paired-device assertion is not a step-up) and a secure text field that never persists the key;
a "Check connection" button can call `POST /settings/integrations/llm/test` directly. The shared types are
`packages/contracts/src/integrations.ts` (IntegrationsView).

## Approved mailbox connector (ORG-10)

Delivered 15 November 2026. A person who can manage settings and capture into the book (usually a superuser) approves one IMAP
mailbox on **Settings → Admin → Mailbox for bank alerts**: server, account, app password (sealed, write-only), folder, book and the
approved senders (an address, or `@domain`). Kuber opens the folder read-only, searches only those senders, reads only mail from the last
7 days above the last message it read (at most 50 per run), checks each From address against the list again, and turns each completed
debit or credit alert into a provisional email capture made as the approver. OTPs, failed or declined payments, upcoming debits, dues and
collect requests are skipped. A bank statement still confirms every capture, and confirmed email captures feed the recurring payment
proposals like SMS and notifications do. The core reads on a timer (`KUBER_MAILBOX_POLL_MINUTES`, default 15, 0 off) and on **Read now**.
The connector stops, with a plain reason, when the approver loses capture permission. iOS needs no change: the captures appear in the same
provisional lists; the admin screen stays web-only like the other workspace integrations.

## Open work

- Add provider-backed voice fixtures and streaming/realtime voice turns (the current implementation is
  a bounded recorded clip per turn). Keep `KUBER_VOICE_OPENAI_STT_MODEL` configurable because OpenAI
  documents Whisper-1 as an existing model and recommends newer transcription models for new general
  deployments; the requested Whisper default remains explicit in this release.
- Expand the native iOS workspace screens only when a web route has a stable contract and acceptance
  test; until then the workspace tab keeps feature coverage identical.
- Complete production certification: the steps and owners are in Production-Certification.md (not published). Done in the
  repository: iOS privacy manifests, export compliance, one version for the app and the extension, and a scripted archive, export and TestFlight
  upload (`ios/scripts/release.sh`). Open, needing laksh or named owners: the Apple organisation account and App Store Connect record, the privacy
  policy and demo workspace for review, physical-device acceptance after an Xcode update, live provider runs, named sign-offs and production
  infrastructure.