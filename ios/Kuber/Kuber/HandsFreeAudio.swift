import Foundation
import os
@preconcurrency import AVFoundation

/// What the always-on microphone reports to the conversation.
enum VoiceEngineEvent: Sendable, Equatable {
    /// You started speaking. `bargeIn` is true when it was over Q-Kuber's voice.
    case speechStarted(bargeIn: Bool)
    /// What started as speech was too short to be a turn (a cough, a tap): nothing to send.
    case speechDiscarded
    /// You finished a turn: 16 kHz mono WAV, ready to send.
    case turn(Data)
    /// Q-Kuber's reply finished playing (false when it could not play).
    case playbackFinished(Bool)
    /// Microphone level, 0...1, for the listening animation (about ten times a second).
    case level(Float)
    case failed(String)
}

@MainActor
protocol HandsFreeAudio: AnyObject {
    var onEvent: ((VoiceEngineEvent) -> Void)? { get set }
    var isPlaying: Bool { get }
    func requestPermission() async -> Bool
    /// Opens the microphone and starts listening for turns.
    func start() throws
    /// Closes the microphone and stops any reply.
    func stop()
    /// Plays Q-Kuber's reply (WAV or MP3) through the same engine, so echo cancellation hears it.
    func play(_ audio: Data) throws
    func stopPlayback()
    /// Mute: the microphone stops hearing you (no turns, nothing sent); Q-Kuber can still speak.
    func setMuted(_ muted: Bool)
    /// Speaks short text with the phone's own voice (the greeting), through the same engine.
    func say(_ text: String, language: String)
}

#if os(iOS)
/// AVAudioEngine with Apple's voice processing (the echo cancellation FaceTime uses) on the
/// microphone, so the mic can stay open while Q-Kuber talks and you can interrupt it.
@MainActor
final class NativeHandsFreeAudio: HandsFreeAudio {
    var onEvent: ((VoiceEngineEvent) -> Void)?
    private(set) var isPlaying = false
    private var engine: AVAudioEngine?
    private var player: AVAudioPlayerNode?
    private let capture = CaptureProcessor()
    private var muted = false
    private let synthesizer = AVSpeechSynthesizer()
    private var playbackToken = 0
    private var configObserver: NSObjectProtocol?
    private var configChanges = 0
    /// Replies are converted to this one format, so the player is wired once and the running
    /// engine is never rewired mid-conversation (rewiring a voice-processing engine stops it).
    private let playFormat = AVAudioFormat(standardFormatWithSampleRate: 48_000, channels: 1)!
    private static let log = Logger(subsystem: "com.kuber.app", category: "voice")

    func requestPermission() async -> Bool {
        await AVAudioApplication.requestRecordPermission()
    }

    func start() throws {
        guard engine == nil else { return }
        let session = AVAudioSession.sharedInstance()
        try session.setCategory(.playAndRecord, mode: .voiceChat, options: [.defaultToSpeaker, .allowBluetoothHFP])
        try session.setActive(true)
        let next = AVAudioEngine()
        let input = next.inputNode
        try input.setVoiceProcessingEnabled(true)
        let node = AVAudioPlayerNode()
        next.attach(node)
        next.connect(node, to: next.mainMixerNode, format: playFormat)
        let format = input.outputFormat(forBus: 0)
        Self.log.notice("voice start: input \(format.sampleRate, privacy: .public) Hz x\(format.channelCount, privacy: .public), route \(session.currentRoute.inputs.first?.portType.rawValue ?? "none", privacy: .public)")
        guard format.sampleRate > 0, format.channelCount > 0 else {
            throw VoiceCaptureError.failed("The microphone isn't available right now.")
        }
        try capture.configure(inputFormat: format, emit: Self.forwarder(to: self))
        input.installTap(onBus: 0, bufferSize: 1024, format: format, block: Self.tap(capture))
        next.prepare()
        do { try next.start() } catch {
            input.removeTap(onBus: 0)
            Self.log.error("voice engine failed to start: \(error.localizedDescription, privacy: .public)")
            throw error
        }
        engine = next; player = node
        if muted { input.isVoiceProcessingInputMuted = true; capture.setMuted(true) }
        // iOS reconfigures audio when the route or hardware changes; the engine stops itself then.
        configObserver = NotificationCenter.default.addObserver(forName: .AVAudioEngineConfigurationChange, object: next, queue: .main,
                                                                using: Self.configChanged(self))
    }

    func stop() {
        stopPlayback()
        if let configObserver { NotificationCenter.default.removeObserver(configObserver) }
        configObserver = nil
        if let engine {
            engine.inputNode.removeTap(onBus: 0)
            engine.stop()
        }
        engine = nil; player = nil
        capture.reset()
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }

    /// iOS reconfigures the engine once right after voice processing switches on, and again on a
    /// route change; the engine stops itself then. Start the same engine again (same tap, same
    /// wiring). Rebuilding it instead triggers another change, and loops.
    private func restartAfterConfigurationChange() {
        guard let engine else { return }
        configChanges += 1
        if engine.isRunning { Self.log.notice("voice engine configuration changed; still running"); return }
        do {
            engine.prepare()
            try engine.start()
            Self.log.notice("voice engine configuration changed; started again (\(self.configChanges, privacy: .public))")
            if isPlaying { stopPlayback(); onEvent?(.playbackFinished(false)) }
        } catch {
            Self.log.error("voice engine could not start again: \(error.localizedDescription, privacy: .public)")
            onEvent?(.failed("The microphone stopped. \(error.localizedDescription)"))
        }
    }

    func play(_ audio: Data) throws {
        let buffer: AVAudioPCMBuffer
        if let wav = Self.decodeWav(audio) {
            buffer = wav
        } else {
            let url = FileManager.default.temporaryDirectory.appendingPathComponent("kuber-reply-\(UUID().uuidString).mp3")
            try audio.write(to: url, options: [.atomic, .completeFileProtection])
            defer { try? FileManager.default.removeItem(at: url) }
            let file = try AVAudioFile(forReading: url)
            guard let source = AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: AVAudioFrameCount(file.length)) else {
                throw VoiceCaptureError.failed("Q-Kuber's reply audio could not be read.")
            }
            try file.read(into: source)
            buffer = source
        }
        Self.log.notice("reply audio: \(audio.count, privacy: .public) bytes, \(buffer.frameLength, privacy: .public) frames at \(Int(buffer.format.sampleRate), privacy: .public) Hz, peak \(Self.peak(buffer), privacy: .public)")
        try schedule([buffer])
    }

    /// Reads a PCM WAV by its chunks. Streaming providers write a placeholder length in the header,
    /// which Apple's file reader takes at its word; the samples are simply everything after "data".
    nonisolated static func decodeWav(_ d: Data) -> AVAudioPCMBuffer? {
        let b = [UInt8](d)
        guard b.count > 44, b[0..<4] == [0x52, 0x49, 0x46, 0x46], b[8..<12] == [0x57, 0x41, 0x56, 0x45] else { return nil }
        func u16(_ i: Int) -> Int { Int(b[i]) | Int(b[i + 1]) << 8 }
        func u32(_ i: Int) -> Int { Int(b[i]) | Int(b[i + 1]) << 8 | Int(b[i + 2]) << 16 | Int(b[i + 3]) << 24 }
        var i = 12, channels = 1, rate = 24_000, bits = 16, format = 1, dataStart = -1
        while i + 8 <= b.count {
            let id = String(bytes: b[i..<i + 4], encoding: .ascii) ?? "", size = u32(i + 4)
            if id == "fmt " { format = u16(i + 8); channels = u16(i + 10); rate = u32(i + 12); bits = u16(i + 22) }
            if id == "data" { dataStart = i + 8; break }
            i += 8 + (size < 0 || size > b.count ? 0 : size + (size & 1))
            if size < 0 || size > b.count { break }
        }
        guard dataStart > 0, format == 1, bits == 16, channels >= 1, rate > 0 else { return nil }
        let frames = (b.count - dataStart) / (2 * channels)
        guard frames > 0, let fmt = AVAudioFormat(standardFormatWithSampleRate: Double(rate), channels: 1),
              let out = AVAudioPCMBuffer(pcmFormat: fmt, frameCapacity: AVAudioFrameCount(frames)), let ch = out.floatChannelData?[0] else { return nil }
        for f in 0..<frames {
            let o = dataStart + f * 2 * channels
            ch[f] = Float(Int16(bitPattern: UInt16(b[o]) | UInt16(b[o + 1]) << 8)) / 32768
        }
        out.frameLength = AVAudioFrameCount(frames)
        return out
    }

    nonisolated private static func peak(_ buffer: AVAudioPCMBuffer) -> Float {
        guard let ch = buffer.floatChannelData?[0] else { return -1 }
        var m: Float = 0
        for i in 0..<Int(buffer.frameLength) { m = max(m, abs(ch[i])) }
        return m
    }

    /// Speaks short text with the phone's own voice, through the same engine (used for the greeting).
    func say(_ text: String, language: String) {
        let utterance = AVSpeechUtterance(string: text)
        utterance.voice = AVSpeechSynthesisVoice(language: language) ?? AVSpeechSynthesisVoice(language: "en-US")
        let collector = BufferCollector()
        synthesizer.write(utterance, toBufferCallback: Self.collect(into: collector, then: self))
    }

    fileprivate func speakCollected(_ buffers: [AVAudioPCMBuffer]) {
        do { try schedule(buffers) } catch { Self.log.error("greeting failed: \(error.localizedDescription, privacy: .public)") }
    }

    private func schedule(_ buffers: [AVAudioPCMBuffer]) throws {
        stopPlayback()
        guard let engine, let player else { throw VoiceCaptureError.failed("Voice isn't listening.") }
        if !engine.isRunning { try engine.start() }
        let converted = try buffers.compactMap { try convert($0) }
        guard let last = converted.last else { throw VoiceCaptureError.failed("Q-Kuber's reply audio was empty.") }
        playbackToken += 1
        for buffer in converted.dropLast() { player.scheduleBuffer(buffer) }
        player.scheduleBuffer(last, at: nil, options: [], completionCallbackType: .dataPlayedBack,
                              completionHandler: Self.finished(self, token: playbackToken))
        capture.setAgentSpeaking(true)
        player.play()
        isPlaying = true
    }

    private func convert(_ buffer: AVAudioPCMBuffer) throws -> AVAudioPCMBuffer? {
        guard buffer.frameLength > 0 else { return nil }
        if buffer.format == playFormat { return buffer }
        guard let converter = AVAudioConverter(from: buffer.format, to: playFormat),
              let out = AVAudioPCMBuffer(pcmFormat: playFormat, frameCapacity: AVAudioFrameCount(Double(buffer.frameLength) * playFormat.sampleRate / buffer.format.sampleRate) + 64) else {
            throw VoiceCaptureError.failed("Q-Kuber's reply audio format isn't supported.")
        }
        let supplied = SuppliedOnce()
        var error: NSError?
        converter.convert(to: out, error: &error) { _, status in
            guard supplied.take() else { status.pointee = .endOfStream; return nil }
            status.pointee = .haveData; return buffer
        }
        if let error { throw error }
        return out
    }

    func setMuted(_ muted: Bool) {
        self.muted = muted
        capture.setMuted(muted)
        // The phone's own input mute as well, so not even the echo canceller hears the room.
        if let input = engine?.inputNode { input.isVoiceProcessingInputMuted = muted }
        Self.log.notice("microphone \(muted ? "muted" : "unmuted", privacy: .public)")
    }

    func stopPlayback() {
        playbackToken += 1
        player?.stop()
        if isPlaying { capture.setAgentSpeaking(false) }
        isPlaying = false
    }

    private func playbackEnded(token: Int) {
        guard token == playbackToken, isPlaying else { return }
        isPlaying = false
        // Room echo outlives the last sample briefly; keep the stricter interruption bar a moment longer.
        let capture = capture
        Task { @MainActor in
            try? await Task.sleep(for: .milliseconds(250))
            if !self.isPlaying { capture.setAgentSpeaking(false) }
        }
        onEvent?(.playbackFinished(true))
    }

    // Closures handed to AVFoundation run on its own threads. They are built in nonisolated
    // functions so Swift does not compile them as main-actor code (that traps at run time).

    nonisolated private static func tap(_ capture: CaptureProcessor) -> AVAudioNodeTapBlock {
        { buffer, _ in capture.process(buffer) }
    }

    nonisolated private static func forwarder(to owner: NativeHandsFreeAudio) -> @Sendable (VoiceEngineEvent) -> Void {
        { [weak owner] event in
            Task { @MainActor in owner?.onEvent?(event) }
        }
    }

    nonisolated private static func finished(_ owner: NativeHandsFreeAudio, token: Int) -> @Sendable (AVAudioPlayerNodeCompletionCallbackType) -> Void {
        { [weak owner] _ in
            Task { @MainActor in owner?.playbackEnded(token: token) }
        }
    }

    nonisolated private static func configChanged(_ owner: NativeHandsFreeAudio) -> @Sendable (Notification) -> Void {
        { [weak owner] _ in
            Task { @MainActor in owner?.restartAfterConfigurationChange() }
        }
    }

    nonisolated private static func collect(into collector: BufferCollector, then owner: NativeHandsFreeAudio) -> AVSpeechSynthesizer.BufferCallback {
        { [weak owner] buffer in
            guard let pcm = buffer as? AVAudioPCMBuffer else { return }
            if pcm.frameLength == 0 {
                let all = collector.drain()
                Task { @MainActor in owner?.speakCollected(all) }
            } else if let copy = Self.copy(pcm) {
                collector.add(copy)
            }
        }
    }

    nonisolated private static func copy(_ b: AVAudioPCMBuffer) -> AVAudioPCMBuffer? {
        guard let c = AVAudioPCMBuffer(pcmFormat: b.format, frameCapacity: b.frameLength) else { return nil }
        c.frameLength = b.frameLength
        let n = Int(b.frameLength), ch = Int(b.format.channelCount)
        if let s = b.floatChannelData, let d = c.floatChannelData { for i in 0..<ch { d[i].update(from: s[i], count: n) } }
        else if let s = b.int16ChannelData, let d = c.int16ChannelData { for i in 0..<ch { d[i].update(from: s[i], count: n) } }
        else { return nil }
        return c
    }
}

private final class BufferCollector: @unchecked Sendable {
    private let lock = NSLock()
    private var buffers: [AVAudioPCMBuffer] = []
    func add(_ b: AVAudioPCMBuffer) { lock.lock(); buffers.append(b); lock.unlock() }
    func drain() -> [AVAudioPCMBuffer] { lock.lock(); defer { lock.unlock() }; let all = buffers; buffers = []; return all }
}
#endif

/// Runs on the audio thread: converts the microphone to 16 kHz mono, cuts it into 20 ms frames,
/// runs the turn detector, and keeps the audio of the current turn (plus a short pre-roll so the
/// first syllable isn't lost).
final class CaptureProcessor: @unchecked Sendable {
    static let sampleRate = 16_000.0
    static let frameSamples = 320            // 20 ms
    static let preRollSamples = 8_000        // 500 ms
    static let maximumTurnSamples = 16_000 * 28  // Sarvam's limit is 30 s; stay under it.
    /// Shorter sounds are taken for noise (a tap, a cough, a door): 300 ms let room noise through as questions.
    static let minimumSpeechMs = 450

    private let lock = NSLock()
    private var converter: AVAudioConverter?
    private var outFormat: AVAudioFormat?
    private var emit: (@Sendable (VoiceEngineEvent) -> Void)?
    private var detector = TurnDetector()
    private var pending: [Float] = []
    private var preRoll: [Float] = []
    private var turn: [Float] = []
    private var agentSpeaking = false
    private var muted = false
    private var levelFrames = 0
    private var levelPeak: Float = 0
    private var logFrames = 0
    private var logPeakDb: Float = -120
    private static let log = Logger(subsystem: "com.kuber.app", category: "voice")

    func configure(inputFormat: AVAudioFormat, emit: @escaping @Sendable (VoiceEngineEvent) -> Void) throws {
        guard let out = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: Self.sampleRate, channels: 1, interleaved: false),
              let conv = AVAudioConverter(from: inputFormat, to: out) else {
            throw VoiceCaptureError.failed("The microphone format isn't supported.")
        }
        lock.lock(); defer { lock.unlock() }
        converter = conv; outFormat = out; self.emit = emit
        detector = TurnDetector(); pending = []; preRoll = []; turn = []; agentSpeaking = false
    }

    func reset() {
        lock.lock(); defer { lock.unlock() }
        converter = nil; emit = nil; pending = []; preRoll = []; turn = []; detector = TurnDetector()
    }

    /// While muted, frames are dropped: no level, no turn, nothing kept.
    func setMuted(_ value: Bool) {
        lock.lock(); defer { lock.unlock() }
        muted = value
        pending = []; preRoll = []; turn = []; detector.reset()
    }

    func setAgentSpeaking(_ value: Bool) {
        lock.lock(); defer { lock.unlock() }
        agentSpeaking = value
    }

    func process(_ buffer: AVAudioPCMBuffer) {
        lock.lock()
        guard !muted, let converter, let outFormat else { lock.unlock(); return }
        let capacity = AVAudioFrameCount(Double(buffer.frameLength) * Self.sampleRate / buffer.format.sampleRate) + 32
        guard let out = AVAudioPCMBuffer(pcmFormat: outFormat, frameCapacity: capacity) else { lock.unlock(); return }
        let supplied = SuppliedOnce()
        var error: NSError?
        // The converter calls this synchronously, once per conversion: hand it this buffer, once.
        converter.convert(to: out, error: &error) { _, status in
            guard supplied.take() else { status.pointee = .noDataNow; return nil }
            status.pointee = .haveData; return buffer
        }
        var events: [VoiceEngineEvent] = []
        if error == nil, let channel = out.floatChannelData?[0] {
            pending.append(contentsOf: UnsafeBufferPointer(start: channel, count: Int(out.frameLength)))
            while pending.count >= Self.frameSamples {
                let frame = Array(pending.prefix(Self.frameSamples))
                pending.removeFirst(Self.frameSamples)
                events += step(frame)
            }
        }
        let emit = self.emit
        lock.unlock()
        for event in events { emit?(event) }
    }

    /// One 20 ms frame (lock held).
    private func step(_ frame: [Float]) -> [VoiceEngineEvent] {
        var events: [VoiceEngineEvent] = []
        var sum: Float = 0
        for s in frame { sum += s * s }
        let rms = sqrt(sum / Float(frame.count))
        let db = 20 * log10(max(rms, 1e-6))
        levelPeak = max(levelPeak, min(1, max(0, (db + 60) / 50)))
        logPeakDb = max(logPeakDb, db); logFrames += 1
        if logFrames >= 50 {
            Self.log.notice("mic peak \(Int(self.logPeakDb), privacy: .public) dB, floor \(Int(self.detector.floor), privacy: .public), threshold \(Int(self.detector.threshold), privacy: .public), in turn \(self.detector.inTurn, privacy: .public), agent speaking \(self.agentSpeaking, privacy: .public)")
            logFrames = 0; logPeakDb = -120
        }
        levelFrames += 1
        if levelFrames >= 5 { events.append(.level(levelPeak)); levelFrames = 0; levelPeak = 0 }

        let wasInTurn = detector.inTurn
        if wasInTurn { turn += frame }
        else {
            preRoll += frame
            if preRoll.count > Self.preRollSamples { preRoll.removeFirst(preRoll.count - Self.preRollSamples) }
        }
        switch detector.observe(db: db, frameMs: 20, agentSpeaking: agentSpeaking) {
        case .started(let bargeIn):
            Self.log.notice("turn started (barge-in \(bargeIn, privacy: .public))")
            turn = preRoll; preRoll = []
            events.append(.speechStarted(bargeIn: bargeIn))
        case .ended(let speechMs):
            Self.log.notice("turn ended: \(speechMs, privacy: .public) ms of speech")
            events.append(speechMs >= Self.minimumSpeechMs ? .turn(Self.wav(turn)) : .speechDiscarded)
            turn = []
        case .none:
            if detector.inTurn, turn.count >= Self.maximumTurnSamples {
                events.append(.turn(Self.wav(turn)))
                turn = []; detector.reset()
            }
        }
        return events
    }

    /// 16-bit PCM WAV, 16 kHz mono.
    static func wav(_ samples: [Float]) -> Data {
        var pcm = Data(capacity: samples.count * 2)
        for s in samples { withUnsafeBytes(of: Int16(max(-1, min(1, s)) * 32767).littleEndian) { pcm.append(contentsOf: $0) } }
        return wav(pcm: pcm)
    }

    /// Several turns as one clip (each from `wav`), with a short gap between, so a sentence you
    /// finished after a pause is transcribed whole.
    static func joined(_ clips: [Data]) -> Data {
        guard clips.count > 1 else { return clips.first ?? wav(pcm: Data()) }
        let gap = Data(count: Int(sampleRate) / 4 * 2)   // 250 ms of silence
        var pcm = Data()
        for (i, clip) in clips.enumerated() {
            if i > 0 { pcm.append(gap) }
            if clip.count > 44 { pcm.append(clip.dropFirst(44)) }
        }
        return wav(pcm: pcm)
    }

    private static func wav(pcm: Data) -> Data {
        var data = Data(capacity: 44 + pcm.count)
        func put<T: FixedWidthInteger>(_ v: T) { withUnsafeBytes(of: v.littleEndian) { data.append(contentsOf: $0) } }
        let bytes = UInt32(pcm.count)
        data.append(contentsOf: Array("RIFF".utf8)); put(UInt32(36) + bytes)
        data.append(contentsOf: Array("WAVEfmt ".utf8)); put(UInt32(16)); put(UInt16(1)); put(UInt16(1))
        put(UInt32(sampleRate)); put(UInt32(sampleRate * 2)); put(UInt16(2)); put(UInt16(16))
        data.append(contentsOf: Array("data".utf8)); put(bytes)
        data.append(pcm)
        return data
    }
}

private final class SuppliedOnce: @unchecked Sendable {
    private var taken = false
    func take() -> Bool { if taken { return false }; taken = true; return true }
}
