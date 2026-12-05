import Foundation

/// The first words of a reply, said the moment the person stops, while Ellie's answer is still being written. The
/// backend is told to start its reply with the same words, and the Pi cuts them off (docs/ellie-live/openers.md).
/// People do this too: a thinking sound and a stock phrase, said slowly while the thought forms. An opener is a start
/// ("Hmm,") and a frame ("if I remember right,") said as one phrase, slower than the answer, so it fills about 1.5 to
/// 2.5 s instead of 1. A frame does not come back for eight turns.
enum Openers {
    enum Kind: String, CaseIterable { case fact, yesNo, opinion, sharing }

    /// The kind of turn, from what the person said. Nil gets no opener: greetings and thanks, unfinished sentences,
    /// complaints and corrections (answering those with a stock phrase sounds like not listening), and requests that
    /// run tools, which say their own status line.
    nonisolated static func kind(of words: String) -> Kind? {
        let w = words.lowercased().trimmingCharacters(in: .whitespacesAndNewlines.union(.punctuationCharacters))
        let n = w.split(separator: " ").count
        func has(_ p: String) -> Bool { w.range(of: p, options: .regularExpression) != nil }
        if n < 4 || has(#"\b(gonna|going to|to|and|the|a|but|so|because|like|um|uh)$"#) { return nil }
        if has(#"^(hi|hello|hey|yo|good (morning|evening|night|afternoon)|thanks|thank you|bye|okay bye)\b|how are you|how's it going"#) { return nil }
        // Complaints and corrections: in the 15:40 call, sharing openers on them bent the answer ("Okay, so what I'm
        // hearing is my bad", "I feel like I'm sorry").
        if has(#"you (didn't|don't|did not|missed|just|keep|never|gotta|have to|need to)|interrupt|^(no|nope|wait|stop|sorry|actually|dude|bro)\b|listen to me|\bi (said|meant|asked)\b|(do|say) (it|that) again|are you (waiting|listening|there|okay|broken|working)|can you hear|why (are|did|do) you|that's (wrong|not right|not what)|not what i"#) { return nil }
        if has(#"\b(remind|reminder|my (calendar|schedule|email|emails|inbox|mail|list|lists|tasks|day|week)|weather|forecast|send|text|message|call|set an? |add .* to|am i (free|busy)|news|search|look up)\b"#) { return nil }
        if has(#"^(should i|do you think|what do you think|what would you|what should|which (is|one|would)|would you|is it worth|how do you feel)"#) { return .opinion }
        if has(#"^(what|who|whom|whose|where|when|why|how|which|tell me|explain|can you (tell|explain)|do you know (what|who|where|when|why|how|which))\b"#) { return .fact }
        if has(#"^(is|are|am|do|does|did|can|could|will|would|was|were|have|has|had|isn't|aren't|don't|doesn't)\b"#) { return .yesNo }
        return .sharing
    }

    /// Thinking sounds that start an opener, said in the same breath as its frame (srijan heard a separate "yeah"
    /// before an opener as a gap: they are one phrase now).
    static let starts: [Kind: [String]] = [
        // One thinking sound, at most one word after it: stacked ones ("Oh, okay, hmm,") sounded like a stutter in the
        // 16:34 call.
        .fact: ["Hmm,", "Hmm, okay,", "Oh, okay,", "Hmm, let me think,", "Um, let me think,", "Okay, so,"],
        .yesNo: ["Hmm,", "Hmm, well,", "Oh,", "Um, well,", "Hmm, let me think,", "Well,"],
        .opinion: ["Hmm,", "Oh, that's a good one,", "Hmm, okay,", "Well,", "Oh, okay,", "Hmm, that's a good question,"],
        .sharing: ["Oh,", "Ah,", "Oh, okay,", "Hmm,", "Ah, okay,", "Okay, so,"],
    ]

    // Spoken-English frames: srijan's own ("honestly, I think", "I think what I'd do is", "so yeah"), common
    // discourse markers, and what a person says while recalling or deciding. The plain ones ("so basically") are few,
    // so the obvious ones come up rarely.
    static let frames: [Kind: [String]] = [
        .fact: ["If I remember right,", "Funnily enough,", "The way I understand it,", "So last I checked,",
                "I actually read about this once,", "From what I've read,", "So the thing is,", "I think it's roughly that",
                "The quick version is", "This one's kind of neat,", "As far as I know,", "So basically,",
                "Off the top of my head,", "If I've got this right,", "the short answer is"],
        .yesNo: ["I want to say", "I'm fairly sure", "My gut says", "Honestly, I'd say", "Last I heard,",
                 "If I had to bet, I'd say", "I believe", "I'd lean towards saying", "Off the top of my head,",
                 "As far as I can tell,", "I'm pretty sure", "From what I remember,"],
        .opinion: ["Honestly, what I think is", "If it were me,", "My gut says", "I'd lean towards", "The way I see it,",
                   "I keep coming back to the idea that", "If you're asking me,", "I think what I'd do is",
                   "Honestly, I'd probably say", "My two cents,", "I'd go with", "Personally, I think",
                   "if I were in your shoes,", "Thinking about it,"],
        .sharing: ["So I'm guessing", "I hear you, and", "Honestly, I think", "So yeah,", "I feel like",
                   "That's kind of", "what I'm hearing is", "I was just thinking", "You know, I think",
                   "Fair enough, and", "so you're saying", "that sounds like", "so I guess", "right, so"],
    ]

    /// Frames used in the last few turns, so none comes back soon.
    @MainActor private static var recent: [String] = []

    @MainActor static func pick(_ kind: Kind) -> String {
        let fresh = frames[kind]!.filter { !recent.contains($0) }
        let frame = (fresh.isEmpty ? frames[kind]! : fresh).randomElement()!
        recent.append(frame)
        if recent.count > 8 { recent.removeFirst() }
        // A start that shares no word with the frame: "Okay, so" before "Okay so the short answer is" doubles.
        let words = { (s: String) in Set(s.lowercased().split { !$0.isLetter && $0 != "'" }) }
        let fits = starts[kind]!.filter { words($0).isDisjoint(with: words(frame)) }
        // At least 6 words (about 3 to 4 s at speed 0.7 with a pause at each comma): Gemini's answer usually comes 2 to 3 s after the turn ends, and
        // an opener that runs into it sounds fine, while one that stops early leaves half a sentence hanging.
        let count = { (s: String) in s.split(separator: " ").count }
        let long = fits.filter { count($0) + count(frame) >= 6 }
        let start = long.randomElement() ?? fits.max { count($0) < count($1) }
        let joined = frame.hasPrefix("I ") || frame.hasPrefix("I'") ? frame : frame.prefix(1).lowercased() + frame.dropFirst()
        return (start ?? "Hmm,") + " " + joined
    }

    /// Openers are said slower than the answer (Kokoro speed 1.0), with the first thinking sound drawn out
    /// (`ponder`), so they sound like someone thinking aloud; the answer's first sentence carries on from them at 0.85
    /// (`VoiceModels.continuation`). srijan, 17:24 call: "the opener should be even slower than the rest of the answer".
    static let speed: Float = 0.7

    /// The words a carrier adds after the opener, so Kokoro says the opener mid-sentence (rising, unfinished) rather
    /// than as a finished sentence; they are cut off again.
    static let carrier = " the thing is"

    /// The audio of the opener alone, cut out of the carrier sentence at the word boundary, with a short fade.
    /// `ids` are Kokoro's input tokens and `durations` their acoustic frames; `space` is the space token's id.
    nonisolated static func cut(samples: [Float], ids: [Int32], durations: [Int32], words: Int, space: Int32, rate: Int = 24_000, padMs: Int = -50, fadeMs: Int = 40) -> [Float] {
        let total = durations.reduce(0) { $0 + Int($1) }
        guard total > 0, ids.count == durations.count else { return samples }
        let perFrame = Double(samples.count) / Double(total)
        var spaces = 0, frames = 0
        for (id, d) in zip(ids, durations) {
            if id == space { spaces += 1; if spaces == words { break } }
            frames += Int(d)
        }
        guard spaces == words else { return samples }
        let end = max(0, min(samples.count, Int(Double(frames) * perFrame) + rate * padMs / 1000))
        var out = Array(samples[..<end])
        let fade = min(out.count, rate * fadeMs / 1000)
        for i in 0..<fade { out[out.count - fade + i] *= Float(fade - i) / Float(fade) }
        return out
    }
}

extension Openers {
    /// A thinking sound drawn out: the opener's first word ("Hmm", "Oh", "Um") stretched without changing its pitch,
    /// then one short beat before the rest, like "hmmm... okay". srijan, 17:24 call: "your hums should be a little
    /// longer", "it should be hmmm, okay, so that it feels like you're pondering". Only the first word: pauses at
    /// every comma were "very choppy".
    /// A plain "Hmm" stretched is clean; Kokoro's "Hmmm" was rough (17:24 call: "some of the openers sound a bit
    /// coarse"; voicing 0.59 against 0.87 for the stretched "Hmm").
    nonisolated static let thinkingSounds: Set<String> = ["hmm", "oh", "ah", "um", "umm", "well"]

    nonisolated static func ponder(_ samples: [Float], ids: [Int32], durations: [Int32], firstWord: String, space: Int32 = 16,
                                   stretch: Double = 1.6, beatMs: Int = 160, rate: Int = 24_000) -> [Float] {
        guard thinkingSounds.contains(firstWord.lowercased().trimmingCharacters(in: .punctuationCharacters)) else { return samples }
        let total = durations.reduce(0) { $0 + Int($1) }
        guard total > 0, ids.count == durations.count else { return samples }
        let perFrame = Double(samples.count) / Double(total)
        // The first word runs from the first voiced sample to the first space token (a comma before it counts in).
        var frames = 0
        for (id, d) in zip(ids, durations) { if id == space { break }; frames += Int(d) }
        let end = min(samples.count, Int(Double(frames) * perFrame))
        let start = samples[..<end].firstIndex { abs($0) > 0.01 } ?? 0
        guard end - start > rate / 20 else { return samples }
        let word = wsola(Array(samples[start..<end]), stretch: stretch)
        var rest = Array(samples[end...])
        let fade = min(rate / 100, rest.count)
        for i in 0..<fade { rest[i] *= Float(i) / Float(fade) }
        let beat = [Float](repeating: 0, count: rate * beatMs / 1000)
        return Array(samples[..<start]) + word + beat + rest
    }

    /// Time stretch that keeps pitch (WSOLA): 50 ms Hann frames every 12.5 ms, each taken where it best continues the last.
    nonisolated static func wsola(_ x: [Float], stretch: Double) -> [Float] {
        let n = 1200, hop = 300, search = 300
        guard x.count > n + search * 2 else { return x }
        let outCount = Int(Double(x.count) * stretch)
        var out = [Float](repeating: 0, count: outCount + n), norm = [Float](repeating: 0, count: outCount + n)
        let win = (0..<n).map { 0.5 - 0.5 * cos(2 * Float.pi * Float($0) / Float(n)) }
        var prev = 0
        var o = 0
        while o + n < outCount {
            let target = Int(Double(o) / stretch)
            var best = min(max(0, target), x.count - n)
            if o > 0 {
                // The natural continuation of the previous frame, matched against candidates near the target.
                let nat = prev + hop
                if nat + n <= x.count {
                    var bestScore = -Float.infinity
                    for c in max(0, target - search)...min(x.count - n, target + search) {
                        var s: Float = 0
                        var k = 0
                        while k < n { s += x[c + k] * x[nat + k]; k += 4 }
                        if s > bestScore { bestScore = s; best = c }
                    }
                }
            }
            for k in 0..<n { out[o + k] += x[best + k] * win[k]; norm[o + k] += win[k] }
            prev = best
            o += hop
        }
        for i in 0..<out.count where norm[i] > 0.1 { out[i] /= norm[i] }
        // Fade the very ends so the stretched word joins cleanly.
        let f = 240
        for i in 0..<min(f, out.count) { out[i] *= Float(i) / Float(f) }
        let used = min(outCount, out.count)
        var y = Array(out[..<used])
        for i in 0..<min(f, y.count) { y[y.count - 1 - i] *= Float(i) / Float(f) }
        return y
    }
}
