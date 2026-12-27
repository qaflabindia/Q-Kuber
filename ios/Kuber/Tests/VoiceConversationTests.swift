import Foundation

// Run from the repository root:
// xcrun swiftc -module-cache-path /tmp/kuber-swift-module-cache -swift-version 6 ios/Kuber/Kuber/Models.swift ios/Kuber/Kuber/TaskModels.swift ios/Kuber/Kuber/VoiceConversation.swift ios/Kuber/Kuber/VoiceLanguageRouting.swift ios/Kuber/Kuber/TurnDetector.swift ios/Kuber/Kuber/HandsFreeAudio.swift ios/Kuber/Tests/VoiceConversationTests.swift -o /tmp/kuber-voice-tests
// /tmp/kuber-voice-tests
@main
enum VoiceConversationTests {
    @MainActor
    static func main() async throws {
        try turnDetector()
        try wavHeader()
        try await handsFree()
        try await keepsContext()
        print("voice tests passed")
    }

    // MARK: turn detector

    static func turnDetector() throws {
        var d = TurnDetector()
        func feed(_ db: Float, ms: Int, speaking: Bool = false) -> [TurnDetector.Event] {
            (0..<(ms / 20)).map { _ in d.observe(db: db, frameMs: 20, agentSpeaking: speaking) }.filter { $0 != .none }
        }
        precondition(feed(-60, ms: 400).isEmpty)                         // calibrates on the room
        precondition(feed(-20, ms: 100).isEmpty)                         // a cough doesn't open a turn
        precondition(feed(-60, ms: 100).isEmpty)
        precondition(feed(-20, ms: 200) == [.started(bargeIn: false)])   // 160 ms of speech does
        precondition(feed(-60, ms: 1000).isEmpty)                        // a thinking pause mid-sentence doesn't end it
        precondition(feed(-22, ms: 600).isEmpty)
        let end = feed(-60, ms: 1300)
        guard case .ended(let spoken)? = end.first, end.count == 1 else { preconditionFailure("turn should end after 1.2 s of silence") }
        precondition(spoken >= 700)

        // While Kuber speaks, its own leakage (just above the normal bar) doesn't interrupt it...
        precondition(feed(-40, ms: 1000, speaking: true).isEmpty)
        // ...but a real interruption, louder and sustained, does.
        precondition(feed(-15, ms: 500, speaking: true) == [.started(bargeIn: true)])
        _ = feed(-60, ms: 1300)
        precondition(!d.inTurn)
    }

    static func wavHeader() throws {
        let wav = CaptureProcessor.wav([0, 0.5, -0.5, 1])
        precondition(wav.count == 44 + 8)
        precondition(wav.prefix(4) == Data("RIFF".utf8) && wav[8..<12] == Data("WAVE".utf8))
        let rate = wav[24..<28].withUnsafeBytes { $0.loadUnaligned(as: UInt32.self) }
        precondition(UInt32(littleEndian: rate) == 16_000)
        // Two turns join into one clip: both sets of samples plus a 250 ms gap, with a correct header.
        let joined = CaptureProcessor.joined([wav, CaptureProcessor.wav([0.25, 0.25])])
        precondition(joined.count == 44 + 8 + 4000 * 2 + 4)
        let size = joined[40..<44].withUnsafeBytes { $0.loadUnaligned(as: UInt32.self) }
        precondition(Int(UInt32(littleEndian: size)) == joined.count - 44)
        precondition(CaptureProcessor.joined([wav]) == wav)
    }

    // MARK: hands-free flow

    @MainActor
    static func handsFree() async throws {
        let defaults = UserDefaults(suiteName: "voice-tests-\(UUID().uuidString)")!
        let audio = FakeAudio(), service = FakeService()
        let model = VoiceConversation(audio: audio, service: service, defaults: defaults, pollInterval: .milliseconds(5), fillerDelay: .milliseconds(20),
                                      stillWorkingAfter: [])
        let clip = CaptureProcessor.wav([Float](repeating: 0.1, count: 1600))   // 100 ms of "speech"

        // Nothing opens the mic before the one-time consent.
        await model.appear()
        precondition(model.state == .needsConsent && audio.starts == 0)
        await model.grantConsent()
        precondition(model.state == .speaking && audio.greetings == 1)   // greets at once, no button
        audio.emit(.playbackFinished(true))
        precondition(model.state == .listening && audio.starts == 1)     // then listens

        // A turn goes straight to the agent: no transcript review, then the reply is spoken.
        audio.emit(.speechStarted(bargeIn: false))
        precondition(model.state == .hearing)
        audio.emit(.turn(clip))
        await eventually { model.state == .speaking }
        precondition(service.submitted == ["What is my cash balance?"])
        precondition(service.polls >= 1 && audio.played.count == 1)
        precondition(model.lines.map(\.role) == [.you, .kuber])
        precondition(model.lines[1].text == "Your cash is 4,20,000.")
        // Kuber's own follow-ups become the next cards (deduplicated, never the question just asked).
        precondition(model.lines[1].followUps == ["Show bank accounts", "Any bills due this week?"])
        precondition(model.nextQuestions.items == ["Show bank accounts", "Any bills due this week?"])

        // Speaking over Kuber stops it and listens.
        audio.emit(.speechStarted(bargeIn: true))
        precondition(audio.stops >= 1 && model.state == .hearing)

        // Carrying on after a pause, before Kuber answers, continues the same request: the whole
        // clip is transcribed again and re-asked, shown as one line, and only that answer is spoken.
        service.holdTask = true
        audio.emit(.turn(clip))
        await eventually { model.state == .thinking && service.submitted.count == 2 }
        await eventually { VoiceConversation.fillers.contains(audio.said.last ?? "") }  // "on it", after a beat
        let youLines = model.lines.filter { $0.role == .you }.count
        audio.emit(.speechStarted(bargeIn: false))
        precondition(model.state == .thinking)                                // talking alone doesn't cancel
        service.nextTranscript = "What is my cash balance and bills due?"
        let saidBefore = audio.said.count
        audio.emit(.turn(clip))
        await eventually { service.submitted.count == 3 }
        precondition(service.submitted.last == "What is my cash balance and bills due?")
        precondition(service.audioSizes.last! > clip.count)                 // both parts were sent
        precondition(model.lines.filter { $0.role == .you }.count == youLines)
        precondition(!model.lines.contains { $0.role == .note })
        try? await Task.sleep(for: .milliseconds(60))
        precondition(audio.said.count == saidBefore)                           // no second "on it"

        // The answer waits while you're mid-sentence; a cough (discarded) lets it go.
        audio.emit(.speechStarted(bargeIn: false))
        service.holdTask = false
        try? await Task.sleep(for: .milliseconds(60))
        precondition(model.state == .thinking && audio.played.count == 1)
        audio.emit(.speechDiscarded)
        await eventually { model.state == .speaking }
        precondition(audio.played.count == 2)
        audio.emit(.playbackFinished(true))

        // A short noise alone goes back to listening.
        audio.emit(.speechStarted(bargeIn: false))
        precondition(model.state == .hearing)
        audio.emit(.speechDiscarded)
        precondition(model.state == .listening)

        // Silence or an empty transcript just goes back to listening.
        service.nextTranscript = "  "
        audio.emit(.turn(clip))
        await eventually { model.state == .listening }
        precondition(service.submitted.count == 3)

        // A provider refusal is reported in the conversation and listening continues.
        service.transcribeError = VoiceCaptureError.failed("not approved")
        audio.emit(.turn(clip))
        await eventually { model.state == .listening && model.lines.last?.role == .note }

        // A tapped suggestion card asks straight away, with no transcription.
        let heard = service.submitted.count
        model.ask("Any bills due this week?")
        await eventually { model.state == .speaking }
        precondition(service.submitted.count == heard + 1 && service.submitted.last == "Any bills due this week?")
        audio.emit(.playbackFinished(true))

        // Leaving the tab closes the mic.
        model.disappear()
        precondition(model.state == .off && audio.running == false)
        // Coming back listens again without asking.
        service.transcribeError = nil
        await model.appear()
        precondition(model.state == .speaking && audio.starts == 2 && audio.said.last == VoiceConversation.welcomeBack(for: "en-US"))
        audio.emit(.playbackFinished(true))
        precondition(model.state == .listening)

        // Mute stops only the microphone: nothing you say is taken, but Kuber still answers and speaks.
        model.setMuted(true)
        precondition(audio.muted && audio.running)
        let heardBefore = service.submitted.count
        audio.emit(.speechStarted(bargeIn: false))
        audio.emit(.turn(clip))
        try? await Task.sleep(for: .milliseconds(30))
        precondition(model.state == .listening && service.submitted.count == heardBefore)
        let playedMuted = audio.played.count
        model.ask("Who owes us money?")
        await eventually { model.state == .speaking && audio.played.count == playedMuted + 1 }
        audio.emit(.playbackFinished(true))
        model.setMuted(false)
        precondition(!audio.muted && model.state == .listening)

        // Pause keeps it closed until Resume.
        model.pause()
        precondition(model.state == .paused && !audio.running)
        await model.setSceneActive(true)
        precondition(model.state == .paused)
        await model.resume()
        precondition(model.state == .speaking || model.state == .listening)

        // Text mode closes the mic; a typed question is answered on screen, not spoken.
        await model.setMode(.text)
        precondition(model.state == .typing && !audio.running)
        let playedBefore = audio.played.count
        model.ask("Who owes us money?")
        await eventually { model.state == .typing && model.lines.last?.role == .kuber }
        precondition(audio.played.count == playedBefore && service.submitted.last == "Who owes us money?")
        await model.setMode(.voice)
        precondition(model.state == .listening && audio.running)   // back to listening; greets once per visit
    }

    // MARK: context survives locking the screen and closing the app

    @MainActor
    static func keepsContext() async throws {
        let defaults = UserDefaults(suiteName: "voice-tests-\(UUID().uuidString)")!
        defaults.set(true, forKey: VoiceConversation.consentKey)
        let file = FileManager.default.temporaryDirectory.appendingPathComponent("kuber-chat-test-\(UUID().uuidString).json")
        defer { try? FileManager.default.removeItem(at: file) }
        let clip = CaptureProcessor.wav([Float](repeating: 0.1, count: 1600))
        let audio = FakeAudio(), service = FakeService()
        let model = VoiceConversation(audio: audio, service: service, defaults: defaults, pollInterval: .milliseconds(5), fillerDelay: .milliseconds(5),
                                      transcriptURL: file, stillWorkingAfter: [.milliseconds(30)])
        await model.appear()
        audio.emit(.playbackFinished(true))
        audio.emit(.turn(clip))
        await eventually { model.state == .speaking }
        audio.emit(.playbackFinished(true))

        // A long answer gets a "still on it" line; then the screen locks mid-answer.
        service.holdTask = true
        let saidBefore = audio.said.count
        audio.emit(.turn(clip))
        await eventually { model.inFlight != nil }
        await eventually { audio.said.count > saidBefore && VoiceConversation.fillers.contains(audio.said.last ?? "") }
        audio.emit(.playbackFinished(true))                                      // the "on it" line ends
        await eventually { audio.said.contains(VoiceConversation.stillWorking[0]) }
        await model.setSceneActive(false)
        precondition(model.state == .off && model.inFlight != nil)

        // The app is closed and reopened: the conversation is back, and the answer is picked up.
        service.holdTask = false
        let audio2 = FakeAudio()
        let reopened = VoiceConversation(audio: audio2, service: service, defaults: defaults, pollInterval: .milliseconds(5), fillerDelay: .milliseconds(5),
                                         transcriptURL: file, stillWorkingAfter: [])
        precondition(reopened.lines.map(\.role) == [.you, .kuber, .you])
        await reopened.appear()
        await eventually { reopened.state == .speaking && reopened.lines.last?.role == .kuber }
        precondition(reopened.inFlight == nil && audio2.played.count == 1)
        precondition(!audio2.said.contains(VoiceConversation.greeting(for: "en-US")))   // no "hello" over the answer
        audio2.emit(.playbackFinished(true))

        // Coming back to a conversation says welcome back, not hello; New conversation clears it.
        reopened.disappear()
        await reopened.appear()
        precondition(audio2.said.last == VoiceConversation.welcomeBack(for: "en-US"))
        audio2.emit(.playbackFinished(true))
        reopened.clearConversation()
        precondition(reopened.lines.isEmpty)
        let fresh = VoiceConversation(audio: FakeAudio(), service: service, defaults: defaults, transcriptURL: file)
        precondition(fresh.lines.isEmpty)
    }

    @MainActor
    static func eventually(_ condition: @MainActor () -> Bool, line: Int = #line) async {
        for _ in 0..<400 { if condition() { return }; try? await Task.sleep(for: .milliseconds(5)) }
        preconditionFailure("condition not met (line \(line))")
    }
}

@MainActor
final class FakeAudio: HandsFreeAudio {
    var onEvent: ((VoiceEngineEvent) -> Void)?
    var isPlaying = false
    var starts = 0, stops = 0
    var running = false
    var muted = false
    func setMuted(_ muted: Bool) { self.muted = muted }
    var played: [Data] = []
    var said: [String] = []
    var greetings: Int { said.filter { $0 == VoiceConversation.greeting(for: "en-US") }.count }
    func say(_ text: String, language: String) { said.append(text); isPlaying = true }
    func requestPermission() async -> Bool { true }
    func start() throws { starts += 1; running = true }
    func stop() { running = false; isPlaying = false }
    func play(_ audio: Data) throws { played.append(audio); isPlaying = true }
    func stopPlayback() { stops += 1; isPlaying = false }
    func emit(_ event: VoiceEngineEvent) { if case .playbackFinished = event { isPlaying = false }; onEvent?(event) }
}

@MainActor
final class FakeService: VoiceTurnService {
    var submitted: [String] = []
    var audioSizes: [Int] = []
    var polls = 0
    var holdTask = false
    var nextTranscript = "What is my cash balance?"
    var transcribeError: Error?

    func transcribeVoice(audioBase64: String, contentType: String, filename: String, language: String) async throws -> VoiceTranscriptResponse {
        precondition(contentType == "audio/wav")
        audioSizes.append(Data(base64Encoded: audioBase64)?.count ?? 0)
        if let transcribeError { throw transcribeError }
        let text = nextTranscript
        nextTranscript = "What is my cash balance?"
        return VoiceTranscriptResponse(transcript: text, language: language, inputProvider: "openai-whisper", confidence: nil)
    }
    func submitVoice(_ request: VoiceTaskRequest) async throws -> AgentTask {
        submitted.append(request.text)
        return try Self.task(status: "queued", reply: nil)
    }
    func voiceTask(id: String) async throws -> AgentTask {
        polls += 1
        return try Self.task(status: holdTask ? "running" : "completed", reply: holdTask ? nil : "Your cash is 4,20,000.")
    }
    func speakVoiceTask(id: String, language: String) async throws -> VoiceSpeechResponse {
        VoiceSpeechResponse(outputProvider: "openai", audioBase64: Data("RIFFreply".utf8).base64EncodedString())
    }
    static func task(status: String, reply: String?) throws -> AgentTask {
        let result = reply.map { #","result":{"reply":"\#($0)","trace":[],"cards":[],"suggestions":["Show bank accounts","What is my cash balance?","Any bills due this week?","Show bank accounts"]}"# } ?? ""
        let json = #"{"id":"t1","book":"main","project":"p","status":"\#(status)","goal":"g","mode":"finance","attempts":1,"createdAt":"x","updatedAt":"x","progress":null,"progressAt":null,"leaseUntil":null\#(result)}"#
        return try JSONDecoder().decode(AgentTask.self, from: Data(json.utf8))
    }
}
