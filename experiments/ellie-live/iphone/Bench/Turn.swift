import Foundation

// Turn policy v2 and the filler picker, ported line for line from experiments/ellie-live/turn/policy.py and
// fillers.py. Keep the two in step: the Mac evals and turn/test_policy.py check the Python side.

let hangingWords: Set<String> = [
    "um", "umm", "uh", "uhh", "er", "erm", "hm", "hmm", "so", "and", "but", "or", "because", "like", "the", "a", "an", "to",
    "for", "of", "with", "in", "on", "at", "my", "your", "if", "that", "which", "who", "is", "was", "are", "i",
    "about", "from", "into", "than", "me", "you",
    "matlab", "toh", "aur", "ki", "ke", "ka", "ko", "jo", "par", "lekin", "kyunki", "yaani", "haan", "woh",
]

/// Complete endings whose last word is otherwise a hanging word ("you", "me").
let closedEndings: Set<String> = ["thank you", "thanks", "excuse me", "see you", "love you", "help me", "tell me", "with you", "for you", "to me"]

/// Hanging words that also end many finished questions ("how about you", "an example of that", "what can I think
/// of"). A very confident Smart Turn ends the turn on these after a little more silence; on the others it never does.
let weakHangingWords: Set<String> = ["you", "me", "that", "of", "is", "was", "are"]

func weaklyHanging(_ transcript: String?) -> Bool {
    let words = (transcript ?? "").lowercased().split { !($0.isASCII && ($0.isLetter || $0 == "'")) }
    return words.last.map { weakHangingWords.contains(String($0)) } ?? false
}

/// Short words that stop Ellie at once during a barge-in, even when she has just said them herself.
let stopWords: Set<String> = ["no", "nope", "stop", "wait", "hold on", "hang on", "one sec", "one second", "shut up", "ruko", "bas"]

/// A barge-in transcript that starts with a stop word ("no", "wait, actually").
func startsWithStop(_ transcript: String) -> Bool {
    let words = transcript.lowercased().split { !($0.isASCII && ($0.isLetter || $0 == "'")) }.map(String.init)
    guard let first = words.first else { return false }
    return stopWords.contains(first) || (words.count > 1 && stopWords.contains(first + " " + words[1]))
}

/// Kokoro's speed for the next answer, following how fast the person talks (about 2.6 words a second counts as
/// normal), at half strength and within 0.92-1.08 so the voice never sounds rushed or dragged. Short turns keep
/// the previous speed; each new turn moves it halfway.
func matchedSpeed(words: Int, seconds: Double, previous: Float) -> Float {
    guard words >= 5, seconds >= 1.5 else { return previous }
    let target = min(1.08, max(0.92, Float(1 + 0.5 * (Double(words) / seconds / 2.6 - 1))))
    return (previous + target) / 2
}

/// nil: no transcript vote. Empty after speech: the recognizer has not caught up, so the sentence counts as open.
func hanging(_ transcript: String?) -> Bool {
    guard let transcript else { return false }
    let words = transcript.lowercased().split { !($0.isASCII && ($0.isLetter || $0 == "'")) }
    if words.last == "thanks" || closedEndings.contains(words.suffix(2).joined(separator: " ")) { return false }
    return words.last.map { hangingWords.contains(String($0)) } ?? true
}

enum Phase: String, Codable { case listening, paused, softEnd = "soft_end", hardEnd = "hard_end" }

struct Rules: Codable {
    var checkAfterMs = 200, recheckEveryMs = 160
    var softProb: Float = 0.5, hardProb: Float = 0.85
    var hardMinSilenceMs = 400, ceilingMs = 1600
    /// A weak hanging word ("you", "that", "of") ends the turn only this sure, after this much silence.
    var weakProb: Float = 0.9, weakMinSilenceMs = 600
    /// Background voices keep the voice detector on: when the person's words stop changing for this long the turn
    /// ends anyway. An unchanged sentence ending on a hanging word waits the silence ceiling on top.
    var staleMs = 1500
}

struct TurnEvent { let phase: Phase; let silenceMs: Int; let reason: String }

struct TurnPolicy {
    let rules: Rules
    private(set) var phase = Phase.listening
    private var heard = false, silence = 0, nextCheck: Int
    private var lastText = "", stale = 0

    init(_ rules: Rules) { self.rules = rules; nextCheck = rules.checkAfterMs }

    var wantsCheck: Bool { (phase == .paused || phase == .softEnd) && silence >= nextCheck }

    mutating func frame(speech: Bool, ms: Int, prob: Float? = nil, transcript: String? = nil) -> TurnEvent? {
        let r = rules
        if phase == .hardEnd { return nil }
        if let transcript {
            let words = transcript.trimmingCharacters(in: .whitespaces)
            if words != lastText { lastText = words; stale = 0 } else if !words.isEmpty && speech { stale += ms }  // voice over unchanged words: background talk, not a pause
            let limit = r.staleMs + (hanging(words) ? r.ceilingMs : 0)
            if speech && !words.isEmpty && stale >= limit {
                phase = .hardEnd
                return TurnEvent(phase: .hardEnd, silenceMs: 0, reason: "transcript unchanged")
            }
        }
        if speech {
            heard = true
            silence = 0
            nextCheck = r.checkAfterMs
            if phase != .listening {
                let cancelled = phase == .softEnd
                phase = .listening
                return TurnEvent(phase: .listening, silenceMs: 0, reason: cancelled ? "resumed, soft-end work cancelled" : "resumed")
            }
            return nil
        }
        if !heard { return nil }
        silence += ms
        if silence >= r.ceilingMs {
            phase = .hardEnd
            return TurnEvent(phase: .hardEnd, silenceMs: silence, reason: "silence ceiling")
        }
        if let p = prob {
            nextCheck += r.recheckEveryMs
            let open = hanging(transcript)
            let weak = open && weaklyHanging(transcript) && p >= r.weakProb && silence >= r.weakMinSilenceMs
            if weak || (p >= r.hardProb && !open && silence >= r.hardMinSilenceMs) {
                phase = .hardEnd
                return TurnEvent(phase: .hardEnd, silenceMs: silence, reason: String(format: "smart turn %.2f", p))
            }
            if p >= r.softProb && phase != .softEnd {
                phase = .softEnd
                return TurnEvent(phase: .softEnd, silenceMs: silence, reason: String(format: "smart turn %.2f", p) + (open ? ", hanging word" : ""))
            }
            return nil
        }
        if phase == .listening {
            phase = .paused
            return TurnEvent(phase: .paused, silenceMs: silence, reason: "silence")
        }
        return nil
    }
}

/// Thinking sounds for a slow answer: only past the grace period, with probability p, never two turns running,
/// never the same one twice in a row. A filler never replaces the reply.
struct FillerPicker {
    static let fillers = ["uhhh", "sooo", "hmm", "umm", "okay so"]
    var p = 0.4, graceMs = 300.0
    var last: String?
    var usedLastTurn = false

    mutating func pick<G: RandomNumberGenerator>(answerReadyMs: Double?, using rng: inout G) -> String? {
        if let ms = answerReadyMs, ms <= graceMs { usedLastTurn = false; return nil }
        if usedLastTurn || Double.random(in: 0..<1, using: &rng) >= p { usedLastTurn = false; return nil }
        let choice = Self.fillers.filter { $0 != last }.randomElement(using: &rng)!
        last = choice
        usedLastTurn = true
        return choice
    }
}
