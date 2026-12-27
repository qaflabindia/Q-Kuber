import Foundation

/// Which speech service hears and speaks a language, mirroring the core's routing
/// (modules/agent/src/voice.ts). Indian languages go to Sarvam, everything else to OpenAI.
/// Apple's on-device speech is the fallback only for the non-Indian languages: Sarvam covers the
/// Indian ones far better than Apple does, and many (Odia, Assamese, Konkani…) have no Apple
/// on-device model at all, so a failed Sarvam call is reported rather than guessed at.
enum VoiceLanguageRouting {
    enum Provider: String, Equatable { case sarvam, openai }

    /// The 23 locales Sarvam's Saaras v4 transcribes (checked 18 Nov 2026).
    static let sarvamLocales: Set<String> = [
        "hi-in", "bn-in", "kn-in", "ml-in", "mr-in", "od-in", "pa-in", "ta-in", "te-in", "en-in", "gu-in",
        "as-in", "ur-in", "ne-in", "kok-in", "ks-in", "sd-in", "sa-in", "sat-in", "mni-in", "brx-in", "mai-in", "doi-in",
    ]

    static func normalized(_ language: String) -> String {
        language.replacingOccurrences(of: "_", with: "-").trimmingCharacters(in: .whitespaces).lowercased()
    }

    static func isIndic(_ language: String) -> Bool { sarvamLocales.contains(normalized(language)) }

    static func primary(for language: String) -> Provider { isIndic(language) ? .sarvam : .openai }

    /// Apple's on-device speech may stand in when the primary fails. The device itself still has to
    /// support the language on-device; AppleOnDeviceSpeech checks that at run time.
    static func allowsOnDeviceFallback(_ language: String) -> Bool { !isIndic(language) }
}
