import Foundation
import Combine

struct VoiceClip {
    static let maximumBytes = 5 * 1024 * 1024
    let data: Data
    let contentType: String
    var isValid: Bool { !data.isEmpty && data.count <= Self.maximumBytes }
}

enum VoiceCaptureError: LocalizedError {
    case failed(String)
    var errorDescription: String? {
        switch self { case .failed(let message): message }
    }
}

/// The phone's own speech recogniser, used when Q-Kuber's speech provider can't be reached or
/// refuses (non-Indian languages only). The audio never leaves the phone.
@MainActor
protocol OnDeviceSpeech: AnyObject {
    func transcribe(_ clip: VoiceClip, language: String) async throws -> String
    func speak(_ text: String, language: String, onFinish: @escaping @MainActor (Bool) -> Void) throws
    func stop()
}

@MainActor
protocol VoiceTurnService {
    func transcribeVoice(audioBase64: String, contentType: String, filename: String, language: String) async throws -> VoiceTranscriptResponse
    func submitVoice(_ request: VoiceTaskRequest) async throws -> AgentTask
    func voiceTask(id: String) async throws -> AgentTask
    func speakVoiceTask(id: String, language: String) async throws -> VoiceSpeechResponse
}

/// A hands-free conversation with Q-Kuber's agent, the way QLI's voice works: opening Voice starts
/// listening; a pause ends your turn and sends it (there is no transcript to review); Q-Kuber's reply
/// is spoken and then it listens again; speaking over the reply stops it.
///
/// A pause is not always the end of what you meant: if you carry on before Q-Kuber answers, the new
/// words are added to the same request (the whole clip is transcribed again and re-asked), and a
/// reply never starts while you are speaking.
///
/// What you say still enters the same durable task queue as typed requests, with the same plan
/// gates: anything that would change the books comes back as a plan to approve in Tasks.
@MainActor
final class VoiceConversation: ObservableObject {
    enum State: Equatable {
        case needsConsent, off, starting, listening, hearing, thinking, speaking, paused
        /// Text mode: the microphone is off and you type.
        case typing
        case unavailable(String)
    }
    struct Line: Identifiable, Equatable, Codable {
        enum Role: String, Equatable, Codable { case you, kuber, note }
        var id = UUID()
        let role: Role
        let text: String
        var needsReview = false
        /// What Q-Kuber suggests asking next (from the agent's answer), shown as cards.
        var followUps: [String] = []
    }
    /// A request Q-Kuber accepted but hasn't answered on screen yet. It survives the screen locking,
    /// the app going to the background and the app being closed: the answer is picked up on return.
    struct InFlight: Codable, Equatable { let taskID: String; let said: String; let language: String }
    private struct Saved: Codable { var lines: [Line]; var history: [VoiceHistoryItem]; var inFlight: InFlight?; var savedAt: Date }

    static let consentKey = "voice-consent-v2"
    static let onDeviceProvider = "on-device (Apple)"
    static let maximumWait: Duration = .seconds(180)

    @Published private(set) var state: State
    @Published private(set) var lines: [Line] = [] { didSet { save() } }
    @Published private(set) var level: Float = 0
    @Published private(set) var permissionDenied = false
    /// Mute: the microphone is off but the conversation goes on (Q-Kuber still speaks; cards and answers work).
    @Published private(set) var muted = false
    @Published var language = "en-US"
    /// What the agent is doing right now, from its task progress ("Reading bank balances…").
    @Published private(set) var activity: String?
    enum Mode: String { case voice, text }
    @Published private(set) var mode: Mode
    static let modeKey = "kuber-chat-mode"
    /// Said by the phone shortly after a turn is taken (unless you carry on), so you know Q-Kuber heard you.
    static let fillers = ["On it!", "Sec, checking your books.", "Let me pull that up.", "Got it, looking now."]
    /// Said once each while a long answer is still being worked out, so the wait never feels dead.
    static let stillWorking = ["Still on it, nearly there.", "This one's taking a little longer. Hang tight."]
    static let stillWorkingAfter: [Duration] = [.seconds(12), .seconds(35)]
    /// How long a saved conversation stays on screen (and in Q-Kuber's context) after you leave it.
    static let keepFor: TimeInterval = 24 * 3600
    private var fillerIndex = 0

    private let audio: any HandsFreeAudio
    private let service: any VoiceTurnService
    private let onDevice: (any OnDeviceSpeech)?
    private let defaults: UserDefaults
    private let pollInterval: Duration
    private let fillerDelay: Duration
    /// The turns of the request Q-Kuber hasn't answered yet; a turn that follows is added to them.
    private var unanswered: [Data] = []
    /// Where that request is shown, so a continuation updates it rather than adding a line.
    private var pendingLine: UUID?
    /// You are mid-turn (speech started, not yet ended or discarded).
    private var userTalking = false
    private var history: [VoiceHistoryItem] = [] { didSet { save() } }
    private(set) var inFlight: InFlight? { didSet { save() } }
    private let transcriptURL: URL?
    private var restoring = false
    private var revision = 0
    private var work: Task<Void, Never>?
    private var visible = false
    private var sceneActive = true
    private var userPaused = false
    /// Q-Kuber says hello once each time the Voice tab opens.
    private var greeted = false

    init(audio: any HandsFreeAudio, service: any VoiceTurnService, onDevice: (any OnDeviceSpeech)? = nil,
         defaults: UserDefaults = .standard, pollInterval: Duration = .seconds(1), fillerDelay: Duration = .milliseconds(1500),
         transcriptURL: URL? = nil, stillWorkingAfter: [Duration] = VoiceConversation.stillWorkingAfter) {
        self.audio = audio; self.service = service; self.onDevice = onDevice
        self.defaults = defaults; self.pollInterval = pollInterval; self.fillerDelay = fillerDelay
        self.transcriptURL = transcriptURL; self.stillWorkingDelays = stillWorkingAfter
        let savedMode = Mode(rawValue: defaults.string(forKey: Self.modeKey) ?? "") ?? .voice
        mode = savedMode
        state = savedMode == .text ? .typing : (defaults.bool(forKey: Self.consentKey) ? .off : .needsConsent)
        audio.onEvent = { [weak self] event in self?.handle(event) }
        restore()
    }
    private let stillWorkingDelays: [Duration]

    /// Where the conversation is kept on the phone (encrypted while the phone is locked), one per pairing.
    static func transcriptFile(for key: String) -> URL? {
        guard let dir = try? FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true) else { return nil }
        let safe = key.map { $0.isLetter || $0.isNumber ? $0 : "-" }
        return dir.appendingPathComponent("kuber-chat-\(String(safe)).json")
    }

    private func restore() {
        guard let url = transcriptURL, let data = try? Data(contentsOf: url),
              let saved = try? JSONDecoder().decode(Saved.self, from: data),
              Date().timeIntervalSince(saved.savedAt) < Self.keepFor else { return }
        restoring = true
        lines = saved.lines; history = saved.history; inFlight = saved.inFlight
        restoring = false
    }

    private func save() {
        guard !restoring, let url = transcriptURL else { return }
        let saved = Saved(lines: Array(lines.suffix(60)), history: history, inFlight: inFlight, savedAt: Date())
        guard let data = try? JSONEncoder().encode(saved) else { return }
        try? data.write(to: url, options: [.atomic, .completeFileProtection])
    }

    /// Starts a fresh conversation: clears the screen and what Q-Kuber is told about earlier turns.
    func clearConversation() {
        guard ![.thinking, .starting].contains(state) else { return }
        lines = []; history = []; inFlight = nil
    }

    var hasConsent: Bool { defaults.bool(forKey: Self.consentKey) }

    // MARK: screen lifecycle

    /// The Voice tab became visible: start listening straight away (after the one-time consent).
    func appear() async {
        visible = true
        await startIfWanted()
        if mode == .text { resumeInFlight() }
    }

    func disappear() {
        visible = false
        greeted = false
        if muted { muted = false; audio.setMuted(false) }   // opening the tab again always listens
        shutDown(to: restingState)
    }

    /// Voice or text. Text closes the microphone; voice opens it (and greets).
    func setMode(_ next: Mode) async {
        guard next != mode else { return }
        mode = next
        defaults.set(next.rawValue, forKey: Self.modeKey)
        if next == .text { shutDown(to: .typing) }
        else { state = hasConsent ? .off : .needsConsent; await startIfWanted() }
    }

    private var restingState: State { mode == .text ? .typing : (hasConsent ? .off : .needsConsent) }
    /// Where a finished or failed turn returns to.
    private var idleState: State { mode == .text ? .typing : .listening }

    func setSceneActive(_ active: Bool) async {
        sceneActive = active
        if active { await startIfWanted(); if mode == .text { resumeInFlight() } } else { shutDown(to: restingState) }
    }

    func grantConsent() async {
        defaults.set(true, forKey: Self.consentKey)
        state = .off
        await startIfWanted()
    }

    /// Mute stops only the microphone; Pause stops everything.
    func setMuted(_ on: Bool) {
        guard on != muted else { return }
        muted = on
        audio.setMuted(on)
        if on {
            userTalking = false
            if state == .hearing { state = .listening }
        }
    }

    func pause() {
        userPaused = true
        shutDown(to: .paused)
    }

    func resume() async {
        userPaused = false
        await startIfWanted()
    }

    /// Stops Q-Kuber mid-sentence and listens (the same as speaking over it).
    func interruptReply() {
        guard state == .speaking else { return }
        audio.stopPlayback()
        state = .listening
    }

    private func startIfWanted() async {
        guard visible, sceneActive, hasConsent, !userPaused, mode == .voice else { return }
        guard [.off, .paused].contains(state) || { if case .unavailable = state { return true }; return false }() else { return }
        state = .starting
        let current = revision
        let allowed = await audio.requestPermission()
        guard revision == current, state == .starting, visible, sceneActive, !userPaused else { return }
        guard allowed else {
            permissionDenied = true
            state = .unavailable("Microphone access is off. Allow it in Settings to talk to Q-Kuber.")
            return
        }
        permissionDenied = false
        do {
            try audio.start()
            audio.setMuted(muted)
            state = .listening
            if inFlight != nil { greeted = true; resumeInFlight(); return }
            if !greeted {
                greeted = true
                audio.say(lines.isEmpty ? Self.greeting(for: language) : Self.welcomeBack(for: language), language: language)
                state = .speaking
            }
        } catch {
            state = .unavailable("The microphone couldn't start. \(error.localizedDescription)")
        }
    }

    private func shutDown(to next: State) {
        revision += 1
        work?.cancel(); work = nil
        forgetPending(); userTalking = false
        audio.stop()
        level = 0
        state = next
    }

    // MARK: microphone events

    func handle(_ event: VoiceEngineEvent) {
        switch event {
        case .level(let value):
            level = value
        case .speechStarted:
            guard !muted else { return }
            userTalking = true
            switch state {
            case .speaking:
                audio.stopPlayback(); state = .hearing           // barge-in
            case .thinking:
                // You're carrying on: silence the "on it" line and wait for the rest of the turn.
                if audio.isPlaying { audio.stopPlayback() }
            case .listening:
                state = .hearing
            default: break
            }
        case .speechDiscarded:
            userTalking = false
            if state == .hearing { state = .listening }
        case .turn(let wav):
            userTalking = false
            guard !muted, [.hearing, .listening, .thinking].contains(state), mode == .voice else { return }
            take(wav)
        case .playbackFinished:
            if state == .speaking { state = .listening }   // the "on it" line ending while thinking changes nothing
        case .failed(let message):
            shutDown(to: .unavailable(message))
        }
    }

    /// Conversation starters shown as cards; tapping one asks it as if it had been said.
    static let suggestions = [
        "What's my cash balance?", "Any bills due this week?", "Who owes us money?",
        "How are this month's expenses?", "How did last quarter go?", "Anything I should approve?",
    ]

    /// A tapped card: the same turn as speech, without the transcription step.
    func ask(_ text: String) {
        guard [.listening, .hearing, .speaking, .thinking, .typing].contains(state) else { return }
        if audio.isPlaying { audio.stopPlayback() }
        revision += 1; work?.cancel()
        forgetPending(); inFlight = nil
        let current = revision, language = language
        state = .thinking
        acknowledge(current)
        work = Task { [weak self] in await self?.run(said: text, language: language, revision: current) }
    }

    // MARK: one turn

    /// A finished turn. While the previous request is still unanswered this one continues it:
    /// the request in flight is dropped and the whole thing, both parts, is asked again.
    private func take(_ wav: Data) {
        let continuing = state == .thinking && !unanswered.isEmpty
        let clip = VoiceClip(data: CaptureProcessor.joined(continuing ? unanswered + [wav] : [wav]), contentType: "audio/wav")
        guard clip.isValid else { state = continuing ? .thinking : .listening; return }
        if !continuing { forgetPending() }
        inFlight = nil   // a continuation re-asks; the earlier request's answer is no longer wanted
        unanswered.append(wav)
        revision += 1; work?.cancel()
        let current = revision, language = language
        state = .thinking
        if !continuing { acknowledge(current) }
        work = Task { [weak self] in
            await self?.run(clip, language: language, revision: current)
        }
    }

    private func run(_ clip: VoiceClip, language: String, revision current: Int) async {
        // 1. What you said.
        let text: String
        do {
            text = try await transcript(of: clip, language: language)
        } catch {
            guard live(current) else { return }
            note("Q-Kuber couldn't hear that. \(error.localizedDescription)")
            apologise("Sorry, I didn't catch that. Say it again?")
            forgetPending(); state = idleState; return
        }
        guard live(current) else { return }
        await run(said: text, language: language, revision: current)
    }

    private func run(said raw: String, language: String, revision current: Int) async {
        let said = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !said.isEmpty else { forgetPending(); state = idleState; return }
        if let id = pendingLine, let i = lines.firstIndex(where: { $0.id == id }) {
            lines[i] = Line(role: .you, text: said)
            pendingLine = lines[i].id
        } else {
            lines.append(Line(role: .you, text: said))
            pendingLine = lines.last?.id
        }
        activity = nil

        // 2. The agent's answer (the same task queue and plan gates as a typed request).
        let task: AgentTask
        do {
            task = try await service.submitVoice(VoiceTaskRequest(text: String(said.prefix(2000)), history: history))
        } catch {
            guard live(current) else { return }
            note("Q-Kuber couldn't take that request. \(error.localizedDescription)")
            apologise("Sorry, I couldn't send that. Try again?")
            forgetPending(); activity = nil; state = idleState; return
        }
        inFlight = InFlight(taskID: task.id, said: said, language: language)
        guard live(current) else { return }
        await follow(task, said: said, language: language, revision: current)
    }

    /// Picks up the answer to a request that was in flight when you left (screen locked, app closed).
    private func resumeInFlight() {
        guard let pending = inFlight, work == nil || state != .thinking else { return }
        revision += 1; work?.cancel()
        let current = revision
        state = .thinking
        work = Task { [weak self] in
            guard let self else { return }
            do {
                let task = try await self.service.voiceTask(id: pending.taskID)
                guard self.live(current) else { return }
                await self.follow(task, said: pending.said, language: pending.language, revision: current)
            } catch {
                guard self.live(current) else { return }
                self.inFlight = nil
                self.note("Q-Kuber couldn't find the answer to your last question. Ask again?")
                self.state = self.idleState
            }
        }
    }

    private func follow(_ first: AgentTask, said: String, language: String, revision current: Int) async {
        var task = first
        do {
            let clock = ContinuousClock(), started = clock.now, deadline = started.advanced(by: Self.maximumWait)
            var cues = 0
            while ["queued", "running"].contains(task.status), task.result == nil {
                try await Task.sleep(for: pollInterval)
                guard live(current) else { return }
                if clock.now > deadline {
                    note("Q-Kuber is still working on that. You'll find it in Tasks.")
                    inFlight = nil; forgetPending(); activity = nil; state = idleState; return
                }
                // Patience: a word now and then on a long wait, never over you or another line.
                if cues < stillWorkingDelays.count, clock.now - started >= stillWorkingDelays[cues] {
                    if mode != .voice || !language.hasPrefix("en") { cues += 1 }
                    else if !userTalking, !audio.isPlaying {   // otherwise try again on the next poll
                        audio.say(Self.stillWorking[min(cues, Self.stillWorking.count - 1)], language: language)
                        cues += 1
                    }
                }
                task = try await service.voiceTask(id: task.id)
                if let step = task.progress?.current, !step.isEmpty { activity = step }
            }
        } catch {
            guard live(current) else { return }
            note("Q-Kuber couldn't take that request. \(error.localizedDescription)")
            apologise("Sorry, something went wrong on my side. Try again?")
            inFlight = nil; forgetPending(); activity = nil; state = idleState; return
        }
        guard live(current) else { return }
        // Never answer over you: if you're mid-sentence, wait for it. If it becomes a turn, that
        // turn continues this request (and this answer is dropped); if it was only a noise, go on.
        while userTalking {
            try? await Task.sleep(for: .milliseconds(100))
            guard live(current) else { return }
        }
        inFlight = nil
        forgetPending()
        activity = nil
        guard let result = task.result, !result.reply.isEmpty else {
            let waiting = task.status == "blocked" || task.status == "waiting"
            note(waiting ? (task.question.map { "Q-Kuber needs to know: \($0.question) Answer it in Tasks." } ?? "Q-Kuber needs something from you in Tasks before it can answer.")
                         : "Q-Kuber couldn't finish that (\(task.status)).")
            apologise(waiting ? "I need one thing from you first. It's in Tasks." : "Sorry, I couldn't finish that one.")
            state = idleState; return
        }
        let followUps = Self.followUps(from: result.suggestions ?? [], excluding: said)
        lines.append(Line(role: .kuber, text: result.reply, needsReview: result.needsReview, followUps: followUps))
        history = Array((history + [VoiceHistoryItem(role: "user", text: String(said.prefix(4000))),
                                    VoiceHistoryItem(role: "assistant", text: String(result.reply.prefix(4000)))]).suffix(8))

        // 3. Speak it, then listen again (text mode just shows it).
        guard mode == .voice, state != .off, state != .paused else { if mode == .text { state = .typing }; return }
        do {
            let speech = try await service.speakVoiceTask(id: task.id, language: language)
            guard live(current) else { return }
            guard let data = Data(base64Encoded: speech.audioBase64), !data.isEmpty else { throw VoiceCaptureError.failed("The reply audio was empty.") }
            try audio.play(data)
            state = .speaking
        } catch {
            guard live(current) else { return }
            note("Q-Kuber's voice is unavailable; the answer is above. \(error.localizedDescription)")
            state = idleState
        }
    }

    /// Up to three distinct follow-ups, never the question just asked.
    static func followUps(from suggestions: [String], excluding said: String) -> [String] {
        var seen = Set([said.lowercased()]), out: [String] = []
        for s in suggestions.map({ $0.trimmingCharacters(in: .whitespacesAndNewlines) }) where !s.isEmpty && s.count <= 80 {
            if seen.insert(s.lowercased()).inserted { out.append(s) }
            if out.count == 3 { break }
        }
        return out
    }

    /// Cards to offer now: Q-Kuber's own follow-ups to its last answer, else the starters.
    var nextQuestions: (title: String, items: [String]) {
        if let last = lines.last(where: { $0.role != .note }), last.role == .kuber, !last.followUps.isEmpty {
            return ("You could ask", last.followUps)
        }
        return ("Try asking", Self.suggestions)
    }

    private func transcript(of clip: VoiceClip, language: String) async throws -> String {
        do {
            let result = try await service.transcribeVoice(audioBase64: clip.data.base64EncodedString(), contentType: clip.contentType,
                                                           filename: "voice.wav", language: language)
            return result.transcript
        } catch {
            // Non-Indian languages may fall back to the phone's own recogniser; Indian ones report it.
            if let onDevice, VoiceLanguageRouting.allowsOnDeviceFallback(language),
               let text = try? await onDevice.transcribe(clip, language: language),
               !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                return text
            }
            throw error
        }
    }

    static func welcomeBack(for language: String) -> String {
        switch String(language.prefix(2)) {
        case "hi": "वापस आ गए! आगे बताओ?"
        default: "Hey, welcome back! What's next?"
        }
    }

    static func greeting(for language: String) -> String {
        switch String(language.prefix(2)) {
        case "hi": "हाय! बताओ, कैसे मदद करूँ?"
        default: "Hey! How can I help?"
        }
    }

    /// The "on it" line, so a long agent turn never feels like silence (voice mode, English). It
    /// waits a moment first: said the instant you pause, it talks over you finishing your sentence.
    private func acknowledge(_ current: Int) {
        guard mode == .voice, language.hasPrefix("en") else { return }
        let line = Self.fillers[fillerIndex % Self.fillers.count], language = language, delay = fillerDelay
        fillerIndex += 1
        Task { [weak self] in
            if delay > .zero { try? await Task.sleep(for: delay) }
            guard let self, self.revision == current, self.state == .thinking, !self.userTalking, !self.audio.isPlaying else { return }
            self.audio.say(line, language: language)
        }
    }

    private func forgetPending() { unanswered = []; pendingLine = nil }

    /// A short, kind spoken line when something goes wrong, so a failure is never just silence.
    private func apologise(_ text: String) {
        guard mode == .voice, language.hasPrefix("en"), !userTalking, !audio.isPlaying else { return }
        audio.say(text, language: language)
    }

    private func live(_ current: Int) -> Bool { revision == current && !Task.isCancelled }

    private func note(_ text: String) {
        lines.append(Line(role: .note, text: text))
    }
}
