import Foundation

/// Makes a one-word backchannel trail off ("yeah…") instead of ending like a sentence ("Yeah."). Kokoro ends every
/// such word with a 2 to 4 semitone fall whatever the punctuation, and a fall is what sounds final. This keeps the
/// word up to just before the fall, then holds its vowel at the pitch it had, drifting down only half a semitone,
/// for `hold` seconds while it fades: pitch-synchronous overlap-add of the word's own voice cycles.
enum Trail {
    nonisolated static func apply(_ x: [Float], rate: Int = 24_000, hold: Double = 0.35) -> [Float] {
        let frame = rate / 50
        let rms = stride(from: 0, to: max(0, x.count - frame), by: frame).map { i in
            sqrt(x[i..<i + frame].reduce(0) { $0 + $1 * $1 } / Float(frame))
        }
        guard let first = rms.firstIndex(where: { $0 > 0.01 }), let last = rms.lastIndex(where: { $0 > 0.01 }), last - first >= 8
        else { return x }
        let a = max(0, first * frame - frame), b = min(x.count, (last + 1) * frame)
        func period(at i: Int) -> Int? {
            let lo = rate / 400, hi = rate / 80, n = 2 * hi
            guard i >= 0, i + n + hi < x.count else { return nil }
            var best = 0, bestR: Float = 0, r0: Float = 0
            for j in 0..<n { r0 += x[i + j] * x[i + j] }
            guard r0 > 0 else { return nil }
            for k in lo...hi {
                var r: Float = 0
                for j in 0..<n { r += x[i + j] * x[i + j + k] }
                if r > bestR { bestR = r; best = k }
            }
            return bestR > 0.4 * r0 ? best : nil
        }
        let voicedLen = b - a
        // The trail holds the pitch the word has where it is cut, so it neither jumps nor falls.
        let cut = a + Int(Double(voicedLen) * 0.5)
        guard let p0 = period(at: cut - 2 * (rate / 80)) ?? period(at: cut - rate / 20) else { return x }
        let target = p0
        // Analysis marks: one per voice cycle from the cut on, each on the cycle's peak.
        var marks: [Int] = []
        var m = cut
        if let pk = (m - p0 / 2..<m + p0 / 2).max(by: { abs(x[$0]) < abs(x[$1]) }) { m = pk }
        while m + p0 < b {
            marks.append(m)
            let p = period(at: m) ?? p0
            let lo = m + p - p / 4, hi = min(b - 1, m + p + p / 4)
            guard lo < hi, let next = (lo...hi).max(by: { abs(x[$0]) < abs(x[$1]) }) else { break }
            m = next
        }
        guard marks.count >= 3 else { return x }
        // Synthesis: grains two cycles wide, at a steady spacing, walking through the remaining cycles slowly.
        let total = Int(hold * Double(rate)) + (b - cut)
        var out = Array(x[a..<marks[0]])
        let base = out.count
        // The kept word fades out over its last cycle as the first grain fades in.
        for j in max(-target, -base)..<0 { out[base + j] *= Float(0.5 * (1 - cos(.pi * Double(j) / Double(target)))) }
        out += [Float](repeating: 0, count: total + 2 * target)
        var s = 0
        while s < total {
            let progress = Double(s) / Double(total)
            let spacing = Int(Double(target) * pow(2, 0.5 * progress / 12))
            let src = marks[min(marks.count - 1, Int(progress * Double(marks.count - 1)))]
            let fade = Float(0.5 * (1 + cos(.pi * max(0, progress - 0.3) / 0.7)))
            for j in -spacing..<spacing {
                let i = src + j, o = base + s + j
                guard i >= 0, i < x.count, o >= 0, o < out.count else { continue }
                let w = Float(0.5 * (1 + cos(.pi * Double(j) / Double(spacing))))
                out[o] += x[i] * w * fade
            }
            s += spacing
        }
        while let l = out.last, abs(l) < 1e-4 { out.removeLast() }
        return out
    }
}
