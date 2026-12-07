import CoreML
import FluidAudio
import Foundation

// Cohere Transcribe 2 Nano (Core ML, FluidAudio's CoherePipeline) on this phone, launched with --nano:
// 1. The 200 LibriSpeech clips the Mac bench gave Parakeet (asr-ls200), for word error rate and time per clip.
// 2. Re-reads of a turn's first 1 to 12 s, the cost of reading the turn so far at each pause.
// Model files (q8/) and clips (ls200/, manifest.json) are copied into Documents first; results go to
// Documents/nano-bench.json after every stage.

struct NanoClip: Codable { let set, id, ref: String; let seconds: Double }
struct NanoRow: Codable { let set, id, text: String; let ms, encoderMs, decoderMs: Double; let tokens, capped: Int }
struct NanoReread: Codable { let id: String; let seconds: Int; let ms, encoderMs, decoderMs: Double }
struct NanoReport: Codable {
    var device = Runner.deviceModel()
    var os = ""
    var loadS = 0.0, firstMs = 0.0, footprintAfterLoadMB = 0.0, footprintEndMB = 0.0
    var thermalStart = Runner.thermal(), thermalEnd = ""
    var rows: [NanoRow] = []
    var rereads: [NanoReread] = []
    var errors: [String] = []
    var finished: Double?
}

@MainActor
struct NanoBench {
    let say: (String) -> Void

    func run() async {
        let docs = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
        let out = docs.appendingPathComponent("nano-bench.json")
        var report = NanoReport()
        report.os = ProcessInfo.processInfo.operatingSystemVersionString
        func save() {
            let enc = JSONEncoder()
            enc.outputFormatting = [.prettyPrinted, .sortedKeys]
            try? enc.encode(report).write(to: out, options: .atomic)
        }
        do {
            let dir = docs.appendingPathComponent("q8")
            let t0 = Date()
            let models = try await CoherePipeline.loadModels(encoderDir: dir, decoderDir: dir, vocabDir: dir, model: .transcribe2Nano)
            report.loadS = Date().timeIntervalSince(t0)
            report.footprintAfterLoadMB = Runner.footprintMB()
            say("nano loaded in \(String(format: "%.1f", report.loadS)) s, \(Int(report.footprintAfterLoadMB)) MB")
            let pipe = CoherePipeline()
            let clipDir = docs.appendingPathComponent("ls200")
            let clips = try JSONDecoder().decode([NanoClip].self, from: Data(contentsOf: clipDir.appendingPathComponent("manifest.json")))
            let audio = try clips.map { try Runner.samples(clipDir.appendingPathComponent("\($0.set)-\($0.id).flac")) }
            func read(_ a: [Float]) async throws -> (CoherePipeline.TranscriptionResult, Double) {
                let t = DispatchTime.now().uptimeNanoseconds
                let r = try await pipe.transcribe(audio: a, models: models, language: .english, transcriptMode: .verbatim)
                return (r, Double(DispatchTime.now().uptimeNanoseconds - t) / 1e6)
            }
            report.firstMs = try await read(audio[0]).1
            for _ in 0..<2 { _ = try await read(audio[0]) }
            save()
            for (i, (c, a)) in zip(clips, audio).enumerated() {
                let (r, ms) = try await read(Array(a.prefix(CohereAsrConfig.maxSamples)))
                report.rows.append(NanoRow(set: c.set, id: c.id, text: r.text, ms: ms, encoderMs: r.encoderSeconds * 1000,
                                           decoderMs: r.decoderSeconds * 1000, tokens: r.tokenIds.count, capped: r.cappedWindows))
                if i % 20 == 0 { say("\(i) \(Int(ms)) ms \(r.text.prefix(50))"); save() }
            }
            save()
            for (c, a) in zip(clips, audio).filter({ $0.0.seconds >= 12 }).prefix(10) {
                for s in [1, 2, 3, 5, 8, 10, 12] {
                    let (r, ms) = try await read(Array(a.prefix(s * 16000)))
                    report.rereads.append(NanoReread(id: c.id, seconds: s, ms: ms, encoderMs: r.encoderSeconds * 1000, decoderMs: r.decoderSeconds * 1000))
                }
            }
            say("rereads done, \(Runner.thermal())")
        } catch {
            report.errors.append("\(error)")
            say("FAILED: \(error)")
        }
        report.footprintEndMB = Runner.footprintMB()
        report.thermalEnd = Runner.thermal()
        report.finished = Date().timeIntervalSince1970
        save()
        say("nano bench done")
    }
}

// Launched with --contention: Kokoro (ANE v3) next to Nano on each compute unit. In the voice app with Nano, Kokoro's
// first piece took 9 s (against 0.1 to 0.2 s with Parakeet). Times Kokoro alone, then Kokoro right after Nano reads,
// with idle gaps like a call's. Results go to Documents/contention.json.
struct ContentionRow: Codable { let nanoUnits: String; let gapS: Int; let kokoroMs: [Double]; let nanoMs: [Double] }

@MainActor
struct ContentionBench {
    let say: (String) -> Void

    func run() async {
        let docs = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
        var rows: [ContentionRow] = []
        var errors: [String] = []
        func save() {
            let enc = JSONEncoder()
            enc.outputFormatting = [.prettyPrinted, .sortedKeys]
            try? enc.encode(["rows": rows.map { AnyCodable($0) }, "errors": errors.map { AnyCodable($0) }])
                .write(to: docs.appendingPathComponent("contention.json"), options: .atomic)
        }
        do {
            let text = "The capital of Australia is Canberra.", voice = "af_heart"
            let tts = KokoroAneManager(version: .v3)
            try await tts.initialize(preloadVoices: [voice])
            func speak() async throws -> Double {
                let t = DispatchTime.now().uptimeNanoseconds
                _ = try await tts.synthesizeDetailed(text: text, voice: voice)
                return Double(DispatchTime.now().uptimeNanoseconds - t) / 1e6
            }
            for _ in 0..<3 { _ = try await speak() }
            var alone: [Double] = []
            for _ in 0..<5 { alone.append(try await speak()); try await Task.sleep(for: .seconds(4)) }
            rows.append(ContentionRow(nanoUnits: "none", gapS: 4, kokoroMs: alone, nanoMs: []))
            say("kokoro alone: \(alone.map { Int($0) })"); save()
            let clip = docs.appendingPathComponent("ls200")
            let audio = Array(try Runner.samples(clip.appendingPathComponent("clean-121-127105-0016.flac")))
            let dir = docs.appendingPathComponent("q8")
            for (name, units) in [("ane", MLComputeUnits.cpuAndNeuralEngine), ("gpu", .cpuAndGPU), ("cpu", .cpuOnly)] {
                do {
                    let models = try await CoherePipeline.loadModels(encoderDir: dir, decoderDir: dir, vocabDir: dir, model: .transcribe2Nano, computeUnits: units)
                    let pipe = CoherePipeline()
                    for _ in 0..<2 { _ = try await pipe.transcribe(audio: audio, models: models) }
                    for gap in [0, 4] {
                        var k: [Double] = [], n: [Double] = []
                        for _ in 0..<5 {
                            // Like a call: a few reads while the person talks, a gap, then her reply.
                            for _ in 0..<3 {
                                let t = DispatchTime.now().uptimeNanoseconds
                                _ = try await pipe.transcribe(audio: audio, models: models)
                                n.append(Double(DispatchTime.now().uptimeNanoseconds - t) / 1e6)
                            }
                            if gap > 0 { try await Task.sleep(for: .seconds(gap)) }
                            k.append(try await speak())
                        }
                        rows.append(ContentionRow(nanoUnits: name, gapS: gap, kokoroMs: k, nanoMs: n))
                        say("nano \(name), gap \(gap) s: kokoro \(k.map { Int($0) }), nano median \(Int(n.sorted()[n.count / 2]))"); save()
                    }
                } catch { errors.append("\(name): \(error)"); say("FAILED \(name): \(error)"); save() }
            }
        } catch { errors.append("\(error)"); say("FAILED: \(error)") }
        save()
        say("contention bench done")
    }
}

/// Just enough to write the mixed report above.
struct AnyCodable: Encodable {
    let encodeTo: (Encoder) throws -> Void
    init<T: Encodable>(_ v: T) { encodeTo = v.encode }
    func encode(to encoder: Encoder) throws { try encodeTo(encoder) }
}

// Launched with --tts-set (and --with-nano): Kokoro on replies of different lengths in a fresh process, each once,
// optionally with Nano loaded and read first. In calls with Nano, 37 to 55 character replies took 9 s; one of 34 took 0.1 s.
@MainActor
struct TtsSetBench {
    let say: (String) -> Void

    func run() async {
        let docs = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
        let withNano = ProcessInfo.processInfo.arguments.contains("--with-nano")
        var out: [[String: AnyCodable]] = []
        do {
            if withNano {
                let dir = docs.appendingPathComponent("q8")
                let models = try await CoherePipeline.loadModels(encoderDir: dir, decoderDir: dir, vocabDir: dir, model: .transcribe2Nano)
                let audio = try Runner.samples(docs.appendingPathComponent("ls200/clean-121-127105-0016.flac"))
                _ = try await CoherePipeline().transcribe(audio: audio, models: models)
                say("nano loaded, \(Int(Runner.footprintMB())) MB")
            }
            let tts = KokoroAneManager(version: .v3)
            let t0 = Date()
            try await tts.initialize(preloadVoices: ["af_heart"])
            say("kokoro initialized in \(Int(Date().timeIntervalSince(t0) * 1000)) ms")
            let texts = ["That's forty.", "That's nice of you to think about. What's on your mind?",
                         "The capital of Australia is Canberra.", "Two hundred forty divided by six is forty.",
                         "That sounds like a good plan for your weekend shopping.",
                         "I can't actually buy those things for you, but I hope you find everything you need at the store.",
                         "Rome began as a small town on the Tiber and grew into an empire that ruled the Mediterranean for centuries."]
            for pass in 0..<2 {
                for text in texts {
                    let t = DispatchTime.now().uptimeNanoseconds
                    _ = try await tts.synthesizeDetailed(text: text, voice: "af_heart")
                    let ms = Double(DispatchTime.now().uptimeNanoseconds - t) / 1e6
                    out.append(["pass": AnyCodable(pass), "chars": AnyCodable(text.count), "ms": AnyCodable(ms)])
                    say("pass \(pass) \(text.count) chars: \(Int(ms)) ms")
                }
            }
        } catch { say("FAILED: \(error)") }
        let enc = JSONEncoder()
        try? enc.encode(["withNano": AnyCodable(withNano), "rows": AnyCodable(out.map { $0.mapValues { $0 } })])
            .write(to: docs.appendingPathComponent(withNano ? "ttsset-nano.json" : "ttsset-alone.json"), options: .atomic)
        say("tts set done")
    }
}
