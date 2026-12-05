import Foundation

/// What Ellie says the moment a turn ends, before her answer: one drawn-out "okay", and only on turns that get a real
/// answer. The answer itself starts plainly; the backend adds no fillers of its own (#27). Openers with stock phrases
/// ("Oh, okay, so I'm guessing") are gone: they bent Gemini's answers, Kokoro said their hums as noise, and srijan
/// (2026-12-06): "Oh okay sounds very weird. No one says like that. ... replace it with one word, like a dragged out okay."
enum Openers {
    enum Kind: String, CaseIterable { case fact, yesNo, opinion, sharing }

    /// The kind of turn, from what the person said. Nil gets no "okay": greetings and thanks, unfinished sentences,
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

    /// A short phrase is said inside a sentence and cut back out. "And" goes before it: a phrase that starts Kokoro's
    /// audio gets a stray vowel in front (Whisper heard a lone "okay" as "Um, okay" or "I'm okay", cut from the
    /// middle as "Okay" in 24 of 24 tries). " the thing is" goes after it, so it ends unfinished, not final.
    static let lead = "And", carrier = " the thing is"

    /// The phrase's audio, from the space after the lead to the space after its last word, with 10 ms fades.
    /// `ids` are Kokoro's input tokens and `durations` their acoustic frames; `space` is the space token's id.
    nonisolated static func cut(samples: [Float], ids: [Int32], durations: [Int32], words: Int, space: Int32 = 16) -> [Float] {
        let total = durations.reduce(0) { $0 + Int($1) }
        guard total > 0, ids.count == durations.count else { return samples }
        let perFrame = Double(samples.count) / Double(total)
        let leadWords = lead.split(separator: " ").count
        var spaces = 0, frames = 0, from = 0
        for (id, d) in zip(ids, durations) {
            if id == space {
                spaces += 1
                if spaces == leadWords { from = frames + Int(d) }
                if spaces == leadWords + words { break }
            }
            frames += Int(d)
        }
        guard spaces == leadWords + words else { return samples }
        var out = Array(samples[min(samples.count, Int(Double(from) * perFrame))..<min(samples.count, Int(Double(frames) * perFrame))])
        let fade = min(240, out.count / 2)
        for i in 0..<fade { out[i] *= Float(i) / Float(fade); out[out.count - 1 - i] *= Float(i) / Float(fade) }
        return out
    }
}
