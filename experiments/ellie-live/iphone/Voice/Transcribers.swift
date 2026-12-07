import AVFoundation
import FluidAudio
import Foundation
import Speech

// Speech recognition behind one small interface, so the turn logic reads the same partial transcript whichever
// engine runs: Parakeet (open, FluidAudio) or Apple's SpeechTranscriber (iOS 26, on this phone only).

protocol Transcriber: AnyObject, Sendable {
    /// Feed 16 kHz mono samples (any length; the app sends 160 ms).
    func process(_ samples: [Float]) async
    /// Everything heard since the last reset: settled words plus the guess for the words still being spoken.
    func partial() async -> String
    /// Start a fresh turn.
    func reset() async
    /// The final words for the audio fed so far, waiting at most `seconds` for an engine that lags. Call reset() next.
    func finish(seconds: Double) async -> String
    /// Start over with a fresh recognizer, for one that has stopped hearing words.
    func rebuild() async
}

extension Transcriber { func rebuild() async {} }

enum AsrEngine: String, CaseIterable {
    case parakeet, apple, nano
    var title: String { self == .apple ? "Apple" : self == .nano ? "Nano" : "Parakeet" }
    static var chosen: AsrEngine { moveToNano(); return AsrEngine(rawValue: UserDefaults.standard.string(forKey: "asr") ?? "") ?? .nano }
    /// Nano replaced Parakeet as the default (2026-12-08): about a third of the errors, and no deaf turns. A phone that
    /// saved Parakeet moves over once; picking Parakeet again afterwards sticks.
    static func moveToNano() {
        let d = UserDefaults.standard
        guard !d.bool(forKey: "asrNanoDefault") else { return }
        d.set(true, forKey: "asrNanoDefault")
        if d.string(forKey: "asr") != "apple" { d.set("nano", forKey: "asr") }
    }
    static var chosenLocale: String { UserDefaults.standard.string(forKey: "asrLocale") ?? "en-US" }
    static var appleSupported: Bool { if #available(iOS 26, *) { return SpeechTranscriber.isAvailable }; return false }
}

final class ParakeetTranscriber: Transcriber, @unchecked Sendable {
    private var asr: StreamingEouAsrManager
    private var level: Float = 0.3
    init(_ asr: StreamingEouAsrManager) { self.asr = asr }
    /// Errors were dropped silently before; in the 17:54 call Parakeet then heard nothing for the rest of the call.
    /// Now a failure is logged and the recognizer starts fresh.
    private var failures = 0
    /// The turn's own audio (at most 30 s), for the backup recognizer when Parakeet heard no words.
    private var heard: [Float] = []
    /// Apple's recognizer, set once it is ready (iOS 26). Parakeet returns nothing for short greetings ("Hi. Hi.",
    /// "Hi, Ellie, what's up?" in the 2026-12-07 calls) that Apple's hears.
    private let lock = NSLock()
    private var _backup: Transcriber?
    var backup: Transcriber? {
        get { lock.withLock { _backup } }
        set { lock.withLock { _backup = newValue } }
    }
    // A pause mid-sentence can leave Parakeet deaf for the rest of the turn: a raw <EOU> in the pause that is never
    // confirmed leaves encoder caches that decode nothing (a 7.5 s turn with three pauses gave 0 words, 2026-12-07).
    // When speech resumes after 300 ms of quiet and 1.3 s of voice brings no new words, rearm() rebuilds the state
    // and replays the audio since the <EOU>. At 0.8 s it fired while words were only late, and lost the turn's last word
    // ("peru", 2026-12-07 call); 1.3 s still recovers the stuck turns. Once per resume, so a working recognizer is never touched.
    private var quiet = 0, voiced = false, sinceResume = -1, textAtResume = ""

    func process(_ samples: [Float]) async {
        heard += samples
        if heard.count > 30 * 16000 { heard.removeFirst(heard.count - 30 * 16000) }
        let g = gained(samples)
        for j in stride(from: 0, to: g.count, by: 512) {
            let f = g[j..<min(j + 512, g.count)]
            let rms = (f.reduce(0) { $0 + $1 * $1 } / Float(f.count)).squareRoot()
            if rms > 0.02 {
                if voiced, quiet >= 10 { sinceResume = 0; textAtResume = await asr.getPartialTranscript() }
                if sinceResume >= 0 { sinceResume += 1 }
                voiced = true; quiet = 0
            } else { quiet += 1 }
        }
        do { _ = try await asr.process(audioBuffer: pcm16k(g)); failures = 0 }
        catch {
            failures += 1
            if failures == 1 || failures % 20 == 0 { Diag.log("asr parakeet: process failed (\(failures)): \(error)") }
            await asr.reset()
            return
        }
        if sinceResume >= 40 {
            sinceResume = -1
            guard await asr.getPartialTranscript() == textAtResume else { return }
            do { try await asr.rearm(keepTranscript: true); Diag.log("asr parakeet: no new words 1.3 s after a pause; re-armed") }
            catch { Diag.log("asr parakeet: rearm failed: \(error)") }
        }
    }

    /// Parakeet hears nothing in speech about 11 dB quieter than usual: two whole questions came back empty on a
    /// Bluetooth headset, and the same audio raised 6 to 10 dB transcribed word for word. So the level is evened out
    /// first: a slow gain (1x to 6x) that brings voice peaks up to about 0.35. Near-silence doesn't move it.
    private func gained(_ x: [Float]) -> [Float] {
        var out: [Float] = []
        out.reserveCapacity(x.count)
        for j in stride(from: 0, to: x.count, by: 512) {
            let f = x[j..<min(j + 512, x.count)]
            let peak = f.reduce(0) { max($0, abs($1)) }
            if peak > 0.02 { level = 0.8 * level + 0.2 * peak }
            let g = min(6, max(1, 0.35 / level))
            out += f.map { max(-1, min(1, $0 * g)) }
        }
        return out
    }
    func partial() async -> String { await asr.getPartialTranscript() }
    func reset() async {
        await asr.reset()
        heard.removeAll(keepingCapacity: true)
        quiet = 0; voiced = false; sinceResume = -1; textAtResume = ""
    }
    /// Parakeet's words, or when it heard none, the backup recognizer's words for the same audio.
    func finish(seconds: Double) async -> String {
        let words = await partial()
        guard words.trimmingCharacters(in: .whitespaces).isEmpty, let backup, !heard.isEmpty else { return words }
        let t = Date()
        await backup.process(heard)
        let got = await backup.finish(seconds: seconds)
        Diag.log("asr parakeet: no words; Apple heard \(got.count) characters in \(Int(Date().timeIntervalSince(t) * 1000)) ms")
        Task { await backup.reset() }  // a fresh session for the next time, off the turn's path
        return got
    }
    /// After a barge-in that was dropped ("mm hmm" while she spoke), Parakeet returned no words for the rest of the
    /// call, though reset() ran and no error was thrown (phone eval, 2026-12-07). A new manager hears again.
    func rebuild() async {
        let fresh = StreamingEouAsrManager(chunkSize: .ms160, eouDebounceMs: 1280)
        do { try await fresh.loadModels(); asr = fresh; level = 0.3 }
        catch { Diag.log("asr parakeet: rebuild failed: \(error)") }
        quiet = 0; voiced = false; sinceResume = -1; textAtResume = ""
    }
}

/// Apple's on-device recognizer. One analyzer session per turn: reset ends it and starts another, so no words carry
/// over. Volatile results (the running guess) are what the turn policy reads while the person speaks; final results
/// settle them.
@available(iOS 26, *)
final class AppleTranscriber: Transcriber, @unchecked Sendable {
    private let locale: Locale
    private let lock = NSLock()
    private var settled = "", volatile = "", finals = 0
    private var analyzer: SpeechAnalyzer?
    private var input: AsyncStream<AnalyzerInput>.Continuation?
    private var results: Task<Void, Never>?
    private var format: AVAudioFormat?
    private var converter: AVAudioConverter?
    private let source = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 16000, channels: 1, interleaved: false)!

    init(locale: Locale = Locale(identifier: "en-US")) { self.locale = locale }

    private func makeModule() -> SpeechTranscriber {
        SpeechTranscriber(locale: locale, transcriptionOptions: [], reportingOptions: [.volatileResults], attributeOptions: [])
    }

    /// The model is downloaded by the system once; after that it is on the phone. Audio never leaves it either way.
    func prepare() async throws {
        guard SpeechTranscriber.isAvailable else { throw EllieError.setup("Apple speech recognition isn't available on this phone") }
        guard let supported = await SpeechTranscriber.supportedLocale(equivalentTo: locale) else { throw EllieError.setup("Apple speech recognition has no \(locale.identifier) model") }
        let module = SpeechTranscriber(locale: supported, transcriptionOptions: [], reportingOptions: [.volatileResults], attributeOptions: [])
        if let req = try await AssetInventory.assetInstallationRequest(supporting: [module]) { try await req.downloadAndInstall() }
        try await start()
    }

    private func start() async throws {
        let module = makeModule()
        let a = SpeechAnalyzer(modules: [module])
        guard let want = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: [module]) else { throw EllieError.setup("no audio format for Apple speech recognition") }
        let (stream, cont) = AsyncStream<AnalyzerInput>.makeStream()
        let task = Task { [weak self] in
            do {
                for try await r in module.results {
                    guard let self else { return }
                    let t = String(r.text.characters)
                    self.lock.withLock {
                        if r.isFinal { self.settled = (self.settled + t); self.volatile = ""; self.finals += 1 } else { self.volatile = t }
                    }
                }
            } catch {}
        }
        try await a.start(inputSequence: stream)
        lock.withLock {
            analyzer = a; input = cont; results = task; settled = ""; volatile = ""
            if format != want { format = want; converter = AVAudioConverter(from: source, to: want) }
        }
    }

    func process(_ samples: [Float]) async {
        let (cont, conv, fmt) = lock.withLock { (input, converter, format) }
        guard let cont, let conv, let fmt, !samples.isEmpty else { return }
        let buf = pcm16k(samples)
        guard let out = AVAudioPCMBuffer(pcmFormat: fmt, frameCapacity: AVAudioFrameCount(Double(samples.count) * fmt.sampleRate / 16000) + 64) else { return }
        var fed = false
        var err: NSError?
        conv.convert(to: out, error: &err) { _, status in
            if fed { status.pointee = .noDataNow; return nil }
            fed = true; status.pointee = .haveData; return buf
        }
        if err == nil, out.frameLength > 0 { cont.yield(AnalyzerInput(buffer: out)) }
    }

    func partial() async -> String {
        lock.withLock { (settled + volatile).trimmingCharacters(in: .whitespaces) }
    }

    /// Apple's words arrive seconds late on the phone (first words 2.7 to 3.3 s after speech began, 2026-12-05), so a
    /// short turn used to end with no words and was dropped. Finalizing asks for the words of all audio fed so far.
    func finish(seconds: Double) async -> String {
        // Returns as soon as a final result has settled every guess. Waiting for the analyzer itself to finish took
        // the whole limit every time (2 s on each of 10 turns, 2026-12-05), though the final words had arrived.
        let (a, cont, before) = lock.withLock { (analyzer, input, finals) }
        cont?.finish()
        Task { try? await a?.finalizeAndFinishThroughEndOfInput() }
        let end = Date().addingTimeInterval(seconds)
        while Date() < end {
            if lock.withLock({ finals > before && volatile.isEmpty }) { break }
            try? await Task.sleep(for: .milliseconds(30))
        }
        return await partial()
    }

    func reset() async {
        let (a, cont, task) = lock.withLock { (analyzer, input, results) }
        cont?.finish()
        task?.cancel()
        await a?.cancelAndFinishNow()
        try? await start()
    }
}

/// Cohere Transcribe 2 Nano (450M, open, Core ML through FluidAudio). It reads finished audio rather than streaming, so
/// it re-reads the turn so far: when a pause starts and once a second while the person talks. Each read starts from
/// the raw audio, so there is no streaming state to get stuck in (Parakeet's deaf turns). Words lag the speech by one
/// read (about 0.2 to 0.4 s on the Mac); end of turn stays with Silero and Smart Turn.
actor NanoTranscriber: Transcriber {
    private let models: CoherePipeline.LoadedModels
    private let pipe = CoherePipeline()
    private var heard: [Float] = []
    private var latest = ""
    private var readTo = 0          // samples covered by `latest`
    private var reading: Task<Void, Never>?
    private var reads = 0           // which read `reading` is, so a dropped one can't clear a newer one
    private var quiet = 0, voicedSinceRead = false
    private var turn = 0            // bumped by reset, so a read from the last turn can't land in this one

    init(_ models: CoherePipeline.LoadedModels) { self.models = models }

    static func load() async throws -> NanoTranscriber {
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0].appendingPathComponent("nano")
        let dir = base.appendingPathComponent(Repo.cohereTranscribe2NanoCoreml.folderName)
        // Every file, not just one: an interrupted download leaves the others missing or as .partial.
        let files = ["vocab.json", "cohere_encoder.mlmodelc/weights/weight.bin", "cohere_decoder_cache_external_v3.mlmodelc/weights/weight.bin"]
        if !files.allSatisfy({ FileManager.default.fileExists(atPath: dir.appendingPathComponent($0).path) }) {
            try await ModelHub.download(.cohereTranscribe2NanoCoreml, to: base)
        }
        return NanoTranscriber(try await CoherePipeline.loadModels(encoderDir: dir, decoderDir: dir, vocabDir: dir, model: .transcribe2Nano))
    }

    func process(_ samples: [Float]) async {
        heard += samples
        if heard.count > CohereAsrConfig.maxSamples {  // one 35 s window: keep the latest
            let drop = heard.count - CohereAsrConfig.maxSamples
            heard.removeFirst(drop)
            readTo = max(0, readTo - drop)
        }
        for j in stride(from: 0, to: samples.count, by: 512) {
            let f = samples[j..<min(j + 512, samples.count)]
            let rms = (f.reduce(0) { $0 + $1 * $1 } / Float(f.count)).squareRoot()
            if rms > 0.01 { quiet = 0; voicedSinceRead = true } else { quiet += 1 }
        }
        // Before any words, keep only the last half second of quiet: a read of 10 s of silence and then a short
        // question came back empty (phone eval, 2026-12-08).
        if latest.isEmpty, reading == nil, quiet >= 30, heard.count > 8000 {
            heard.removeFirst(heard.count - 8000)
            readTo = 0; voicedSinceRead = false
        }
        // A pause of about 200 ms, or a second of new audio while talking.
        if voicedSinceRead && (quiet >= 6 || heard.count - readTo >= 16000) { read() }
    }

    private func read() {
        guard reading == nil else { return }
        voicedSinceRead = false
        reads += 1
        let audio = heard, end = heard.count, t = turn, n = reads
        reading = Task {
            let start = Date()
            let r = try? await pipe.transcribe(audio: audio, models: models, language: .english, transcriptMode: .verbatim)
            finished(r?.text, end: end, turn: t, read: n, ms: Int(Date().timeIntervalSince(start) * 1000))
        }
    }

    private func finished(_ text: String?, end: Int, turn t: Int, read n: Int, ms: Int) {
        if n == reads { reading = nil }
        guard t == turn else { return }
        if let text { latest = text.trimmingCharacters(in: .whitespaces); readTo = end }
        else { Diag.log("asr nano: read failed after \(ms) ms") }
        if ms > 600 { Diag.log("asr nano: slow read, \(ms) ms for \(end / 160) ms of audio") }
        if voicedSinceRead && (quiet >= 6 || heard.count - readTo >= 16000) { read() }
    }

    func partial() async -> String { latest }

    func reset() async {
        turn += 1
        reading = nil  // a read in flight finishes into the old turn and is dropped
        heard.removeAll(keepingCapacity: true)
        latest = ""; readTo = 0; quiet = 0; voicedSinceRead = false
    }

    /// The words for all audio so far: one more read if audio arrived since the last, within `seconds`.
    func finish(seconds: Double) async -> String {
        let end = Date().addingTimeInterval(seconds)
        while Date() < end {
            if let r = reading { await r.value; continue }
            // Only quiet since the last read (the pause read already has the words): no read on the turn's path.
            if !voicedSinceRead || heard.isEmpty { break }
            read()
        }
        return latest
    }
}
