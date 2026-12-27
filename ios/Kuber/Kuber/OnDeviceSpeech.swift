import Foundation
@preconcurrency import AVFoundation
@preconcurrency import Speech

/// The phone's own speech, the way Siri dictation and VoiceOver work: Apple's speech recogniser,
/// forced to run on the device so the recording never leaves the phone, and the system voice for
/// replies. Q-Kuber falls back to it when its speech provider fails or isn't set up.
@MainActor
final class AppleOnDeviceSpeech: NSObject, OnDeviceSpeech, AVSpeechSynthesizerDelegate {
    private let synthesizer = AVSpeechSynthesizer()
    private var onFinish: (@MainActor (Bool) -> Void)?

    override init() {
        super.init()
        synthesizer.delegate = self
    }

    func transcribe(_ clip: VoiceClip, language: String) async throws -> String {
        guard await Self.authorize() else {
            throw VoiceCaptureError.failed("Speech recognition is off for Q-Kuber. Allow it in Settings to transcribe on this iPhone.")
        }
        guard let recognizer = SFSpeechRecognizer(locale: Locale(identifier: language)) ?? SFSpeechRecognizer(),
              recognizer.supportsOnDeviceRecognition, recognizer.isAvailable else {
            throw VoiceCaptureError.failed("This iPhone can't transcribe \(language) on the device.")
        }
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("kuber-ondevice-\(UUID().uuidString).\(clip.contentType.contains("wav") ? "wav" : "m4a")")
        try clip.data.write(to: url, options: [.atomic, .completeFileProtection])
        defer { try? FileManager.default.removeItem(at: url) }
        let request = SFSpeechURLRecognitionRequest(url: url)
        request.requiresOnDeviceRecognition = true
        request.shouldReportPartialResults = false
        request.addsPunctuation = true
        return try await Self.recognise(request, with: recognizer)
    }

    func speak(_ text: String, language: String, onFinish: @escaping @MainActor (Bool) -> Void) throws {
        stop()
        let session = AVAudioSession.sharedInstance()
        try session.setCategory(.playback, mode: .spokenAudio)
        try session.setActive(true)
        let utterance = AVSpeechUtterance(string: text)
        utterance.voice = AVSpeechSynthesisVoice(language: language) ?? AVSpeechSynthesisVoice(language: String(language.prefix(2)))
        self.onFinish = onFinish
        synthesizer.speak(utterance)
    }

    func stop() {
        guard synthesizer.isSpeaking || onFinish != nil else { return }
        let finish = onFinish
        onFinish = nil
        synthesizer.stopSpeaking(at: .immediate)
        finish?(true)
    }

    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
        Task { @MainActor in self.finished(true) }
    }

    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance) {
        Task { @MainActor in self.finished(true) }
    }

    private func finished(_ ok: Bool) {
        let finish = onFinish
        onFinish = nil
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        finish?(ok)
    }

    /// Nonisolated: Speech calls back on its own queue, and a closure written inside this main-actor
    /// class would otherwise be compiled as main-actor code and trap there (crash 25 Nov 2026).
    nonisolated private static func authorize() async -> Bool {
        switch SFSpeechRecognizer.authorizationStatus() {
        case .authorized: return true
        case .notDetermined:
            return await withCheckedContinuation { continuation in
                SFSpeechRecognizer.requestAuthorization { @Sendable status in continuation.resume(returning: status == .authorized) }
            }
        default: return false
        }
    }

    /// Runs the recogniser off the main actor for the same reason as `authorize()`.
    nonisolated private static func recognise(_ request: SFSpeechURLRecognitionRequest, with recognizer: SFSpeechRecognizer) async throws -> String {
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<String, Error>) in
            let once = OnceFlag()
            recognizer.recognitionTask(with: request) { @Sendable result, error in
                if let error {
                    if once.take() { continuation.resume(throwing: error) }
                } else if let result, result.isFinal {
                    if once.take() { continuation.resume(returning: result.bestTranscription.formattedString) }
                }
            }
        }
    }
}

/// Resumes a continuation once, whichever recogniser callback comes first.
private final class OnceFlag: @unchecked Sendable {
    private let lock = NSLock()
    private var taken = false
    func take() -> Bool { lock.lock(); defer { lock.unlock() }; if taken { return false }; taken = true; return true }
}
