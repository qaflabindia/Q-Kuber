# Web/iOS parity and device acceptance evidence

Date: 2026-10-30
Tested source commit: `7dcca9e`

## Automated checks

| Check | Result | Notes |
|---|---|---|
| Web Svelte check | **Passed** | `pnpm --dir apps/web check`; zero reported errors/warnings |
| Native iPhone SDK build | **Passed** | `xcodebuild -project ios/Kuber/Kuber.xcodeproj -scheme Kuber -sdk iphoneos -configuration Debug -derivedDataPath /tmp/kuber-d06-derived-current build CODE_SIGNING_ALLOWED=NO -quiet` |
| Device enumeration | **Passed** | CoreDevice sees the paired iPhone 15 Pro Max as available with Developer Mode enabled |
| Signed device build/install | **Partly passed (22 Nov 2026)** | Xcode 26.6 (17F113) now mounts the developer disk image services and installs and launches on the iPhone (see *Physical device run, 22 November 2026*). The full build with the Share extension and App Group is still blocked by Apple signing (no Xcode account, App Group profile not issued) |

The QR scanner actor-isolation warning was fixed in `QRScannerView.swift` by capturing the camera
session before crossing to the background queue. The current SDK build is warning-free for that
path.

## Surface matrix

| Surface | Web | Native iOS | Acceptance state |
|---|---|---|---|
| Shared workspace/navigation | SvelteKit shell and role-aware routes | `WKWebView` workspace tab | Code parity; physical UI proof open |
| Raw document capture/review | `/scan`, `/review` | Scan and Review tabs | Shared API and approval boundary; live extraction/device proof open |
| Payment-message capture | Message capture route | Capture tab with explicit share/paste | Platform-safe parity; silent SMS is not supported by iOS |
| Voice conversation | Browser recorded turn | Native microphone/audio tab | Shared signed route; live provider, interruption and device proof open |
| Logical combined reporting | `/reports/consolidation` | Reports tab | Shared read API; physical/accessibility proof open |

## Manual acceptance still required

- Signed archive/install on a real iPhone and pairing over the intended LAN/deployment origin.
- VoiceOver traversal, Dynamic Type sizes, contrast, reduced-motion behavior and focus order.
- Offline/timeout/retry behavior for scan, capture, review, voice and reports.
- Camera, microphone, Share Sheet and WebView hand-off on supported iOS versions.
- Role-change/revocation behavior on both surfaces after a session is already open.
- D04 Finance owner acceptance before this parity gate can be released.

This artifact is engineering evidence only. D06 remains partial until the manual matrix is witnessed
and a signed build is retained.

## iOS request and report loading follow-up, 31 October 2026

Scope is the current working tree after `1318279`.

- Workspace navigation retains the current page across SwiftUI updates and reloads that page.
- Signed native requests now construct the URL path and query separately and sign the encoded
  request target. Report period filters reach the query string. Tenant, book, draft, group and step
  identifiers are encoded as individual path segments.
- Native Reports publishes the list and details together, discards results for superseded filters,
  clears the previous report when filters change and offers Retry after group or detail failures.
- The standalone Swift checks in `ios/Kuber/Tests/RequestTargetTests.swift` passed. They cover
  filtered and unfiltered requests, reserved characters, Unicode, percent encoding, base path
  prefixes and invalid request targets. The file includes the commands to reproduce the checks.
- Unsigned Debug builds passed for the generic iPhone and iOS Simulator SDK destinations.
  The simulator compilation reports an existing unreachable Secure Enclave branch warning in
  `KeyManager.swift`. TypeScript typecheck and Svelte check passed with zero Svelte diagnostics.

The report loading transitions and Workspace navigation still require interactive acceptance.
No signed installation or physical-device interaction was performed in this follow-up. The manual
acceptance matrix above remains open.

## Pairing and connection follow-up, 2 November 2026

Scope is the working tree based on `d5404e2`.

- Pairing observes an already pending system link when the view first appears. Submission is
  guarded while a redemption is running, and the form is disabled during that request. Pending
  links are cleared after successful pairing.
- Advanced pairing settings validate HTTP/HTTPS addresses and expose an optional web workspace
  address. Invalid saved core addresses fall back to the platform's development default.
- Workspace URLs preserve the configured core address by default. Port 8080 retains the existing
  development mapping to HTTP port 3000. An explicit web address overrides that mapping.
- URLSession evaluates system certificate trust first, then falls back to the embedded local CA.
  This allows publicly trusted deployments to use the system roots while retaining local CA
  hostname and expiry validation.
- Standalone Swift connection/address/link checks and the existing request-target checks passed.
  Reproduction commands are in `ios/Kuber/Tests/ConnectionSettingsTests.swift` and
  `ios/Kuber/Tests/RequestTargetTests.swift`.
- Unsigned Debug builds passed for generic iPhone and iOS Simulator SDK destinations. TypeScript
  typecheck and Svelte check passed with zero Svelte diagnostics.

Cold-launch link delivery, repeated interaction during pairing, and connections to both public-CA
and development-CA servers still require interactive acceptance. No signed install or physical-device
interaction was performed in this follow-up.

## Intake and review follow-up, 2 November 2026

- Native review reads account control flags from the existing accounts endpoint for each draft's
  own book. Party assignment is restricted to control-account lines, including custom accounts.
  Held or unknown parties, resolved drafts and failed blocking checks disable approval. Advisory
  checks remain reviewable. A metadata refresh clears party choices that are no longer valid.
- Account/party loading has explicit refresh and retry controls. Queue loading clears old errors,
  exposes failed refreshes while retaining existing rows and ignores superseded responses.
- Scan and message capture guard against overlapping submissions and disable input replacement
  during a request. Message capture snapshots the submitted source/text and clears only that
  submitted content after success. Approval and rejection also guard overlapping actions.
- `ios/Kuber/Tests/ReviewRulesTests.swift` passed using deterministic fixtures for custom control
  accounts, ordinary lines, explicit party assignment, held/missing parties, resolved drafts and
  blocking/advisory checks. The file contains reproduction commands.
- Unsigned Debug builds passed for generic iPhone and iOS Simulator SDK destinations. The existing
  simulator Secure Enclave branch warning remains. TypeScript typecheck and Svelte check passed
  with zero Svelte diagnostics. `git diff --check` passed.

This consumes existing core account, party and draft APIs. Interactive camera, rapid-tap,
network-loss and approval/rejection acceptance still require device testing. No live extraction or
provider inference was run in this follow-up.

## Native task monitoring follow-up, 3 November 2026

- Added a native Tasks tab that consumes the existing signed orchestrator endpoints. It groups
  queued, in-progress, yet-to-begin, attention, completed, failed and cancelled work. Users can
  submit tasks immediately or save them for later, inspect answers and activity, and use the
  server-supported start/retry/cancel actions. Financial proposals still require the existing
  review workflow in Workspace.
- The server owns execution and concurrency. The native screen refreshes every five seconds
  while active and supports pull-to-refresh; leaving the screen does not stop queued work.
  The endpoint currently lists up to 100 of the principal's own tasks in the paired book.
- Unconfirmed submissions retain their exact payload and request UUID in the device-only Keychain,
  scoped to the core address and pairing. Retry uses the same request after network loss or app
  relaunch. A failed private-journal write prevents sending. Definitive permission, validation or
  queue-limit rejections allow correcting the form. Forgetting the pairing clears its pending request.
- Refresh responses begun before a mutation cannot overwrite newer state. An uncertain action
  followed by a failed refresh disables further decisions until a successful refresh. Running
  work exposes no cancellation action, matching the server's current execution contract.
- Deterministic standalone Swift checks pass for the task JSON contract, review-required results,
  allowed actions, validation, overlapping reads, duplicate submission guards, lost responses,
  restored request IDs, rejected requests and failed action reconciliation. Existing connection,
  request-target and review-rule checks pass. Reproduction commands are in
  `ios/Kuber/Tests/TaskMonitorTests.swift` and the existing test files.

This slice changes only the native client and its acceptance evidence; it consumes the existing
core API and leaves web implementation to the separate web workstream. Signed install, interactive
task-screen/accessibility acceptance and real-device network-loss testing remain open. No live
model/provider test was run.

Unsigned Debug builds passed for both `generic/platform=iOS` and `generic/platform=iOS Simulator`
using the installed Xcode 26.6 SDKs. `git diff --check` passed. These are compile/link checks,
not an interactive simulator or signed-device acceptance claim.

## Native voice lifecycle follow-up, 3 November 2026

- Voice now requests system microphone permission after consent, shows a Settings action for a
  refusal, and guards repeated taps. A permission grant waits for an active scene before starting
  recording. Backgrounding, leaving the screen or withdrawing consent invalidates the pending grant.
- Recording uses a valid play-and-record session, a visible elapsed-time indicator and the native
  recorder's 60-second limit. A clip that reaches the limit is held for explicit Send or Discard.
  Manual Stop and Ask retains the existing direct-send flow. Empty or oversized clips fail locally.
- Capture and playback stop on screen exit, inactive/background transitions, audio interruption,
  disconnected audio devices and audio-service resets. Sessions deactivate after use. Playback
  has a visible Stop control and reports unreadable audio or playback failures.
- Replaced the literal, reused temporary filename with unique paths in a private, protected
  recording directory. Normal finish/discard removes the file; the next process launch attempts
  cleanup of abandoned clips and the legacy filename. Reply audio and held clips stay in memory
  and are cleared when the flow is interrupted; there is no persisted voice conversation audio.
- Cancellation invalidates outstanding responses, so a late result cannot replace a newer turn.
  Failed or stopped requests are not replayed automatically: a request may already have reached
  the server. Session history remains capped at eight entries, each within the server's 4000
  UTF-16-unit limit without splitting surrogate pairs. A recording retains its selected language.
- Deterministic Swift checks pass for consent, denied/pending permission, the permission-sheet
  activation race, rapid taps, start failures, empty/oversized clips, duration completion, duplicate
  sends, language snapshots, late cancelled responses, playback failures and bounded history.
  File checks verify unique paths and cleanup confined to the recording directory. Commands are
  in `ios/Kuber/Tests/VoiceConversationTests.swift` and `VoiceRecordingFilesTests.swift`.
- Unsigned Debug builds passed for generic iPhone and iOS Simulator SDK destinations with Xcode
  26.6. `git diff --check` passed. Core/web contracts and provider routing are unchanged by this slice.

Physical microphone/Bluetooth/interruption and VoiceOver acceptance remain open. These deterministic
checks and SDK builds do not establish audio quality or provider operation. No live LLM, speech
provider request, signed install or physical-device interaction was performed.

## Transcript review and task progress, 8 November 2026

- The Voice tab presents a transcript for correction before any finance work begins. The editor
  prompts users to check names, amounts, dates and account IDs, shows the transcription language
  and provider, and marks confidence unavailable when the provider does not return it. Typed
  requests use the same editor without microphone access. Recording is capped at 29 seconds for
  the native Indic locales and 60 seconds for US English, with a 5 MiB clip limit.
- The signed transcription route checks consent and the workspace's processing approval before
  provider access. The signed submit route queues only reviewed text and bounded history. Retries
  within the Voice session reuse the same request ID. The Voice tab shows the task result and
  directs the user to Tasks for durable status or Workspace for proposal review. Explicit Play
  fetches speech for that task. Playback errors leave the text reply available.
- Native Tasks shows current activity, attempt steps, work counts, timing, worker lease status,
  recent activity and errors. Polling continues while task details are open. The client accepts
  earlier task responses that have no progress fields.
- The browser follows the same stages. The agent page grants microphone access to its own origin.
  The browser sends signed, bounded requests through the web tier and shows speech playback
  alongside the saved text. Leaving or cancelling the request propagates a disconnect to core.
  See [voice provider configuration](Mobile-Web-Parity-Plan.md#voice-provider-configuration).
- Verification passed for 167 focused TypeScript tests, 186 offline middleware tests, the Swift
  voice and task checks, and unsigned generic iPhone and simulator SDK builds. The production web
  build passed. Svelte check reported zero errors and two existing organisation-page warnings.
- Playwright used a synthetic microphone and a fixture core to verify transcript review, edited-only
  submission, readable replies through speech failure, playback controls, consent cleanup, a 5 MiB
  upload, and cancellation after upload. CoreDevice listed the paired iPhone as disconnected.

Live speech-provider operation, signed installation, and interactive microphone, Bluetooth,
VoiceOver and network recovery acceptance remain open.

## Recurring payments from confirmed messages, 13 November 2026

- The core proposes a weekly or monthly recurring receipt or payment from three or more bank-confirmed SMS,
  notification or email captures with the same payee, the identical amount and a steady day
  (`modules/cash/src/recurring.ts`). Proposing writes nothing. A person with `cash.manage` accepts a proposal as a
  recurring cash-forecast assumption (never a journal) or dismisses it with a reason; decided patterns are not offered
  again. The provisional-source record now keeps each capture's channel; older rows are backfilled from their
  `TransactionExtracted` event on first read.
- Web: the Cash page lists the proposals with their evidence, Add to forecast (owner, optional end date) and Dismiss.
  iOS: the Capture tab shows a Recurring payments card with the same decisions. A refused decision changes nothing;
  an already-decided or no-longer-evidenced proposal refreshes from the server; an unconfirmed decision disables further
  decisions until a refresh succeeds, and reads begun before a decision cannot overwrite it.
- Verification: `tests/recurring-proposals.test.ts` (11 tests: rules, ledger end to end, HTTP permissions, dismissal,
  coverage by an existing assumption, reversal, channel backfill) and the full suite passed (2,424 passed, 13 skipped).
  TypeScript typecheck passed; Svelte check reported zero errors and the two existing organisation-page warnings.
  With Xcode 26.6 (17F113): `ios/Kuber/Tests/RecurringProposalsTests.swift` passed, the six existing standalone Swift
  checks passed, and unsigned Debug builds succeeded for generic iPhone and iOS Simulator (only the existing
  `KeyManager.swift` Secure Enclave warning).

Signed installation, interactive Capture-tab and VoiceOver acceptance, and finance-owner acceptance remain open.

## Share Sheet extension, 13 November 2026

- New `KuberShare` app extension (bundle `com.kuber.app.share`, App Group `group.com.kuber.app`). Share › Kuber from
  Messages, PhonePe, Google Pay, Paytm or Mail opens a small sheet with the shared text and the source (SMS, app
  notification, email). Save writes it to the App Group inbox (`Kuber/SharedInbox.swift`): one JSON file per message,
  atomic with complete file protection, at most 50 messages of up to 10,000 characters, expiring after 30 days. The
  extension holds no signing key and makes no network request.
- The Capture tab shows "Shared with Kuber" with Send, Edit and Discard. Send uses the signed `/messages` capture with
  the shared date as `on`, so a retry after a lost response is the same signal and is reported as a duplicate; the item
  leaves the inbox only after the server confirms it. Without the App Group container (unsigned builds) the extension
  explains that the user should paste instead.
- Verification with Xcode 26.6 (17F113): `ios/Kuber/Tests/SharedInboxTests.swift` and `RecurringProposalsTests.swift`
  passed; `xcodebuild -list` shows targets Kuber and KuberShare; unsigned Debug builds succeeded for generic iPhone
  (no warnings) and iOS Simulator (only the existing `KeyManager.swift` warning), with `KuberShare.appex` embedded in
  `Kuber.app/PlugIns` and its `NSExtension` keys as declared.

A signed install is needed to exercise the share sheet itself: automatic signing must register the App Group for both
bundle identifiers. Share-sheet appearance in each source app and VoiceOver acceptance remain open.

## Release archive check (15 November 2026)

At `c5ec8ba`, on laksh's Mac with Xcode 26.6 (17F113): all 8 Swift test files passed, and `ios/scripts/release.sh check` passed. The unsigned
Release archive builds, the Share extension is embedded, both privacy manifests are present and lint clean, the app and the extension are both
0.1 (1), `ITSAppUsesNonExemptEncryption` is false, and the Release build has no ATS exception. The Simulator build succeeded with the known
`KeyManager.swift:75` warning. Signing, upload and physical-device runs are open; see `docs/Production-Certification.md`.

## Physical device run (22 November 2026)

Device: laksh's iPhone 15 Pro Max (iPhone16,2), Developer Mode, paired to the Mac in CoreDevice. Mac: Xcode 26.6 (17F113).
Source: `local/live-stack` at `f4f184b`, with no uncommitted iOS changes. Stack: local Docker, core `https://Lakshs-MacBook-Air.local:8080`.

- **Full signed build: still blocked.** With `-allowProvisioningUpdates`, the build stops at "No Accounts" in Xcode, and the team's wildcard profile
  does not include App Groups (`group.com.kuber.app`) for Kuber and KuberShare.
- **Temporary build: passed.** This was a scratch copy without the KuberShare target and without the App Group entitlement. The Debug device build
  succeeded with no Swift warnings. `devicectl device install app` and `process launch` worked, and the developer disk image services were
  enabled, which clears the 30 October disk-image blocker.
- **Pairing: passed.** laksh made the code from Settings → Members and access → Pair a device as Maya Sen (`superuser:maya`) in
  `demo-aster-23e1cbb0fd2c`, confirmed it with a passkey, set Advanced → Core address by hand (the web has no `KUBER_DEVICE_CORE_URL`, so the
  QR carries no core address) and scanned it. `identity.devices` shows the new device, which is not revoked.
- **Workspace sign-in with the device key: passed.** The device created a web sign-in code, which was used 15 ms later, giving a web session
  bound to the device (`identity.sessions.device_id` set).
- **Checked on the phone by laksh: passed.** The Workspace tab has the web top bar as its only header, clear of the status bar.
  Pull-to-refresh reloads it. "This iPhone" appears in the Tenants toolbar with the Aster pairing. Menu pages (Cash, Reports, Payables) fit
  the screen with no sideways scrolling, and wide tables become one card per row.
- **Not checked:** whether the earlier, now unknown, pairing was dropped with a message at first launch (not reported). Also not checked:
  Share › Kuber (needs the full build), scan, voice, VoiceOver, largest Dynamic Type, Reduce Motion, and airplane mode during a send.
