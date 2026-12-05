import Foundation

/// Short phrases Ellie says while a slow answer is still coming ("let me think"), cut out of a longer sentence.
enum Openers {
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
