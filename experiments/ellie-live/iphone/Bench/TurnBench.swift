import FluidAudio
import Foundation
import UIKit

// Turn policy v2 on the phone, over the 100 synthetic turns, with real streaming partials from Parakeet EOU as the
// transcript vote (the Mac eval used the true words). Each turn is fed in audio order: Silero per 32 ms frame,
// Parakeet per 160 ms chunk, Smart Turn when the policy asks. Results go to Documents/iphone-turn.json.

struct ParityClip: Codable { let file: String; let cut: Int; let prob: Double; let features_head: [[Double]] }
struct ParityFile: Codable { let clips: [ParityClip] }
struct VadParity: Codable { let file: String; let probs: [Double] }

struct TurnRow: Codable {
    let file: String
    let hasPause: Bool
    let speechEndMs: Int
    let softMs: Int?, hardMs: Int?
    let hardReason: String?
    let transcriptAtHard: String
    let softCancelled: Int
}

struct PolicyRun: Codable {
    let policy: String
    let rules: Rules
    let cutOff, cutOffInHesitation, neverEnded: Int
    let hardP50, hardP90, softP50: Double?
    let rows: [TurnRow]
}

struct TurnReport: Codable {
    var device = Runner.deviceModel()
    var os = UIDevice.current.systemVersion
    var thermalStart = Runner.thermal()
    var parity: [String: Double] = [:]
    var parityProbs: [[String: Double]] = []
    var computeMs: [String: [Double]] = [:]  // per call: vad, asr160 (per 160 ms chunk), smartTurn (features + model)
    var loadS: [String: Double] = [:]
    var runs: [PolicyRun] = []
    var fillers: [String?] = []
    var thermalEnd = ""
    var errors: [String] = []
}


/// What one turn's audio gives the policy, frame by frame. Smart Turn runs lazily and is cached per frame, so several
/// policies can replay the same turn and pay for each check once.
final class TurnTrace {
    let audio: [Float]
    var speech: [Bool] = []
    var transcript: [String] = []
    var prob: [Int: Float] = [:]
    init(audio: [Float]) { self.audio = audio }
}

@MainActor
final class TurnBench {
    static let frame = 512, chunk = 2560
    var report = TurnReport()
    let say: (String) -> Void

    init(say: @escaping (String) -> Void) { self.say = say }

    func run(turns: [Turn], audio: [[Float]], out: URL) async {
        let models = Bundle.main.resourceURL!  // Xcode flattens Bench/models into the bundle and compiles the .mlpackages
        do {
            var t0 = Date()
            let st = try SmartTurn()
            report.loadS["smartTurn"] = Date().timeIntervalSince(t0)
            t0 = Date()
            let vad = try SileroVad()
            report.loadS["vad"] = Date().timeIntervalSince(t0)
            try parity(st, vad, models: models, turns: turns, audio: audio)
            save(out)
            let asr = StreamingEouAsrManager(chunkSize: .ms160, eouDebounceMs: 1280)
            t0 = Date()
            try await asr.loadModels()
            report.loadS["asr"] = Date().timeIntervalSince(t0)
            _ = try await trace(audio[0], vad: vad, asr: asr)  // warm-up
            var vadMs: [Double] = [], asrMs: [Double] = []
            var traces: [TurnTrace] = []
            for a in audio {
                let (tr, v, s) = try await trace(a, vad: vad, asr: asr)
                traces.append(tr); vadMs += v; asrMs += s
            }
            report.computeMs["vad"] = vadMs
            report.computeMs["asr160"] = asrMs
            say("traced \(traces.count) turns, \(Runner.thermal())")
            for hard: Float in [0.7, 0.85] {
                for vote in [false, true] {
                    var rules = Rules()
                    rules.hardProb = hard
                    let r = try replay(rules, vote: vote, turns: turns, traces: traces, st: st)
                    report.runs.append(r)
                    say("\(r.policy): cut \(r.cutOff) (hes \(r.cutOffInHesitation)/16), hard p50 \(f(r.hardP50)) p90 \(f(r.hardP90)), soft p50 \(f(r.softP50)), never \(r.neverEnded)")
                    save(out)
                }
            }
            report.computeMs["smartTurn"] = st.computeMs
            let sorted = st.computeMs.sorted()
            say("smart turn \(sorted.count) checks, p50 \(f(sorted[sorted.count / 2])) ms, p90 \(f(sorted[sorted.count * 9 / 10])) ms")
            var picker = FillerPicker()
            var rng = SystemRandomNumberGenerator()
            report.fillers = (0..<20).map { _ in picker.pick(answerReadyMs: 900, using: &rng) }
        } catch {
            report.errors.append("\(error)")
            say("FAILED turn bench: \(error)")
        }
        report.thermalEnd = Runner.thermal()
        save(out)
    }

    /// Swift features and probabilities against Python's on the parity clips, and Silero frame by frame.
    private func parity(_ st: SmartTurn, _ vad: SileroVad, models: URL, turns: [Turn], audio: [[Float]]) throws {
        let p = try JSONDecoder().decode(ParityFile.self, from: Data(contentsOf: models.appendingPathComponent("parity.json")))
        var worstFeat = 0.0, worstProb = 0.0
        for c in p.clips {
            let a = audio[turns.firstIndex { $0.file == c.file }!]
            let clip = Array(a[..<c.cut]) + [Float](repeating: 0, count: 3200)
            let feats = st.features(clip[...])
            for m in 0..<80 { for k in 0..<4 { worstFeat = max(worstFeat, abs(Double(feats[m * 800 + k]) - c.features_head[m][k])) } }
            let prob = Double(try st.probability(features: feats))
            worstProb = max(worstProb, abs(prob - c.prob))
            report.parityProbs.append(["python": c.prob, "swift": prob])
        }
        let v = try JSONDecoder().decode(VadParity.self, from: Data(contentsOf: models.appendingPathComponent("vad_parity.json")))
        let a = audio[turns.firstIndex { $0.file == v.file }!]
        vad.reset()
        var worstVad = 0.0
        for (i, py) in v.probs.enumerated() {
            worstVad = max(worstVad, abs(Double(try vad.probability(a[i * Self.frame..<(i + 1) * Self.frame])) - py))
        }
        report.parity = ["featuresWorst": worstFeat, "smartTurnProbWorst": worstProb, "vadProbWorst": worstVad]
        say("parity: features \(String(format: "%.1e", worstFeat)), smart turn \(String(format: "%.1e", worstProb)), vad \(String(format: "%.1e", worstVad))")
    }

    private func trace(_ a: [Float], vad: SileroVad, asr: StreamingEouAsrManager) async throws -> (TurnTrace, [Double], [Double]) {
        vad.reset()
        await asr.reset()
        let tr = TurnTrace(audio: a)
        var vadMs: [Double] = [], asrMs: [Double] = []
        var text = ""
        var i = 0
        while i + Self.frame <= a.count {
            var t = DispatchTime.now().uptimeNanoseconds
            tr.speech.append(try vad.probability(a[i..<i + Self.frame]) >= 0.5)
            vadMs.append(ms(since: t))
            i += Self.frame
            if i % Self.chunk == 0 {  // a 160 ms chunk is complete: the recognizer sees it now
                t = DispatchTime.now().uptimeNanoseconds
                _ = try await asr.process(audioBuffer: Runner.pcm(a[i - Self.chunk..<i]))
                text = await asr.getPartialTranscript()
                asrMs.append(ms(since: t))
            }
            tr.transcript.append(text)
        }
        _ = try await asr.finish()
        return (tr, vadMs, asrMs)
    }

    private func replay(_ rules: Rules, vote: Bool, turns: [Turn], traces: [TurnTrace], st: SmartTurn) throws -> PolicyRun {
        var rows: [TurnRow] = []
        for (t, tr) in zip(turns, traces) {
            var pol = TurnPolicy(rules)
            var soft: Int?, hard: (Int, String, String)?, cancelled = 0
            for f in 0..<tr.speech.count {
                let speech = tr.speech[f]
                var prob: Float?
                if pol.wantsCheck && !speech {
                    if tr.prob[f] == nil { tr.prob[f] = try st.probability(tr.audio[..<((f + 1) * Self.frame)]) }
                    prob = tr.prob[f]
                }
                let text = vote ? tr.transcript[f] : nil
                let e = pol.frame(speech: speech, ms: 32, prob: prob, transcript: text)
                let now = (f + 1) * Self.frame * 1000 / 16000
                if e?.phase == .softEnd && soft == nil { soft = now }
                if e?.phase == .listening && e!.reason.contains("cancelled") { cancelled += 1 }
                if e?.phase == .hardEnd { hard = (now, e!.reason, tr.transcript[f]); break }
            }
            rows.append(TurnRow(file: t.file, hasPause: !t.pauses.isEmpty, speechEndMs: t.speech_end * 1000 / 16000, softMs: soft,
                                hardMs: hard?.0, hardReason: hard?.1, transcriptAtHard: hard?.2 ?? "", softCancelled: cancelled))
        }
        let ok = rows.filter { $0.hardMs != nil && $0.hardMs! >= $0.speechEndMs }
        let cut = rows.filter { $0.hardMs != nil && $0.hardMs! < $0.speechEndMs }
        let hardLat = ok.map { Double($0.hardMs! - $0.speechEndMs) }
        let softLat = ok.compactMap { r in r.softMs.flatMap { $0 >= r.speechEndMs ? Double($0 - r.speechEndMs) : nil } }
        return PolicyRun(policy: "v2 hard>=\(rules.hardProb)" + (vote ? " + streaming transcript vote" : ""), rules: rules,
                         cutOff: cut.count, cutOffInHesitation: cut.filter(\.hasPause).count,
                         neverEnded: rows.filter { $0.hardMs == nil }.count,
                         hardP50: pct(hardLat, 0.5), hardP90: pct(hardLat, 0.9), softP50: pct(softLat, 0.5), rows: rows)
    }

    private func save(_ url: URL) {
        let enc = JSONEncoder()
        enc.outputFormatting = [.prettyPrinted, .sortedKeys]
        try? enc.encode(report).write(to: url, options: .atomic)
    }
}

/// numpy's default (linear) percentile, so phone and Mac numbers compare.
func pct(_ v: [Double], _ q: Double) -> Double? {
    guard !v.isEmpty else { return nil }
    let s = v.sorted(), x = q * Double(s.count - 1), lo = Int(x), hi = min(lo + 1, s.count - 1)
    return s[lo] + (s[hi] - s[lo]) * (x - Double(lo))
}

func ms(since t: UInt64) -> Double { Double(DispatchTime.now().uptimeNanoseconds - t) / 1e6 }
func f(_ x: Double?) -> String { x.map { String(format: "%.0f", $0) } ?? "n/a" }
