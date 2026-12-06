import AVFoundation
import Foundation

// Each conversation is saved on the phone only, in Documents/Conversations/<start time>/:
//   conversation.m4a  both voices on one timeline (the person's microphone, and Ellie as she was played)
//   transcript.json   who said what, when, and how long Ellie took
// While it runs, the two voices go to separate raw files; finish() mixes them and deletes the raw files.
// Audio is kept only with "Keep audio for debugging" on (the default); otherwise only the transcript is saved.

/// A scripted eval call, started from the Mac with `--talk --eval` (experiments/ellie-live/phone-eval). Its words are
/// a script, not a person's, so they go to diag.log too, where the Mac reads them while the call runs.
enum Eval { static let on = ProcessInfo.processInfo.arguments.contains("--eval") }

struct SavedEvent: Codable { let at: Double; let who: String; let text: String; let replyMs: Double? }
struct SavedConversation: Codable { let started: Date; var ended: Date?; var events: [SavedEvent]; var seconds: Double? }

final class Recorder {
    static var root: URL { FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0].appendingPathComponent("Conversations") }
    let dir: URL
    private let micFile: AVAudioFile?
    private let ellieFile: AVAudioFile?
    let keepsAudio: Bool
    private let format = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 16_000, channels: 1, interleaved: false)!
    private var micSamples = 0, ellieSamples = 0
    /// When the first microphone sample arrived: the start of the audio timeline, for lining up a screen recording.
    private(set) var firstMicAt: Date?
    private var meta: SavedConversation
    private let lock = NSLock()

    init(keepAudio: Bool) throws {
        keepsAudio = keepAudio
        let name = ISO8601DateFormatter().string(from: Date()).replacingOccurrences(of: ":", with: "-")
        dir = Self.root.appendingPathComponent(name)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        micFile = keepAudio ? try AVAudioFile(forWriting: dir.appendingPathComponent("mic.caf"), settings: format.settings) : nil
        ellieFile = keepAudio ? try AVAudioFile(forWriting: dir.appendingPathComponent("ellie.caf"), settings: format.settings) : nil
        meta = SavedConversation(started: Date(), events: [])
    }

    private var now: Double { Double(micSamples) / 16_000 }

    func mic(_ s: [Float]) {
        lock.lock(); defer { lock.unlock() }
        if micSamples == 0 { firstMicAt = Date().addingTimeInterval(-Double(s.count) / 16_000) }
        write(s, to: micFile)
        micSamples += s.count
    }

    /// Where the microphone timeline is now (16 kHz samples).
    var micPosition: Int { lock.lock(); defer { lock.unlock() }; return micSamples }

    /// Ellie's audio (24 kHz) as it was played, placed at `at` on the microphone timeline. Called once it has
    /// played (or with the part that played), so the recording never holds audio nobody heard.
    func ellie(_ s24: [Float], at: Int) {
        lock.lock(); defer { lock.unlock() }
        if ellieSamples < at { write([Float](repeating: 0, count: at - ellieSamples), to: ellieFile); ellieSamples = at }
        let s = stride(from: 0, to: s24.count - 2, by: 3).flatMap { i in [s24[i], (s24[i + 1] + s24[i + 2]) / 2] }  // 24 kHz -> 16 kHz
        write(s, to: ellieFile)
        ellieSamples += s.count
    }

    /// A turn the person revised before Ellie answered: its words replace the earlier line instead of adding one.
    func revise(_ who: String, _ text: String) {
        lock.lock()
        if let last = meta.events.last, last.who == who { meta.events.removeLast() }
        lock.unlock()
        event(who, text)
    }

    func event(_ who: String, _ text: String, ms: Double? = nil) {
        if Eval.on { Diag.log("eval \(who): \(text)") }
        lock.lock(); defer { lock.unlock() }
        meta.events.append(SavedEvent(at: now, who: who, text: text, replyMs: ms))
    }

    private func write(_ s: [Float], to f: AVAudioFile?) {
        guard let f, !s.isEmpty, let b = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(s.count)) else { return }
        b.frameLength = AVAudioFrameCount(s.count)
        s.withUnsafeBufferPointer { b.floatChannelData![0].update(from: $0.baseAddress!, count: s.count) }
        try? f.write(from: b)
    }

    func finish(captions: [Caption]) {
        lock.lock()
        meta.ended = Date()
        meta.seconds = now
        let meta = self.meta, dir = self.dir, empty = !keepsAudio || (micSamples == 0 && ellieSamples == 0), keep = keepsAudio
        lock.unlock()
        // Nothing was heard or said (closed while still loading): keep nothing.
        if empty && meta.events.isEmpty { try? FileManager.default.removeItem(at: dir); return }
        let enc = JSONEncoder()
        enc.outputFormatting = [.prettyPrinted, .sortedKeys]
        enc.dateEncodingStrategy = .iso8601
        try? enc.encode(meta).write(to: dir.appendingPathComponent("transcript.json"), options: .atomic)
        // Mix in the background; a crash before this leaves the raw files, which still play.
        if keep { DispatchQueue.global(qos: .utility).async { Self.mix(dir) } }
    }

    static func mix(_ dir: URL) {
        let fmt = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 16_000, channels: 1, interleaved: false)!
        func read(_ name: String) -> [Float] {
            guard let f = try? AVAudioFile(forReading: dir.appendingPathComponent(name), commonFormat: .pcmFormatFloat32, interleaved: false),
                  let b = AVAudioPCMBuffer(pcmFormat: f.processingFormat, frameCapacity: AVAudioFrameCount(f.length)), (try? f.read(into: b)) != nil
            else { return [] }
            return Array(UnsafeBufferPointer(start: b.floatChannelData![0], count: Int(b.frameLength)))
        }
        let a = read("mic.caf"), b = read("ellie.caf")
        let n = max(a.count, b.count)
        guard n > 0, let out = AVAudioPCMBuffer(pcmFormat: fmt, frameCapacity: AVAudioFrameCount(n)) else { return }
        out.frameLength = AVAudioFrameCount(n)
        let p = out.floatChannelData![0]
        for i in 0..<n { p[i] = max(-1, min(1, (i < a.count ? a[i] : 0) + (i < b.count ? b[i] * 0.8 : 0))) }
        let aac: [String: Any] = [AVFormatIDKey: kAudioFormatMPEG4AAC, AVSampleRateKey: 16_000, AVNumberOfChannelsKey: 1, AVEncoderBitRateKey: 48_000]
        do {
            let f = try AVAudioFile(forWriting: dir.appendingPathComponent("conversation.m4a"), settings: aac, commonFormat: .pcmFormatFloat32, interleaved: false)
            try f.write(from: out)
        } catch { return }
        try? FileManager.default.removeItem(at: dir.appendingPathComponent("mic.caf"))
        try? FileManager.default.removeItem(at: dir.appendingPathComponent("ellie.caf"))
    }

    /// True when the folder holds any recorded sound (a .caf header alone is about 4 KB).
    static func hasAudio(_ d: URL) -> Bool {
        ["conversation.m4a", "mic.caf", "ellie.caf"].contains { name in
            let size = (try? FileManager.default.attributesOfItem(atPath: d.appendingPathComponent(name).path)[.size] as? Int) ?? 0
            return name.hasSuffix("m4a") ? size > 0 : size > 8_192
        }
    }

    /// Saved conversations, newest first. Mixes any left unmixed by a crash.
    static func all() -> [(dir: URL, meta: SavedConversation)] {
        let dec = JSONDecoder()
        dec.dateDecodingStrategy = .iso8601
        let dirs = (try? FileManager.default.contentsOfDirectory(at: root, includingPropertiesForKeys: nil)) ?? []
        return dirs.compactMap { d in
            guard let data = try? Data(contentsOf: d.appendingPathComponent("transcript.json")), let m = try? dec.decode(SavedConversation.self, from: data) else {
                // A conversation cut off before it saved a transcript, with no audio either, is just clutter.
                // Only old ones: a conversation still in progress has no transcript yet either.
                let age = ((try? FileManager.default.attributesOfItem(atPath: d.path)[.modificationDate] as? Date) ?? Date()).timeIntervalSinceNow
                if !hasAudio(d), age < -3600 { try? FileManager.default.removeItem(at: d) }
                return nil
            }
            if !FileManager.default.fileExists(atPath: d.appendingPathComponent("conversation.m4a").path) { mix(d) }
            return (d, m)
        }.sorted { $0.meta.started > $1.meta.started }
    }
}
