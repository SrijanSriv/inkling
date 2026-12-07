import AVFoundation
import Darwin
import FluidAudio
import Foundation
import UIKit

// The on-device half of a tandem voice frontend, measured on synthetic turns (no microphone):
// 1. Parakeet EOU streaming ASR: where it confirms end of turn on the audio clock, compute per chunk, transcript.
// 2. Kokoro (ANE v3): time to synthesize the frontend's holding phrase.
// Results go to Documents/iphone-bench.json after every stage, so a crash keeps what finished.

struct Turn: Codable {
    let file, text, voice: String
    let speech_start, speech_end, samples: Int
    let pauses: [[Int]]
}

struct Manifest: Codable {
    let sample_rate: Int
    let turns: [Turn]
}

struct AsrRow: Codable {
    let file, voice, reference, transcript, textAtEou: String
    let hasPause: Bool
    let speechEndMs: Int
    let eouMs: [Int]
    let chunkWallMs: [Double]  // compute per 80 ms of audio fed
}

struct AsrRun: Codable {
    let chunkMs, debounceMs: Int
    let loadS: Double
    let footprintMB: Double
    let thermalAfter: String
    let rows: [AsrRow]
}

struct TtsRun: Codable {
    let text, voice: String
    let loadS: Double
    let wallMs: [Double]
    let audioS: Double
    let footprintMB: Double
    let thermalAfter: String
}

struct Report: Codable {
    var device = Runner.deviceModel()
    var os = UIDevice.current.systemVersion
    var fluidAudio = "0.18.5"
    var started = Date().timeIntervalSince1970
    var thermalStart = Runner.thermal()
    var asr: [AsrRun] = []
    var tts: [TtsRun] = []
    var errors: [String] = []
    var finished: Double?
}

@MainActor
final class Runner: ObservableObject {
    @Published var log: [String] = ["Ellie Live bench"]
    private var report = Report()
    private let step = 1280  // 80 ms at 16 kHz

    func run() async {
        let out = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0].appendingPathComponent("iphone-bench.json")
        if ProcessInfo.processInfo.arguments.contains("--tts-set") {
            await TtsSetBench(say: say).run()
            return
        }
        if ProcessInfo.processInfo.arguments.contains("--contention") {
            await ContentionBench(say: say).run()
            return
        }
        if ProcessInfo.processInfo.arguments.contains("--nano") {
            await NanoBench(say: say).run()
            return
        }
        do {
            let dir = Bundle.main.resourceURL!.appendingPathComponent("turns")
            let manifest = try JSONDecoder().decode(Manifest.self, from: Data(contentsOf: dir.appendingPathComponent("manifest.json")))
            let audio = try manifest.turns.map { try Self.samples(dir.appendingPathComponent($0.file)) }
            say("\(audio.count) turns loaded")
            if !ProcessInfo.processInfo.arguments.contains("--asr-tts") {  // default: the turn-taking stage only
                let docs = out.deletingLastPathComponent().appendingPathComponent("iphone-turn.json")
                await TurnBench(say: say).run(turns: manifest.turns, audio: audio, out: docs)
                say("turn bench done")
                return
            }
            for chunk in [StreamingChunkSize.ms160, .ms320] {
                for debounce in [320, 640, 1280] {
                    do {
                        report.asr.append(try await asrRun(chunk: chunk, debounce: debounce, turns: manifest.turns, audio: audio))
                    } catch {
                        report.errors.append("asr \(chunk.durationMs) ms / \(debounce) ms: \(error)")
                        say("FAILED asr \(chunk.durationMs)/\(debounce): \(error)")
                    }
                    save(to: out)
                }
            }
            do { report.tts.append(try await ttsRun()) } catch {
                report.errors.append("tts: \(error)")
                say("FAILED tts: \(error)")
            }
        } catch {
            report.errors.append("setup: \(error)")
            say("FAILED setup: \(error)")
        }
        report.finished = Date().timeIntervalSince1970
        save(to: out)
        say("done, \(report.errors.count) errors")
    }

    private func asrRun(chunk: StreamingChunkSize, debounce: Int, turns: [Turn], audio: [[Float]]) async throws -> AsrRun {
        let m = StreamingEouAsrManager(chunkSize: chunk, eouDebounceMs: debounce)
        let t0 = Date()
        try await m.loadModels()
        let loadS = Date().timeIntervalSince(t0)
        _ = try await feed(m, audio[0])  // warm-up, not recorded
        var rows: [AsrRow] = []
        for (t, a) in zip(turns, audio) {
            let r = try await feed(m, a)
            rows.append(AsrRow(file: t.file, voice: t.voice, reference: t.text, transcript: r.text, textAtEou: r.atEou,
                               hasPause: !t.pauses.isEmpty, speechEndMs: t.speech_end * 1000 / 16000, eouMs: r.eou, chunkWallMs: r.wall))
        }
        let run = AsrRun(chunkMs: chunk.durationMs, debounceMs: debounce, loadS: loadS, footprintMB: Self.footprintMB(),
                         thermalAfter: Self.thermal(), rows: rows)
        let walls = rows.flatMap(\.chunkWallMs).sorted()
        say("asr \(chunk.durationMs) ms / debounce \(debounce) ms: load \(String(format: "%.1f", loadS)) s, compute p50 \(String(format: "%.1f", walls[walls.count / 2])) ms per 80 ms, \(Self.thermal())")
        return run
    }

    /// Feeds one turn in 80 ms steps, timing each step's compute. Audio goes in faster than real time; the
    /// end-of-turn times come from the model's own audio clock, so they do not depend on that.
    private func feed(_ m: StreamingEouAsrManager, _ a: [Float]) async throws -> (text: String, atEou: String, eou: [Int], wall: [Double]) {
        await m.reset()
        let box = EouBox()
        await m.setEouCallback { text in box.set(text) }
        var wall: [Double] = []
        var i = 0
        while i < a.count {
            let buf = Self.pcm(a[i..<min(i + step, a.count)])
            let t = DispatchTime.now().uptimeNanoseconds
            _ = try await m.process(audioBuffer: buf)
            wall.append(Double(DispatchTime.now().uptimeNanoseconds - t) / 1e6)
            i += step
        }
        let eou = await m.getEouTimestampsMs()
        let text = try await m.finish()
        return (text, box.get(), eou, wall)
    }

    private func ttsRun() async throws -> TtsRun {
        let text = "Sure, one second.", voice = "af_heart"
        let tts = KokoroAneManager(version: .v3)
        let t0 = Date()
        try await tts.initialize(preloadVoices: [voice])
        let loadS = Date().timeIntervalSince(t0)
        var audioS = 0.0
        for _ in 0..<3 { _ = try await tts.synthesize(text: text, voice: voice) }
        var wall: [Double] = []
        for _ in 0..<100 {
            let t = DispatchTime.now().uptimeNanoseconds
            let wav = try await tts.synthesize(text: text, voice: voice)
            wall.append(Double(DispatchTime.now().uptimeNanoseconds - t) / 1e6)
            audioS = Double(wav.count - 44) / 2 / 24000
        }
        let sorted = wall.sorted()
        say("tts: load \(String(format: "%.1f", loadS)) s, p50 \(String(format: "%.0f", sorted[50])) ms for \(String(format: "%.2f", audioS)) s of audio, \(Self.thermal())")
        return TtsRun(text: text, voice: voice, loadS: loadS, wallMs: wall, audioS: audioS, footprintMB: Self.footprintMB(),
                      thermalAfter: Self.thermal())
    }

    func say(_ s: String) {
        log.append(s)
        print(s)
    }

    private func save(to url: URL) {
        let enc = JSONEncoder()
        enc.outputFormatting = [.prettyPrinted, .sortedKeys]
        try? enc.encode(report).write(to: url, options: .atomic)
    }

    static func samples(_ url: URL) throws -> [Float] {
        let f = try AVAudioFile(forReading: url, commonFormat: .pcmFormatFloat32, interleaved: false)
        let buf = AVAudioPCMBuffer(pcmFormat: f.processingFormat, frameCapacity: AVAudioFrameCount(f.length))!
        try f.read(into: buf)
        return Array(UnsafeBufferPointer(start: buf.floatChannelData![0], count: Int(buf.frameLength)))
    }

    static func pcm(_ s: ArraySlice<Float>) -> AVAudioPCMBuffer {
        let fmt = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 16000, channels: 1, interleaved: false)!
        let b = AVAudioPCMBuffer(pcmFormat: fmt, frameCapacity: AVAudioFrameCount(s.count))!
        b.frameLength = AVAudioFrameCount(s.count)
        s.withUnsafeBufferPointer { b.floatChannelData![0].update(from: $0.baseAddress!, count: s.count) }
        return b
    }

    nonisolated static func footprintMB() -> Double {
        var info = task_vm_info_data_t()
        var count = mach_msg_type_number_t(MemoryLayout<task_vm_info_data_t>.size / MemoryLayout<natural_t>.size)
        let kr = withUnsafeMutablePointer(to: &info) {
            $0.withMemoryRebound(to: integer_t.self, capacity: Int(count)) { task_info(mach_task_self_, task_flavor_t(TASK_VM_INFO), $0, &count) }
        }
        return kr == KERN_SUCCESS ? Double(info.phys_footprint) / 1e6 : -1
    }

    nonisolated static func thermal() -> String {
        switch ProcessInfo.processInfo.thermalState {
        case .nominal: return "nominal"
        case .fair: return "fair"
        case .serious: return "serious"
        case .critical: return "critical"
        @unknown default: return "unknown"
        }
    }

    nonisolated static func deviceModel() -> String {
        var s = utsname()
        uname(&s)
        return withUnsafeBytes(of: &s.machine) { String(decoding: $0.prefix { $0 != 0 }, as: UTF8.self) }
    }
}

/// The transcript at the first confirmed end of turn, written from the manager's callback.
final class EouBox: @unchecked Sendable {
    private let lock = NSLock()
    private var text: String?
    func set(_ t: String) { lock.lock(); if text == nil { text = t }; lock.unlock() }
    func get() -> String { lock.lock(); defer { lock.unlock() }; return text ?? "" }
}
