import Foundation

/// Hands-free turn taking, ported from QLI's realtime pipeline (qli.org.in
/// web/lib/realtime/adapters/turn-detector.ts and energy-vad.ts).
///
/// It makes three separate decisions, because they cost different things when wrong:
///   * speech start: 160 ms of confirmed speech opens your turn (a cough or a tap does not);
///   * end of turn: a sustained pause closes it, long enough that a breath inside a sentence
///     doesn't cut you off;
///   * barge-in: while Q-Kuber is speaking, its own voice can leak into the microphone, so an
///     interruption has to be louder and last longer before Q-Kuber stops talking.
///
/// The classifier is energy against a learned room floor, measured per 20 ms frame in dBFS.
/// The phone's voice processing (echo cancellation) runs before it, so leakage is already low.
struct TurnDetector {
    enum Event: Equatable { case none, started(bargeIn: Bool), ended(speechMs: Int) }

    var startMs = 160
    /// 1.2 s: long enough for a thinking pause mid-question (800 ms cut people off on the phone).
    var endMs = 1200
    var bargeInMs = 400
    /// How far above the floor (dB) counts as speech, and how much more while Q-Kuber is speaking.
    var margin: Float = 12
    var bargeInMargin: Float = 10
    var minimumThreshold: Float = -45
    var calibrationMs = 300

    private(set) var floor: Float = -60
    private(set) var inTurn = false
    private var elapsedMs = 0
    private var calibrationSum: Float = 0, calibrationFrames = 0
    private var speechRunMs = 0
    private var silenceRunMs = 0
    private var turnSpeechMs = 0

    var threshold: Float { max(floor + margin, minimumThreshold) }

    /// Starts a fresh turn search (after a turn was taken, or when listening resumes).
    mutating func reset() {
        inTurn = false; speechRunMs = 0; silenceRunMs = 0; turnSpeechMs = 0
    }

    /// One frame: its level in dBFS, its length, and whether Q-Kuber's voice is playing.
    mutating func observe(db: Float, frameMs: Int, agentSpeaking: Bool) -> Event {
        let level = max(db, -90)
        elapsedMs += frameMs
        if elapsedMs <= calibrationMs {
            calibrationSum += level; calibrationFrames += 1
            floor = clampFloor(calibrationSum / Float(calibrationFrames))
            return .none
        }
        if !inTurn {
            let bar = threshold + (agentSpeaking ? bargeInMargin : 0)
            let need = agentSpeaking ? bargeInMs : startMs
            if level >= bar {
                speechRunMs += frameMs
                if speechRunMs >= need {
                    inTurn = true; silenceRunMs = 0; turnSpeechMs = speechRunMs
                    return .started(bargeIn: agentSpeaking)
                }
            } else {
                speechRunMs = 0
                // Quiet stretches keep refining the room floor, slowly, but never from Q-Kuber's own voice.
                if !agentSpeaking { floor = clampFloor(floor * 0.97 + level * 0.03) }
            }
            return .none
        }
        if level >= threshold {
            silenceRunMs = 0; turnSpeechMs += frameMs
            return .none
        }
        silenceRunMs += frameMs
        if silenceRunMs >= endMs {
            let spoken = turnSpeechMs
            reset()
            return .ended(speechMs: spoken)
        }
        return .none
    }

    private func clampFloor(_ value: Float) -> Float { min(max(value, -75), -30) }
}
