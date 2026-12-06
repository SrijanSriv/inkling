import CryptoKit
import Foundation

// LFM2.5-Audio-1.5B (Q4_0) on the phone, through llama.cpp PR 18641 (LFM/lfm_bridge). It is the fast voice in front of
// the backend, never the brain: it acknowledges the person at once from their audio, then says the backend's short
// results. The four files download once from LiquidAI's Hugging Face repo and are checked against their SHA256.

enum VoiceEngine: String {
    case kokoro, lfm
    static var chosen: VoiceEngine { VoiceEngine(rawValue: UserDefaults.standard.string(forKey: "voice") ?? "") ?? .kokoro }
}

final class LFMVoice: @unchecked Sendable {
    struct File { let name: String; let size: Int64; let sha256: String }
    static let files = [
        File(name: "LFM2.5-Audio-1.5B-Q4_0.gguf", size: 695_750_880, sha256: "3583bee853be20331ca342b0593fefd8acc43fb61a41ec6f1a1dc7465823e0d8"),
        File(name: "mmproj-LFM2.5-Audio-1.5B-Q4_0.gguf", size: 219_511_136, sha256: "6b483682c263b100f8cc8022d61507e446b1d320b9febc328e7960f72d03f7ea"),
        File(name: "vocoder-LFM2.5-Audio-1.5B-Q4_0.gguf", size: 108_986_560, sha256: "423cfcb054f41b69a5706226c243abc96d2531c3aff1121f7a2ed17149b79c95"),
        File(name: "tokenizer-LFM2.5-Audio-1.5B-Q4_0.gguf", size: 50_546_112, sha256: "01ec6afe4578bb1e02a4d43d87e7e5827d6b3d94d2d36912ee931b9c3050f1c1"),
    ]
    static let base = URL(string: "https://huggingface.co/LiquidAI/LFM2.5-Audio-1.5B-GGUF/resolve/main/")!
    static let dir = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0].appendingPathComponent("lfm")
    /// The runner's own words for the mode that answers with text and audio together.
    static let interleaved = "Respond with interleaved text and audio."

    private var handle: UnsafeMutableRawPointer?
    private let queue = DispatchQueue(label: "lfm", qos: .userInitiated)  // one generation at a time
    private(set) var sampleRate = 24_000

    /// Downloads what is missing (checking each file's hash), then loads the model. `progress` gets a short status.
    static func load(progress: @escaping @Sendable (String) -> Void) async throws -> LFMVoice {
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        var excluded = dir
        var rv = URLResourceValues(); rv.isExcludedFromBackup = true
        try? excluded.setResourceValues(rv)
        for (i, f) in files.enumerated() {
            let url = dir.appendingPathComponent(f.name)
            let size = (try? FileManager.default.attributesOfItem(atPath: url.path)[.size] as? Int64) ?? nil
            if size == f.size, UserDefaults.standard.string(forKey: "lfm-ok-\(f.name)") == f.sha256 { continue }
            progress("Downloading LFM \(i + 1) of \(files.count) (\(f.size / 1_000_000) MB)")
            let (tmp, response) = try await URLSession.shared.download(from: base.appendingPathComponent(f.name))
            guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw EllieError.setup("LFM download failed for \(f.name)") }
            progress("Checking LFM \(i + 1) of \(files.count)")
            guard try sha256(tmp) == f.sha256 else {
                try? FileManager.default.removeItem(at: tmp)
                throw EllieError.setup("LFM file \(f.name) did not match its published hash")
            }
            try? FileManager.default.removeItem(at: url)
            try FileManager.default.moveItem(at: tmp, to: url)
            UserDefaults.standard.set(f.sha256, forKey: "lfm-ok-\(f.name)")
        }
        progress("Loading LFM")
        let v = LFMVoice()
        try await v.open()
        return v
    }

    private static func sha256(_ url: URL) throws -> String {
        let h = try FileHandle(forReadingFrom: url)
        defer { try? h.close() }
        var hasher = SHA256()
        while let d = try h.read(upToCount: 8 << 20), !d.isEmpty { hasher.update(data: d) }
        return hasher.finalize().map { String(format: "%02x", $0) }.joined()
    }

    private func open() async throws {
        let p = { (i: Int) in Self.dir.appendingPathComponent(Self.files[i].name).path }
        try await withCheckedThrowingContinuation { (c: CheckedContinuation<Void, Error>) in
            queue.async {
                var err = [CChar](repeating: 0, count: 512)
                let h = lfm_open(p(0), p(1), p(2), p(3), 4096, &err, Int32(err.count))
                if let h {
                    self.handle = h
                    self.sampleRate = Int(lfm_sample_rate(h))
                    c.resume()
                } else {
                    c.resume(throwing: EllieError.setup("LFM failed to load: \(String(cString: err))"))
                }
            }
        }
    }

    /// One turn. Audio arrives in chunks (Float, at `sampleRate`), text as it is written. Returns the whole text.
    /// Cancelling the task stops the generation.
    func turn(system: String?, wav: Data? = nil, text: String? = nil, reset: Bool, audio: Bool = true, maxTokens: Int = 512,
              onText: @escaping @Sendable (String) -> Void = { _ in }, onAudio: @escaping @Sendable ([Float]) -> Void = { _ in }) async throws -> String {
        guard let h = handle else { throw EllieError.setup("LFM is not loaded") }
        final class Box: @unchecked Sendable {
            var text = ""
            let onText: @Sendable (String) -> Void, onAudio: @Sendable ([Float]) -> Void
            init(_ t: @escaping @Sendable (String) -> Void, _ a: @escaping @Sendable ([Float]) -> Void) { onText = t; onAudio = a }
        }
        let box = Box(onText, onAudio)
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (c: CheckedContinuation<String, Error>) in
                queue.async {
                    var err = [CChar](repeating: 0, count: 512)
                    let ctx = Unmanaged.passUnretained(box).toOpaque()
                    let bytes = wav.map { [UInt8]($0) }
                    let rc = lfm_turn(h, system, bytes, Int32(bytes?.count ?? 0), text, reset ? 1 : 0, audio ? 1 : 0, Int32(maxTokens), ctx,
                        { ctx, t in
                            let b = Unmanaged<Box>.fromOpaque(ctx!).takeUnretainedValue()
                            let s = String(cString: t!)
                            b.text += s
                            b.onText(s)
                        },
                        { ctx, samples, n in
                            let b = Unmanaged<Box>.fromOpaque(ctx!).takeUnretainedValue()
                            let f = UnsafeBufferPointer(start: samples, count: Int(n)).map { Float($0) / 32768 }
                            b.onAudio(f)
                        }, &err, Int32(err.count))
                    if rc == 0 { c.resume(returning: box.text) } else { c.resume(throwing: EllieError.failed("LFM: \(String(cString: err))")) }
                }
            }
        } onCancel: { lfm_stop(h) }
    }

    /// 16 kHz mono samples as a WAV file, as the runner takes audio.
    static func wav(_ samples: [Float]) -> Data {
        var d = Data()
        func u32(_ v: UInt32) { withUnsafeBytes(of: v.littleEndian) { d.append(contentsOf: $0) } }
        func u16(_ v: UInt16) { withUnsafeBytes(of: v.littleEndian) { d.append(contentsOf: $0) } }
        let n = UInt32(samples.count * 2)
        d.append(contentsOf: Array("RIFF".utf8)); u32(36 + n); d.append(contentsOf: Array("WAVEfmt ".utf8))
        u32(16); u16(1); u16(1); u32(16000); u32(32000); u16(2); u16(16)
        d.append(contentsOf: Array("data".utf8)); u32(n)
        for s in samples { u16(UInt16(bitPattern: Int16(max(-1, min(1, s)) * 32767))) }
        return d
    }

    deinit { if let h = handle { lfm_close(h) } }
}
