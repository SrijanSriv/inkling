import Foundation

/// The first words of a reply, said the moment the person stops, while Ellie's answer is still being written. The
/// backend is told what was said and writes only what comes next (docs/ellie-live/openers.md). People do this too:
/// a stock phrase while the thought forms. Each kind of turn has its own dozen or so, and one does not come back for
/// eight turns.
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
        if has(#"you (didn't|don't|did not|missed|just|keep|never)|interrupt|^(no|wait|stop|sorry)\b|listen to me"#) { return nil }
        if has(#"\b(remind|reminder|my (calendar|schedule|email|emails|inbox|mail|list|lists|tasks|day|week)|weather|forecast|send|text|message|call|set an? |add .* to|am i (free|busy)|news|search|look up)\b"#) { return nil }
        if has(#"^(should i|do you think|what do you think|what would you|what should|which (is|one|would)|would you|is it worth|how do you feel)"#) { return .opinion }
        if has(#"^(what|who|whom|whose|where|when|why|how|which|tell me|explain|can you (tell|explain)|do you know (what|who|where|when|why|how|which))\b"#) { return .fact }
        if has(#"^(is|are|am|do|does|did|can|could|will|would|was|were|have|has|had|isn't|aren't|don't|doesn't)\b"#) { return .yesNo }
        return .sharing
    }

    // Spoken-English openers: srijan's own ("honestly, I think", "I think what I'd do is", "so yeah"), common
    // discourse markers, and what a person says while recalling or deciding. No separate "hmm," or "okay," before
    // them: srijan heard that as an opener before the opener. The plain ones ("so basically") are few, so the obvious
    // ones come up rarely.
    static let frames: [Kind: [String]] = [
        .fact: ["If I remember right,", "Funnily enough,", "The way I understand it,", "So last I checked,",
                "I actually read about this once,", "From what I've read,", "So the thing is,", "I think it's roughly that",
                "The quick version is", "This one's kind of neat,", "As far as I know,", "So basically,",
                "Off the top of my head,", "If I've got this right,", "Okay so the short answer is"],
        .yesNo: ["I want to say", "I'm fairly sure", "My gut says", "Honestly, I'd say", "Last I heard,",
                 "If I had to bet, I'd say", "I believe", "I'd lean towards saying", "Off the top of my head,",
                 "As far as I can tell,", "I'm pretty sure", "From what I remember,"],
        .opinion: ["Honestly, what I think is", "If it were me,", "My gut says", "I'd lean towards", "The way I see it,",
                   "I keep coming back to the idea that", "If you're asking me,", "I think what I'd do is",
                   "Honestly, I'd probably say", "My two cents,", "I'd go with", "Personally, I think",
                   "Okay, so if I were you,", "Thinking about it,"],
        .sharing: ["So I'm guessing", "I hear you, and", "Honestly, I think", "So yeah,", "I feel like",
                   "That's kind of", "Okay, so what I'm hearing is", "I was just thinking", "You know, I think",
                   "Fair enough, and", "Oh, so", "Ah, okay, so", "Hmm, so I guess", "Right, so"],
    ]

    /// Frames used in the last few turns, so none comes back soon.
    @MainActor private static var recent: [String] = []

    @MainActor static func pick(_ kind: Kind) -> String {
        let fresh = frames[kind]!.filter { !recent.contains($0) }
        let frame = (fresh.isEmpty ? frames[kind]! : fresh).randomElement()!
        recent.append(frame)
        if recent.count > 8 { recent.removeFirst() }
        return frame
    }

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
