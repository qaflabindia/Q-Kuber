import Foundation

// Run from the repository root:
// xcrun swiftc -swift-version 6 ios/Kuber/Kuber/VoiceLanguageRouting.swift ios/Kuber/Tests/VoiceLanguageRoutingTests.swift -o /tmp/kuber-voice-routing-tests
// /tmp/kuber-voice-routing-tests
@main
enum VoiceLanguageRoutingTests {
    static func main() {
        typealias R = VoiceLanguageRouting
        precondition(R.sarvamLocales.count == 23)
        for indic in ["hi-IN", "ta-IN", "od-IN", "en-IN", "kok-IN", "hi_IN", " Bn-in "] {
            precondition(R.isIndic(indic), indic)
            precondition(R.primary(for: indic) == .sarvam, indic)
            precondition(!R.allowsOnDeviceFallback(indic), indic) // Sarvam failures are reported, not handed to Apple.
        }
        for international in ["en-US", "en-GB", "fr-FR", "de-DE", "es-ES", "ja-JP", "ar-SA", "zh-CN", "hi-US"] {
            precondition(!R.isIndic(international), international)
            precondition(R.primary(for: international) == .openai, international)
            precondition(R.allowsOnDeviceFallback(international), international)
        }
        print("VoiceLanguageRoutingTests passed")
    }
}
