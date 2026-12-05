import os
import AVFoundation
import FluidAudio
import Foundation
import UIKit

// One hands-free conversation with Ellie, all speech work on the phone:
// mic (with echo cancellation) -> Silero per 32 ms -> Parakeet streaming transcript -> turn policy v2 with Smart Turn
// -> the turn goes to Ellie on the Pi (live-turns endpoint, over Tailscale) -> Kokoro speaks the reply sentence by
// sentence. Speaking while Ellie thinks revises the turn; speaking while she talks interrupts her.
// Every failure is said and shown as it happened; nothing pretends to be an answer.

enum VoicePhase: Equatable {
    case loading(String), listening, hearing, thinking, speaking, muted, failed(String)
    var label: String {
        switch self {
        case .loading(let s): return s
        case .listening, .hearing: return "Listening"
        case .thinking: return "Thinking"
        case .speaking: return "Speaking"
        case .muted: return "Microphone off"
        case .failed(let s): return s
        }
    }
}

struct Caption: Identifiable, Equatable {
    let id = UUID()
    let fromEllie: Bool
    var text: String
    var failed = false
}

/// The models load once per app run and are shared by every conversation.
@MainActor
final class VoiceModels: ObservableObject {
    static let shared = VoiceModels()
    var asr: Transcriber?
    private(set) var asrEngine: AsrEngine?
    private(set) var asrLocale: String?
    /// LFM2.5-Audio, loaded only when the Voice setting is LFM.
    private(set) var lfm: LFMVoice?
    var tts: KokoroAneManager?
    var smartTurn: SmartTurn?
    var fillers: [String: [Float]] = [:]
    /// One opener ready per kind of turn (Openers.swift), so it plays the moment a turn ends.
    private(set) var openers: [Openers.Kind: (text: String, samples: [Float])] = [:]
    private var openersMaking = false

    func takeOpener(_ kind: Openers.Kind) -> (text: String, samples: [Float])? { openers.removeValue(forKey: kind) }
    /// One saved reply ready per fixed kind (SavedReplies.swift), so small talk is answered the moment a turn ends.
    private(set) var saved: [SavedReplies.Kind: (text: String, samples: [Float])] = [:]
    func takeSaved(_ kind: SavedReplies.Kind) -> (text: String, samples: [Float])? { saved.removeValue(forKey: kind) }

    /// Makes the missing openers. Called while Ellie listens, never while she answers: Kokoro does one thing at a time,
    /// and a reply's first sentence must not wait behind an opener for a later turn.
    func makeOpeners() {
        guard !openersMaking, let tts else { return }
        let missing = Openers.Kind.allCases.filter { openers[$0] == nil }
        let missingSaved = SavedReplies.fixed.filter { saved[$0] == nil }
        guard !missing.isEmpty || !missingSaved.isEmpty else { return }
        openersMaking = true
        Task {
            defer { openersMaking = false }
            let began = Date()
            for kind in missing {
                let text = Openers.pick(kind)
                // Said inside a longer sentence, then cut out, so it sounds unfinished rather than final.
                do { openers[kind] = (text, try await Self.opener(text, tts)) }
                catch { Diag.log("opener for \(kind.rawValue) failed: \(error)") }
            }
            Diag.log("openers ready: \(openers.count) of \(Openers.Kind.allCases.count), \(Int(Date().timeIntervalSince(began) * 1000)) ms")
            for kind in missingSaved {
                let text = SavedReplies.pick(kind)
                do { saved[kind] = (text, try await tts.synthesizeDetailed(text: text, voice: Self.voice).samples) }
                catch { Diag.log("saved reply for \(kind.rawValue) failed: \(error)") }
            }
            if !missingSaved.isEmpty { Diag.log("saved replies ready: \(saved.count) of \(SavedReplies.fixed.count)") }
        }
    }
    static let voice = "af_heart"

    /// An opener's audio, said inside a longer sentence (so it sounds unfinished) and slower than the answer, with
    /// Kokoro's own commas, cut at the end of its last word. srijan, 2026-12-05: phrase by phrase sounded "like you're
    /// having an aneurysm", silence put in at commas "very choppy", and no commas at all "blazing fast" next to the
    /// answer. Leading silence is kept to 30 ms so it starts at once.
    static func opener(_ text: String, _ tts: KokoroAneManager, speed: Float = Openers.speed) async throws -> [Float] {
        let r = try await tts.synthesizeDetailed(text: text + Openers.carrier, voice: voice, speed: speed)
        var cut = Openers.cut(samples: r.samples, ids: r.inputIds, durations: r.predictedDurations, words: text.split(separator: " ").count, space: 16, padMs: 0, fadeMs: 25)
        if let first = text.split(separator: " ").first { cut = Openers.ponder(cut, ids: r.inputIds, durations: r.predictedDurations, firstWord: String(first)) }
        let first = cut.firstIndex { abs($0) > 0.01 } ?? 0
        let last = (cut.lastIndex { abs($0) > 0.01 } ?? cut.count - 1) + 1
        return Array(cut[max(0, first - 720)..<min(cut.count, last + 480)])
    }

    /// The answer's first sentence as the continuation of the opener: said together with it (so the intonation
    /// carries on instead of starting a new sentence), at a speed between the opener's and the answer's, then the
    /// opener's words cut off the front. Starts at the space after the opener: Kokoro's own gap, with no leading
    /// silence. In the 17:01 call the answer restarted "in normal tone" after the opener (srijan).
    static func continuation(of opener: String, _ sentence: String, _ tts: KokoroAneManager) async throws -> [Float] {
        let r = try await tts.synthesizeDetailed(text: opener + " " + sentence, voice: voice, speed: 0.85)
        let total = r.predictedDurations.reduce(0) { $0 + Int($1) }
        guard total > 0, r.inputIds.count == r.predictedDurations.count else { return r.samples }
        let perFrame = Double(r.samples.count) / Double(total)
        let words = opener.split(separator: " ").count
        var spaces = 0, frames = 0
        for (id, d) in zip(r.inputIds, r.predictedDurations) {
            if id == 16 { spaces += 1; if spaces == words { break } }
            frames += Int(d)
        }
        guard spaces == words else { return r.samples }
        var out = Array(r.samples[min(r.samples.count, Int(Double(frames) * perFrame))...])
        for i in 0..<min(240, out.count) { out[i] *= Float(i) / 240 }
        return out
    }
    enum StepState: Equatable { case waiting, working(since: Date), done, failed(String) }
    struct Step: Identifiable { let id: String; var title: String; var state: StepState }
    /// The setup checklist the screens show until everything is ready.
    @Published var steps: [Step] = [
        Step(id: "turn", title: "Turn detection", state: .waiting),
        Step(id: "asr", title: "Speech recognition", state: .waiting),
        Step(id: "voice", title: "Ellie's voice", state: .waiting),
    ]
    var ready: Bool { steps.allSatisfy { $0.state == .done } }
    var detail: String { Self.firstTime ? "First time only: downloading about 300 MB of models and preparing them for this phone. It can take a few minutes." : "Loading models." }
    private func mark(_ id: String, _ state: StepState) { if let i = steps.firstIndex(where: { $0.id == id }) { steps[i].state = state } }

    /// Called at app launch: everything loads (and downloads, the first time) before anyone taps Talk, and keeps
    /// going for a while if the app goes to the background.
    func warmUp() {
        let bg = UIApplication.shared.beginBackgroundTask(withName: "models")
        Task {
            async let voiceDone = voice()
            do { try await load { _ in } } catch {}
            _ = await voiceDone
            UIApplication.shared.endBackgroundTask(bg)
        }
    }

    private var loading: Task<Void, Error>?
    private var report: (String) -> Void = { _ in }
    /// The first launch downloads the speech models (a few hundred MB) and compiles them; later launches only load.
    static var firstTime: Bool { !UserDefaults.standard.bool(forKey: "modelsReady") }

    /// One load shared by everyone: the home screen starts it early, and voice mode waits for the same one.
    func load(progress: @escaping (String) -> Void) async throws {
        report = progress
        // Switched speech recognition (or Apple's language) in settings: load it again (the rest stays loaded).
        if let e = asrEngine, e != AsrEngine.chosen || (e == .apple && asrLocale != AsrEngine.chosenLocale) {
            asr = nil
            asrEngine = nil
            loading = nil
            mark("asr", .waiting)
        }
        // The LFM step shows only while LFM is the chosen voice.
        let wantsLFM = VoiceEngine.chosen == .lfm
        if wantsLFM, !steps.contains(where: { $0.id == "lfm" }) {
            steps.append(Step(id: "lfm", title: "LFM voice (1.1 GB the first time)", state: .waiting))
            loading = nil
        }
        if !wantsLFM { steps.removeAll { $0.id == "lfm" } }
        if loading == nil { loading = Task { try await loadOnce() } }
        do { try await loading!.value } catch { loading = nil; throw error }
    }

    private var voiceLoad: Task<KokoroAneManager, Error>?

    /// Listening needs only Smart Turn and speech recognition. Ellie's voice loads beside them, and the first
    /// reply waits for it (`voice()`), so the person can start talking sooner.
    private func loadOnce() async throws {
        try await loadListening()
        if VoiceEngine.chosen == .lfm, lfm == nil {
            mark("lfm", .working(since: Date()))
            do {
                lfm = try await LFMVoice.load { [weak self] m in Task { @MainActor in self?.report(m) } }
                Diag.log("lfm loaded, output \(lfm?.sampleRate ?? 0) Hz")
            } catch { mark("lfm", .failed(error.localizedDescription)); Diag.log("lfm failed: \(error)"); throw error }
            mark("lfm", .done)
        }
    }

    private func loadListening() async throws {
        if asr != nil { return }
        let engine = AsrEngine.chosen == .apple && AsrEngine.appleSupported ? AsrEngine.apple : .parakeet
        let locale = AsrEngine.chosenLocale
        if let i = steps.firstIndex(where: { $0.id == "asr" }) { steps[i].title = "Speech recognition (\(engine.title)\(engine == .apple && locale == "en-IN" ? ", India" : ""))" }
        let note = Self.firstTime ? "\n\nFirst time only: downloading speech models. This can take a few minutes." : ""
        let progress: (String) -> Void = { [weak self] m in Task { @MainActor in self?.report(m + note) } }
        let clock = ContinuousClock.now
        if voiceLoad == nil { voiceLoad = Task { try await self.loadVoice() } }
        progress("Getting ready")
        if smartTurn == nil {
            mark("turn", .working(since: Date()))
            do { smartTurn = try SmartTurn() } catch { mark("turn", .failed(error.localizedDescription)); throw error }
            mark("turn", .done)
        }
        progress("Loading speech recognition")
        mark("asr", .working(since: Date()))
        do {
            if engine == .apple, #available(iOS 26, *) {
                let a = AppleTranscriber(locale: Locale(identifier: locale))
                try await a.prepare()  // the first time, the system downloads Apple's English model
                asr = a
            } else {
                let a = StreamingEouAsrManager(chunkSize: .ms160, eouDebounceMs: 1280)
                try await a.loadModels()
                asr = ParakeetTranscriber(a)
            }
        } catch { mark("asr", .failed(error.localizedDescription)); throw error }
        asrEngine = engine
        asrLocale = locale
        mark("asr", .done)
        Diag.log("speech recognition: \(engine.rawValue)\(engine == .apple ? " \(locale)" : "")")
        log.info("listening ready after \(clock.duration(to: .now), privacy: .public)")
        UserDefaults.standard.set(true, forKey: "modelsReady")
    }

    /// Ellie's voice, waiting for it to load if needed.
    func voice() async -> KokoroAneManager? {
        if let tts { return tts }
        if voiceLoad == nil { voiceLoad = Task { try await self.loadVoice() } }
        do { return try await voiceLoad!.value } catch { voiceLoad = nil; mark("voice", .failed(error.localizedDescription)); log.error("voice failed: \(error, privacy: .public)"); return nil }
    }

    private func loadVoice() async throws -> KokoroAneManager {
        let clock = ContinuousClock.now
        mark("voice", .working(since: Date()))
        let t = KokoroAneManager(version: .v3)
        try await t.initialize(preloadVoices: [Self.voice])
        // Fillers are the same audio every run: synthesize once, then read them from disk.
        let dir = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0].appendingPathComponent("fillers-v6-\(Self.voice)")
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        for f in FillerPicker.fillers + Backchannel.all + Bridges.all {
            let file = dir.appendingPathComponent(String(f.unicodeScalars.filter(CharacterSet.alphanumerics.contains).map(Character.init)) + ".f32")
            if let d = try? Data(contentsOf: file), !d.isEmpty {
                fillers[f] = d.withUnsafeBytes { Array($0.bindMemory(to: Float.self)) }
            } else {
                // Said slowly and unfinished, like the openers: at normal speed a "hmm" was 0.26 s of sound, "too
                // hurried, too quick" (srijan). The trailing-off shape (Trail.swift) sounded "like you're coughing".
                let samples = try await Self.opener(f, t, speed: f.split(separator: " ").count == 1 ? 0.6 : 0.7)  // hums are also drawn out by `ponder`
                fillers[f] = samples
                try? samples.withUnsafeBufferPointer { Data(buffer: $0) }.write(to: file)
            }
        }
        tts = t
        makeOpeners()
        mark("voice", .done)
        log.info("voice ready after \(clock.duration(to: .now), privacy: .public)")
        return t
    }
}

private let log = Logger(subsystem: "local.ellielive.voice", category: "models")

@MainActor
final class VoiceSession: ObservableObject {
    @Published var phase: VoicePhase = .loading("Getting ready") { didSet { if phase != oldValue { Diag.log("phase \(phase)") } } }
    @Published var level: Float = 0  // 0...1, the orb follows whoever is talking
    @Published var captions: [Caption] = []
    @Published var partial = ""
    @Published var muted = false
    /// Set when the conversation ended by itself (a long silence), so the screen closes.
    @Published var endedBySilence = false

    private let settings: Settings
    private let engine = AVAudioEngine()
    private var observers: [NSObjectProtocol] = []
    private var watchdog: Task<Void, Never>?
    private let player = AVAudioPlayerNode()
    private let playFormat = AVAudioFormat(standardFormatWithSampleRate: 24_000, channels: 1)!
    private let micFormat = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 16_000, channels: 1, interleaved: false)!
    private var input: AsyncStream<[Float]>?
    private var frames: AsyncStream<[Float]>.Continuation?
    private var pipeline: Task<Void, Never>?
    private var request: Task<Void, Never>?
    private var speech: Task<Void, Never>?
    private var recorder: Recorder?
    private let notes = NotesKeeper()
    private var picker = FillerPicker()
    /// The opener said for the turn being answered: the answer plays after it instead of cutting it off.
    private var openerSaid: String?
    private var rng = SystemRandomNumberGenerator()
    private var pendingText = ""  // words of a turn sent to Ellie, kept so speaking again revises it
    private var queuedBuffers = 0
    /// Ellie's audio in the player, oldest first, so a barge-in knows what was actually heard.
    private struct Scheduled { let id = UUID(); let samples: [Float]; let text: String; let start: Int64; let recordAt: Int? }
    private var scheduled: [Scheduled] = []
    private var scheduledEnd: Int64 = 0      // player sample time where the last scheduled buffer ends
    private var heard: [String] = []          // sentences of the current reply that finished playing
    private var speakingCaption: UUID?        // the caption of the reply being spoken
    private var echoRms: Float = 0            // loudness of what Ellie is playing now
    private var lastVoiced = Date()           // the last frame with speech, for timing
    private var sentencesIn: AsyncStream<String>.Continuation?  // the reply being spoken, sentence by sentence
    private var heardBeforeCut: String?  // what the person heard of the last reply before cutting in, sent once
    private var awaitingFirstAudio: Date?     // end of the person's speech, until the reply's first audio plays
    private var awaitingAnswer: Date?        // end of the person's speech, until the answer's own first audio (not the opener)
    private var openerMaking: Task<Void, Never>?  // an opener being made on the spot; the answer plays after it
    private var answerOpener: String?       // the opener of the turn being answered, which is not the answer's first audio
    private var draftNote = ""                // what happened to this turn's draft, for the logs
    private var started = Date()
    private var turnCount = 0
    private var endReason = ""                // how the turn being answered ended (smart turn, silence ceiling), for the logs

    /// A draft of Ellie's answer started while the person may still be finishing (docs/ellie-live/speculation-audit.md).
    /// One per turn, on every other turn so the logs compare with and without, within 12 requests a minute shared
    /// with real turns, and none for 5 minutes after a rate limit.
    private struct Draft { let id: String; let words: String; let opener: String?; let heard: String?; let task: Task<Void, Never> }
    private var draft: Draft?
    private var draftTried = false
    private var draftsOffUntil = Date.distantPast
    private static var requestTimes: [Date] = []
    private static func requestsLastMinute() -> Int {
        requestTimes.removeAll { $0 < Date().addingTimeInterval(-60) }
        return requestTimes.count
    }

    init(settings: Settings) { self.settings = settings }

    // MARK: lifecycle

    func start() async {
        do {
            // Ask for the microphone before the long load, so the prompt appears straight away.
            let allowed = await AVAudioApplication.requestRecordPermission()
            Diag.log("--- voice mode opened; microphone allowed \(allowed), mode \(settings.mode)")
            guard allowed else {
                phase = .failed("Ellie can't hear you. Turn on the microphone for Ellie in the Settings app.")
                return
            }
            try await VoiceModels.shared.load { [weak self] s in self?.phase = .loading(s) }
            try configureAudio()
            if settings.saveConversations { recorder = try Recorder(keepAudio: settings.keepAudio) }
            started = Date()
            startPipeline()
            try engine.start()
            Diag.log("engine running \(engine.isRunning)")
            if ProcessInfo.processInfo.arguments.contains("--echo-test") { echoTest() }
            observers = [
                NotificationCenter.default.addObserver(forName: .AVAudioEngineConfigurationChange, object: engine, queue: .main) { [weak self] _ in
                    Diag.log("engine configuration changed")
                    MainActor.assumeIsolated { self?.restartAfterChange() }
                },
                // An interruption (another app or a call takes the audio, 16:14 call: '!pri') stops the engine. When
                // it ends the session must be made active again before the engine can restart.
                NotificationCenter.default.addObserver(forName: AVAudioSession.interruptionNotification, object: nil, queue: .main) { [weak self] n in
                    Diag.log("session interrupted \(n.userInfo ?? [:])")
                    let ended = (n.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt) == AVAudioSession.InterruptionType.ended.rawValue
                    if ended { MainActor.assumeIsolated { self?.restartAfterChange() } }
                },
            ]
            Task { [engine] in
                for s in [1, 3] { try? await Task.sleep(for: .seconds(s)); Diag.log("after \(s)s engine running \(engine.isRunning), app state \(UIApplication.shared.applicationState.rawValue)") }
            }
            // iOS can stop the engine without a configuration-change notice reaching us in time: check every
            // second while the conversation lasts, and start it again.
            watchdog = Task { [weak self] in
                while !Task.isCancelled {
                    try? await Task.sleep(for: .seconds(1))
                    guard let self, self.frames != nil else { return }
                    if !self.engine.isRunning { Diag.log("engine found stopped"); self.restartAfterChange() }
                    // A forgotten conversation would listen (and record) forever: end it after a long silence.
                    let limit = self.settings.silenceMinutes
                    if limit > 0, self.phase == .listening || self.phase == .muted, Date().timeIntervalSince(self.lastVoiced) > Double(limit * 60) {
                        Diag.log("ended after \(limit) min of silence")
                        self.end()
                        self.endedBySilence = true
                        return
                    }
                }
            }
            phase = .listening
        } catch {
            Diag.log("start failed: \(error)")
            phase = .failed("Couldn't start: \(error.localizedDescription)")
        }
    }

    func end() {
        request?.cancel()
        dropDraft("conversation ended")
        speech?.cancel()
        player.stop()
        watchdog?.cancel()
        observers.forEach(NotificationCenter.default.removeObserver)
        observers = []
        engine.inputNode.removeTap(onBus: 0)
        engine.stop()
        frames?.finish()
        frames = nil
        pipeline?.cancel()
        recorder?.finish(captions: captions)
        notes.clear()
        recorder = nil
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }

    func toggleMute() {
        muted.toggle()
        if muted, phase == .listening || phase == .hearing { phase = .muted }
        if !muted, phase == .muted { phase = .listening }
    }

    private func configureAudio() throws {
        let s = AVAudioSession.sharedInstance()
        // Bluetooth headphones play Ellie (A2DP); the phone's own mic listens. A headset's call mic (HFP) can be
        // narrowband: in two calls on 2026-12-05 it carried nothing above 4 kHz, and Parakeet heard no words at all,
        // even 20 dB louder, while whisper heard every one.
        try s.setCategory(.playAndRecord, mode: .voiceChat, options: [.defaultToSpeaker, .allowBluetoothA2DP])
        try s.setActive(true)
        // Echo cancellation: Ellie's own voice must not count as the person speaking.
        try engine.inputNode.setVoiceProcessingEnabled(true)
        engine.attach(player)
        engine.connect(player, to: engine.mainMixerNode, format: playFormat)
        let (stream, cont) = AsyncStream.makeStream(of: [Float].self, bufferingPolicy: .unbounded)
        frames = cont
        input = stream
        try installMicTap()
    }

    nonisolated private static func convert(_ buf: AVAudioPCMBuffer, _ converter: AVAudioConverter, _ format: AVAudioFormat) -> [Float]? {
        let capacity = AVAudioFrameCount(Double(buf.frameLength) * format.sampleRate / buf.format.sampleRate) + 16
        guard let out = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: capacity) else { return nil }
        var fed = false
        var err: NSError?
        converter.convert(to: out, error: &err) { _, status in
            if fed { status.pointee = .noDataNow; return nil }
            fed = true
            status.pointee = .haveData
            return buf
        }
        guard err == nil, let p = out.floatChannelData else { return nil }
        return Array(UnsafeBufferPointer(start: p[0], count: Int(out.frameLength)))
    }

    // MARK: listening

    /// The microphone tap, converting whatever the hardware gives to 16 kHz mono. Installed again after iOS
    /// reconfigures the engine (turning on echo cancellation does that right after start), since the format can change.
    private func installMicTap() throws {
        guard let cont = frames else { return }
        engine.inputNode.removeTap(onBus: 0)
        let inFormat = engine.inputNode.outputFormat(forBus: 0)
        let s = AVAudioSession.sharedInstance()
        Diag.log("audio route in \(s.currentRoute.inputs.map(\.portType.rawValue)) out \(s.currentRoute.outputs.map(\.portType.rawValue)); input format \(inFormat)")
        guard inFormat.sampleRate > 0, let converter = AVAudioConverter(from: inFormat, to: micFormat) else { throw EllieError.setup("no converter for the microphone format") }
        let out = micFormat
        let counter = Diag.Counter()
        engine.inputNode.installTap(onBus: 0, bufferSize: 1024, format: inFormat) { buf, _ in
            if counter.first() { Diag.log("first mic buffer: \(buf.frameLength) frames") }
            let samples = Self.convert(buf, converter, out)
            counter.tick(frames: Int(buf.frameLength), converted: samples?.count ?? -1, peak: samples.map { $0.reduce(0) { max($0, abs($1)) } } ?? 0)
            if let samples { cont.yield(samples) }
        }
    }

    /// iOS stopped the engine to reconfigure it: reconnect the microphone and start again.
    /// While another app holds the audio (an interruption), starting fails with '!pri' until it lets go: the
    /// watchdog keeps trying each second, and only 30 s of failures end the conversation.
    private var restartFailures = 0
    private func restartAfterChange() {
        guard frames != nil else { return }  // the conversation has ended
        do {
            try? AVAudioSession.sharedInstance().setActive(true)
            try installMicTap()
            engine.prepare()
            try engine.start()
            restartFailures = 0
            Diag.log("engine restarted after a configuration change, running \(engine.isRunning)")
        } catch {
            restartFailures += 1
            if restartFailures == 1 || restartFailures % 10 == 0 { Diag.log("restart failed (\(restartFailures)): \(error)") }
            guard restartFailures >= 30 else { return }
            phase = .failed("The microphone stopped: \(error.localizedDescription)")
        }
    }

    private func startPipeline() {
        guard let input, let asr = VoiceModels.shared.asr, let st = VoiceModels.shared.smartTurn else {
            Diag.log("pipeline not started: input \(input != nil) asr \(VoiceModels.shared.asr != nil) smartTurn \(VoiceModels.shared.smartTurn != nil)")
            phase = .failed("Speech recognition isn't ready. Close and try again.")
            return
        }
        pipeline = Task { [weak self] in
            let vad: SileroVad
            do { vad = try SileroVad() } catch { self?.phase = .failed("Voice detection failed to load"); return }
            await asr.reset()
            // Apple's partial words arrive late on the phone (1.5 to 13 s after speech began, 2026-12-05) and then
            // stall while the person talks on, so its words count as stale later, and a barge-in waits longer for
            // words. The values are set from those conversations, not measured.
            let apple = VoiceModels.shared.asrEngine == .apple
            // A soft end at Smart Turn 0.3 or more starts a draft of the answer (startDraft); 0.5 only marked the phase.
            let rules = Rules(softProb: 0.3, staleMs: apple ? 5000 : 3000)
            let bargeInWait: TimeInterval = apple ? 4 : 1.5
            var policy = TurnPolicy(rules)
            var pending: [Float] = [], chunk: [Float] = [], ring: [Float] = []
            var text = "", speechRun = 0, overRun = 0, runPeak: Float = 0
            var tail: [Float] = [], wasSpeaking = false, tentative: Date?, echoLogged = false
            // For comparing engines in real conversations: when speech began, when the first words showed, when the
            // words last changed.
            let engine = VoiceModels.shared.asrEngine?.rawValue ?? "?"
            var speechBegan: Date?, firstWordsLogged = false, lastText = "", textChanged = Date()
            // While paused on a possible barge-in: when a voice was last heard, and how many voiced frames.
            var pausedVoiceAt = Date(), pausedVoiced = 0
            for await samples in input {
                guard let self else { return }
                pending += samples
                while pending.count >= 512 {
                    let frame = Array(pending.prefix(512))
                    pending.removeFirst(512)
                    let audio = self.muted ? [Float](repeating: 0, count: 512) : frame
                    self.recorder?.mic(audio)
                    let speech = !self.muted && ((try? vad.probability(audio[...])) ?? 0) >= 0.5
                    speechRun = speech ? speechRun + 1 : 0
                    if self.phase == .listening || self.phase == .hearing { self.level = min(1, Self.rms(audio) * 12) }
                    // While Ellie talks, the recognizer and the turn policy are off: her echo is transcribed as
                    // words, and she would answer herself. Only a barge-in hands the floor back. Her voice leaks
                    // through the loudspeaker past echo cancellation as loud as a person's, so a barge-in needs
                    // ~320 ms of speech louder than 2.5x her playback; a brief dip doesn't reset the count.
                    if self.phase == .speaking {
                        if tentative == nil { echoLogged = false }
                        if !wasSpeaking {
                            // Words heard while she was thinking (a filler's echo, the room) don't carry over.
                            policy = TurnPolicy(rules)
                            await asr.reset()
                            text = ""
                            chunk.removeAll(keepingCapacity: true)
                            ring.removeAll(keepingCapacity: true)
                            tentative = nil
                        }
                        if let since = tentative {
                            // Ellie is paused on a possible barge-in: only words make it real. Her echo is gone
                            // while she is paused, so the recognizer hears just the room.
                            ring += audio
                            chunk += audio
                            if speech { pausedVoiceAt = Date(); pausedVoiced += 1 }
                            if chunk.count >= 2560 {
                                await asr.process(chunk)
                                chunk.removeAll(keepingCapacity: true)
                                text = await asr.partial()
                            }
                            // Her own last words can still be in the recognizer when she pauses: in the 17:54 call
                            // "moment" (from her "One moment.") cut off the answer it was waiting for.
                            if !text.trimmingCharacters(in: .whitespaces).isEmpty, self.onlyHerWords(text) {
                                if !echoLogged { Diag.log("barge-in words are her own (\(text.count) characters): waiting"); echoLogged = true }
                            } else if !text.trimmingCharacters(in: .whitespaces).isEmpty {
                                Diag.log("barge-in confirmed by words after \(Int(Date().timeIntervalSince(since) * 1000)) ms")
                                tentative = nil
                                wasSpeaking = false
                                self.personSpoke()
                                if speech { self.lastVoiced = Date() }
                            } else if Date().timeIntervalSince(since) > bargeInWait, pausedVoiced >= 25 {
                                // About 0.8 s of voice while she is paused (her echo is gone): a person is talking
                                // and the recognizer is behind. Resuming would talk over them.
                                Diag.log("barge-in confirmed by voice (\(pausedVoiced) frames) after \(Int(Date().timeIntervalSince(since) * 1000)) ms")
                                tentative = nil
                                wasSpeaking = false
                                self.personSpoke()
                                self.lastVoiced = pausedVoiceAt
                            } else if Date().timeIntervalSince(since) > bargeInWait, Date().timeIntervalSince(pausedVoiceAt) > 0.6 {
                                Diag.log("barge-in dropped: no words, \(pausedVoiced) voiced frames; resuming")
                                tentative = nil
                                self.player.play()
                                await asr.reset()
                                text = ""
                                chunk.removeAll(keepingCapacity: true)
                                ring.removeAll(keepingCapacity: true)
                            }
                            continue
                        }
                        tail += audio
                        if tail.count > 10 * 512 { tail.removeFirst(tail.count - 10 * 512) }
                        let floor = max(0.12, self.echoRms * 2.5)
                        let peak = audio.reduce(0) { max($0, abs($1)) }
                        overRun = speech && peak > floor ? overRun + 1 : max(0, overRun - 1)
                        if overRun == 10 {
                            Diag.log(String(format: "barge-in? peak %.3f over floor %.3f; pausing for words", peak, floor))
                            // Pause, not stop: a cough or a door would otherwise cut her off. The turn starts fresh
                            // from the last ~320 ms that won the barge-in, nothing from before it.
                            self.player.pause()
                            tentative = Date()
                            pausedVoiceAt = Date()
                            pausedVoiced = 0
                            policy = TurnPolicy(rules)
                            await asr.reset()
                            text = ""
                            ring = tail
                            chunk = tail
                            tail.removeAll(keepingCapacity: true)
                            overRun = 0
                        }
                        wasSpeaking = true
                        continue
                    }
                    if wasSpeaking {
                        // Ellie finished on her own: start the next turn clean.
                        wasSpeaking = false
                        overRun = 0
                        tentative = nil
                        tail.removeAll(keepingCapacity: true)
                    }
                    ring += audio
                    if ring.count > 2 * SmartTurn.samples { ring.removeFirst(ring.count - SmartTurn.samples) }
                    chunk += audio
                    if chunk.count >= 2560 {
                        await asr.process(chunk)
                        chunk.removeAll(keepingCapacity: true)
                        text = await asr.partial()
                        if !text.isEmpty { self.partial = text }
                        if text != lastText { lastText = text; textChanged = Date() }
                        if !firstWordsLogged, !text.trimmingCharacters(in: .whitespaces).isEmpty, let b = speechBegan {
                            firstWordsLogged = true
                            Diag.log("asr \(engine): first words \(Int(Date().timeIntervalSince(b) * 1000)) ms after speech began")
                        }
                    }
                    // While Ellie thinks, voice activity alone is not enough: room voices would withdraw the
                    // question. The recognizer must have new words, said close to the phone, and louder than a
                    // thinking sound's echo if one is playing.
                    runPeak = speech ? max(runPeak, audio.reduce(0) { max($0, abs($1)) }) : 0
                    let reviseFloor = self.queuedBuffers > 0 ? max(0.15, self.echoRms * 2.5) : 0.15
                    if self.phase == .thinking, !text.trimmingCharacters(in: .whitespaces).isEmpty, runPeak >= reviseFloor {
                        Diag.log(String(format: "revising: new words (%d characters) at peak %.3f, floor %.3f", text.count, runPeak, reviseFloor))
                        self.personSpoke()
                    }
                    if speech { self.lastVoiced = Date(); if speechBegan == nil { speechBegan = Date() } }
                    if self.phase == .listening && speechRun >= 6 { self.phase = .hearing }  // ~200 ms: a click is not a voice
                    let prob = policy.wantsCheck && !speech ? try? st.probability(ring[...]) : nil
                    let words = [self.pendingText, text].filter { !$0.isEmpty }.joined(separator: " ")
                    let event = policy.frame(speech: speech, ms: 32, prob: prob, transcript: text)
                    if let e = event, e.phase == .softEnd, !hanging(text), !text.trimmingCharacters(in: .whitespaces).isEmpty {
                        self.startDraft(words, why: "\(e.reason), \(e.silenceMs) ms of silence")
                    }
                    if let e = event, e.phase == .listening, e.reason.hasPrefix("resumed, soft") { self.dropDraft("they kept talking") }
                    if let e = event, e.phase == .hardEnd {
                        // Feed the last partial chunk before deciding the turn was empty.
                        if !chunk.isEmpty {
                            await asr.process(chunk)
                            chunk.removeAll(keepingCapacity: true)
                            text = await asr.partial()
                        }
                        // Apple's words lag: ask for its final words rather than drop a turn that had speech.
                        if apple, let began = speechBegan, self.lastVoiced.timeIntervalSince(began) >= 0.4 {
                            let waited = Date()
                            let final = await asr.finish(seconds: 2)
                            Diag.log("asr apple: final \(final.count) characters (partial \(text.count)) after \(Int(Date().timeIntervalSince(waited) * 1000)) ms")
                            if final.count >= text.count { text = final }
                        }
                        let words = [self.pendingText, text].filter { !$0.isEmpty }.joined(separator: " ")
                        let silence = Int(Date().timeIntervalSince(self.lastVoiced) * 1000)
                        if text != lastText { textChanged = Date() }
                        Diag.log("asr \(engine): words last changed \(Int(textChanged.timeIntervalSince(self.lastVoiced) * 1000)) ms after end of speech")
                        speechBegan = nil
                        firstWordsLogged = false
                        lastText = ""
                        Diag.log("hard end (\(e.reason)); end of speech \(silence) ms ago; transcript \(text.count) characters")
                        self.endReason = e.reason.hasPrefix("smart turn") ? "smart turn" : e.reason
                        // Words while she thinks or speaks that never counted as the person talking (personSpoke
                        // moves the phase to hearing) are her own voice through the speaker: in the 16:13 call her
                        // "Right." came back as "eight" and got a second reply.
                        if !text.trimmingCharacters(in: .whitespaces).isEmpty, self.phase == .thinking || self.phase == .speaking {
                            Diag.log("words while \(self.phase == .thinking ? "thinking" : "speaking") ignored (likely echo): \(text.count) characters")
                        } else if !text.trimmingCharacters(in: .whitespaces).isEmpty { self.awaitingFirstAudio = self.lastVoiced; self.awaitingAnswer = self.lastVoiced; self.endOfTurn(words) }
                        else { self.dropDraft("no words"); self.draftTried = false; if self.phase == .hearing { self.phase = .listening } }
                        policy = TurnPolicy(rules)
                        await asr.reset()
                        text = ""
                        ring.removeAll(keepingCapacity: true)
                    }
                }
            }
        }
    }

    /// The person started talking: stop Ellie mid-sentence, or withdraw the turn she is still thinking about.
    private func personSpoke() {
        switch phase {
        case .speaking:
            let said = playedSoFar()
            heardBeforeCut = said
            request?.cancel()  // the rest of a streamed reply is not wanted
            stopSpeaking()
            if let id = speakingCaption, let i = captions.firstIndex(where: { $0.id == id }) {
                captions[i].text = said.isEmpty ? "[interrupted before speaking]" : said + " [interrupted]"
                recorder?.event("interrupted", captions[i].text)
            }
            speakingCaption = nil
            pendingText = ""
            phase = .hearing
            haptic(.light)
        case .thinking:
            request?.cancel()  // the next end of turn sends the earlier words plus the new ones
            if captions.last?.fromEllie == true { captions.removeLast() }  // a reply that had started streaming
            stopSpeaking()     // a filler or an opener may be playing
            openerSaid = nil
            phase = .hearing
        default:
            break
        }
    }

    private func stopSpeaking() {
        openerMaking?.cancel()
        openerMaking = nil
        speech?.cancel()
        sentencesIn?.finish()
        sentencesIn = nil
        // Only what actually played goes into the recording.
        if let now = playerTime(), let head = scheduled.first, let at = head.recordAt {
            let n = Int(min(max(0, now - head.start), Int64(head.samples.count)))
            if n > 0 { recorder?.ellie(Array(head.samples.prefix(n)), at: at) }
        }
        player.stop()
        queuedBuffers = 0
        scheduled = []
        scheduledEnd = 0
        echoRms = 0
    }

    /// Debugging from the Mac (--echo-test): Ellie speaks a ~10 s reply five times with nobody talking, and the log
    /// says whether each finished or was cut off by her own echo.
    private func echoTest() {
        let reply = "Here is a longer answer, so you can hear how it flows. The river starts high in the hills, where snow melts in spring. It runs past small towns and old stone bridges. By summer it is wide and slow, and people swim in it on warm evenings. That is the whole story."
        Task { [weak self] in
            try? await Task.sleep(for: .seconds(2))
            for i in 1...5 {
                guard let self, self.frames != nil else { return }
                self.captions.append(Caption(fromEllie: true, text: reply))
                let t = Date()
                self.say(reply)
                while self.phase == .speaking || self.phase == .thinking { try? await Task.sleep(for: .milliseconds(100)) }
                let full = self.captions.last?.text == reply
                Diag.log("echo test \(i): \(full ? "finished" : "interrupted") after \(Int(Date().timeIntervalSince(t) * 1000)) ms")
                try? await Task.sleep(for: .seconds(2))
            }
        }
    }

    private func playerTime() -> Int64? {
        guard let t = player.lastRenderTime, let p = player.playerTime(forNodeTime: t) else { return nil }
        return p.sampleTime
    }

    /// The reply as far as the person heard it: finished sentences, plus the words of the current one in proportion.
    private func playedSoFar() -> String {
        var parts = heard
        if let now = playerTime(), let head = scheduled.first, !head.text.isEmpty, now > head.start {
            let frac = Double(now - head.start) / Double(head.samples.count)
            let words = head.text.split(separator: " ")
            let k = Int((frac * Double(words.count)).rounded(.down))
            if k > 0 { parts.append(words.prefix(k).joined(separator: " ")) }
        }
        return parts.joined(separator: " ")
    }

    // MARK: Ellie

    private func endOfTurn(_ words: String) {
        let revising = !pendingText.isEmpty
        haptic(.soft)
        partial = ""
        if !pendingText.isEmpty, let i = captions.lastIndex(where: { !$0.fromEllie }) { captions[i].text = words }
        else { captions.append(Caption(fromEllie: false, text: words)) }
        if pendingText.isEmpty { recorder?.event("person", words) } else { recorder?.revise("person", words) }
        pendingText = words
        phase = .thinking
        turnCount += 1
        let requestId = "ios-\(Int(started.timeIntervalSince1970))-\(turnCount)"
        let asked = Date()
        let history = Array(captions.dropLast()).filter { !$0.failed }  // the last caption is this turn's own words
        // With LFM as the voice, it says the backend's short answers. It never answers from the person's audio: told
        // only to acknowledge, it answered anyway in 10 of 10 tries on the Mac, sometimes wrongly ("I can't send
        // reminders"). The thinking sounds stay as the acknowledgement.
        let lfm = settings.voice == "lfm" ? VoiceModels.shared.lfm : nil
        let heard = heardBeforeCut
        heardBeforeCut = nil
        draftTried = false
        // Small talk, the whole turn of it: a saved reply at once, and the Pi only records the turn.
        if lfm == nil, !revising, let kind = SavedReplies.kind(of: words) {
            dropDraft("saved reply")
            savedReply(kind, words: words, heardBefore: heard, requestId: requestId)
            return
        }        // The moment the turn ends (Kokoro voice only): the first words of the answer when the kind of turn has an
        // opener ready, else a short "yeah" to a statement or "hmm" to a question.
        // A revised turn (they spoke again while she thought) already had its opener: a second one in a row, with no
        // answer between, is what the 15:58 call sounded like.
        let kind = lfm == nil && !revising ? Openers.kind(of: words) : nil
        var opener = kind.flatMap { VoiceModels.shared.takeOpener($0) }
        // None ready (still being made, or making failed): pick one now and let the voice say it. That takes a few
        // hundred milliseconds, and the answer queues behind it.
        let spokenNow = opener == nil ? kind.map { k in draft?.opener ?? Openers.pick(k) } : nil
        if let t = spokenNow { opener = (t, []) }
        let backchannel = lfm == nil && opener == nil ? Backchannel.pick(for: words, using: &rng) : nil
        var openerCaption: UUID?
        openerSaid = opener?.text
        answerOpener = opener?.text  // before the opener plays, so the logs tell it from the answer
        draftNote = (turnCount % 2 == 1) ? "draft on, none fired" : "draft off"
        if let t = spokenNow {
            Diag.log("opener (\(kind!.rawValue), made now) for the turn ending \(Int(Date().timeIntervalSince(lastVoiced) * 1000)) ms ago")
            let c = Caption(fromEllie: true, text: t)
            openerCaption = c.id
            captions.append(c)
            openerMaking = Task { [weak self] in
                guard let tts = await VoiceModels.shared.voice(), let samples = try? await VoiceModels.opener(t, tts) else { return }
                guard let self, !Task.isCancelled else { return }
                self.play(samples, text: t)
                self.openerMaking = nil
                self.bridge(after: Double(samples.count) / 24_000)
            }
        } else if let opener {
            Diag.log("opener (\(kind!.rawValue), \(opener.text.split(separator: " ").count) words) \(Int(Date().timeIntervalSince(lastVoiced) * 1000)) ms after end of speech")
            let c = Caption(fromEllie: true, text: opener.text)
            openerCaption = c.id
            captions.append(c)
            play(opener.samples, text: opener.text)
            bridge(after: Double(opener.samples.count) / 24_000)
        } else if let b = backchannel, let s = VoiceModels.shared.fillers[b] {
            Diag.log("backchannel \(Int(Date().timeIntervalSince(lastVoiced) * 1000)) ms after end of speech")
            play(s)
        }
        // A draft started while they finished goes with the turn when it was made from the same words, opener and
        // interruption note; the Pi checks its own context too. Case and punctuation from the recognizer don't count.
        var askText = words, draftId: String?
        if let d = draft {
            draft = nil
            if Self.plain(d.words) == Self.plain(words), d.opener == opener?.text, d.heard == heard {
                draftId = d.id
                askText = d.words
                draftNote = "draft sent"
            } else {
                d.task.cancel()
                draftNote = Self.plain(d.words) != Self.plain(words) ? "draft unused, words changed" : "draft unused, opener or note changed"
            }
            Diag.log("\(d.id): \(draftNote)")
        }
        Self.requestTimes.append(Date())
        let ellieSentences = settings.mode == "ellie"
        request = Task { [weak self] in
            // A thinking sound only if the answer is slow, and not every time (Kokoro voice only).
            let filler = Task { [weak self] in
                try? await Task.sleep(for: .milliseconds(backchannel == nil ? 300 : 1800))
                guard let self, !Task.isCancelled, self.phase == .thinking, openerCaption == nil else { return }
                if let f = self.picker.pick(answerReadyMs: nil, using: &self.rng), let s = VoiceModels.shared.fillers[f] { self.play(s) }
            }
            defer { filler.cancel() }
            guard let settings = self?.settings else { return }
            do {
                Diag.log("asking \(requestId) (\(words.count) characters)")
                // The reply is spoken as it streams in: each finished sentence goes to the voice at once.
                var buffer = "", caption: UUID?, streamed: [String] = []
                let reply = try await Ellie.ask(settings: settings, requestId: requestId, text: askText, history: history, heard: heard, opener: opener?.text, draftId: draftId, onStatus: { [weak self] status in
                    // Ellie's tools started: say so, in her words, while they run. It names what started, never a result.
                    guard let self, !Task.isCancelled, self.phase == .thinking || self.phase == .speaking else { return }
                    Diag.log("status \(requestId) after \(Int(Date().timeIntervalSince(asked) * 1000)) ms")
                    self.captions.append(Caption(fromEllie: true, text: status))
                    self.speakStreamed(status)
                }) { [weak self] delta in
                    guard let self, !Task.isCancelled, self.phase == .thinking || self.phase == .speaking else { return }
                    if caption == nil {
                        Diag.log("first words after \(Int(Date().timeIntervalSince(asked) * 1000)) ms")
                        let c = Caption(fromEllie: true, text: "")
                        caption = c.id
                        self.captions.append(c)
                    }
                    if ellieSentences { streamed.append(delta) }
                    if let i = self.captions.firstIndex(where: { $0.id == caption }), self.phase != .speaking || self.speakingCaption == caption {
                        self.captions[i].text = ellieSentences ? streamed.joined(separator: " ") : self.captions[i].text + delta
                    }
                    guard lfm == nil else { return }  // with LFM, the whole answer decides who says it
                    // Ellie mode sends whole sentences of her first step, checked on the Pi: each is said at once.
                    if ellieSentences { self.speakStreamed(delta); return }
                    buffer += delta
                    let (done, rest) = Self.completeSentences(buffer)
                    buffer = rest
                    for s in done { self.speakStreamed(s) }
                }
                guard let self, !Task.isCancelled else { return }
                self.recorder?.event("ellie", opener.map { "\($0.text) \(reply)" } ?? reply, ms: Date().timeIntervalSince(asked) * 1000)
                Diag.log("reply \(requestId) after \(Int(Date().timeIntervalSince(asked) * 1000)) ms")
                self.pendingText = ""
                if let i = self.captions.firstIndex(where: { $0.id == caption }) { self.captions[i].text = reply }
                else if let o = opener, let i = self.captions.firstIndex(where: { $0.id == openerCaption }) { self.captions[i].text = "\(o.text) \(reply)" }
                else { self.captions.append(Caption(fromEllie: true, text: reply)) }
                if let lfm {
                    // Short answers: LFM says them, after its acknowledgement (the relay was tested on short
                    // results only). Longer ones: Kokoro reads the exact text.
                    let short = reply.count <= 240 && Self.sentences(reply).count <= 2
                    Diag.log("turn: voice lfm; backend result \(short ? "relayed by lfm" : "read by kokoro") (\(reply.count) characters); notes \(self.notes.notes.count) characters")
                    if short { self.relay(reply, lfm: lfm, asked: asked) } else { self.say(reply) }
                    self.updateNotes(user: words, reply: reply, lfm: lfm)
                } else if caption == nil { self.say(reply) }
                else if ellieSentences {
                    // The reply is the whole answer: say only what the streamed sentences did not.
                    let (rest, matched) = Self.remainder(of: reply, after: streamed.joined(separator: " "))
                    if !matched { Diag.log("reply \(requestId) differs from its \(streamed.count) streamed sentences") }
                    if !rest.isEmpty { self.speakStreamed(rest) }
                    self.sentencesIn?.finish()
                    self.sentencesIn = nil
                } else {
                    if !buffer.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { self.speakStreamed(buffer) }
                    self.sentencesIn?.finish()
                    self.sentencesIn = nil
                }
            } catch {
                guard let self, !Task.isCancelled, !(error is CancellationError), (error as? URLError)?.code != .cancelled else { return }
                Diag.log("ask failed: \(error)")
                if let d = (error as? EllieError)?.detail, d.contains("429") || d.localizedCaseInsensitiveContains("rate limit") {
                    self.draftsOffUntil = Date().addingTimeInterval(300)
                    Diag.log("drafts paused for 5 minutes after a rate limit")
                }
                let message = (error as? EllieError)?.spoken ?? "I couldn't reach Ellie. \(error.localizedDescription)"
                let detail = (error as? EllieError)?.detail
                self.recorder?.event("failed", detail.map { "\(message) (\($0))" } ?? message)
                self.pendingText = ""
                self.captions.append(Caption(fromEllie: true, text: detail.map { "\(message)\n\($0)" } ?? message, failed: true))
                self.haptic(.heavy)
                self.openerSaid = nil  // a failure cuts the opener off rather than finishing its sentence
                self.say(message)  // the real failure, in Kokoro's exact words, never LFM's paraphrase
            }
        }
    }

    /// After an opener, if the answer has not started when it ends: a longer thinking phrase right away ("let me
    /// see"), then a slow "hmm" or "umm" every 1.5 s after each one ends (three in all), so the opener never hangs as half a
    /// sentence. srijan: an opener that runs into the answer is fine; one that stops early is weird. In the 16:13
    /// call the old 2.5 s spacing left 2.4 s holes.
    private func bridge(after seconds: Double) {
        let turn = turnCount
        Task { [weak self] in
            try? await Task.sleep(for: .seconds(max(0, seconds + 0.25)))
            for i in 0..<3 {
                guard let self, self.turnCount == turn, self.phase == .thinking else { return }
                let f = i == 0 ? Bridges.phrases.randomElement()! : ["hmm", "umm"].randomElement()!
                guard let s = VoiceModels.shared.fillers[f] else { return }
                Diag.log("bridge \(i + 1) after the opener (\(f))")
                self.play(s)
                try? await Task.sleep(for: .seconds(Double(s.count) / 24_000 + 1.5))
            }
        }
    }

    /// A saved reply for small talk, said at once (synthesized ahead when one is ready). In Ellie mode the Pi
    /// records the turn, so her history matches what was said.
    private func savedReply(_ kind: SavedReplies.Kind, words: String, heardBefore: String?, requestId: String) {
        let ready = VoiceModels.shared.takeSaved(kind)
        let reply = ready?.text ?? SavedReplies.pick(kind)
        Diag.log("saved reply (\(kind.rawValue), \(ready == nil ? "made now" : "ready")) \(Int(Date().timeIntervalSince(lastVoiced) * 1000)) ms after end of speech")
        pendingText = ""
        answerOpener = nil
        draftNote = "saved reply"
        captions.append(Caption(fromEllie: true, text: reply))
        recorder?.event("ellie", reply, ms: 0)
        if let ready {
            stopSpeaking()
            phase = .speaking
            heard = []
            speakingCaption = captions.last?.id
            speech = Task {}
            play(ready.samples, text: reply)
        } else { say(reply) }
        guard settings.mode == "ellie" else { return }
        Self.requestTimes.append(Date())
        let settings = settings
        Task {
            do { try await Ellie.record(settings: settings, requestId: requestId, text: words, heard: heardBefore, reply: reply); Diag.log("saved reply \(requestId) recorded") }
            catch { Diag.log("saved reply \(requestId) not recorded: \(error)") }
        }
    }

    /// Starts a draft of the answer at a soft end (Smart Turn at 0.3 or more, no hanging word), while the turn may
    /// still go on. The draft is only text on the Pi: nothing is said or saved from it.
    private func startDraft(_ words: String, why: String) {
        guard !draftTried, draft == nil, phase == .hearing, settings.mode == "ellie", settings.voice != "lfm" else { return }
        draftTried = true
        let turn = turnCount + 1
        guard turn % 2 == 1 else { Diag.log("draft off for turn \(turn) (every other turn)"); return }
        guard Date() >= draftsOffUntil else { Diag.log("draft off: paused after a rate limit"); return }
        guard Self.requestsLastMinute() < 12 else { Diag.log("draft off: 12 requests in the last minute"); return }
        guard SavedReplies.kind(of: words) == nil else { return }
        // The opener the turn will use must be known now: a draft is only reused for the same opener.
        let kind = Openers.kind(of: words)
        // None ready: pick it now, and the turn says the same one (made on the spot).
        let opener = kind.map { VoiceModels.shared.openers[$0]?.text ?? Openers.pick($0) }
        let id = "draft-\(Int(started.timeIntervalSince1970))-\(turn)"
        let heard = heardBeforeCut, settings = settings, fired = Date()
        Self.requestTimes.append(fired)
        let task = Task {
            do {
                let ok = try await Ellie.draft(settings: settings, draftId: id, text: words, heard: heard, opener: opener)
                Diag.log("\(id) \(ok ? "ready" : "declined") after \(Int(Date().timeIntervalSince(fired) * 1000)) ms")
            } catch {
                if error is CancellationError || (error as? URLError)?.code == .cancelled { return }
                Diag.log("\(id) failed: \(error)")
            }
        }
        draft = Draft(id: id, words: words, opener: opener, heard: heard, task: task)
        Diag.log("\(id) fired (\(why))")
    }

    private func dropDraft(_ why: String) {
        guard let d = draft else { return }
        d.task.cancel()
        draft = nil
        Diag.log("\(d.id) dropped (\(why))")
    }

    /// Words only, for comparing what the recognizer said at two moments.
    nonisolated static func plain(_ s: String) -> String {
        s.lowercased().split { !($0.isLetter || $0.isNumber || $0 == "'") }.joined(separator: " ")
    }

    /// The part of `reply` after the words already said, and whether all of them were its start.
    nonisolated static func remainder(of reply: String, after said: String) -> (String, Bool) {
        let want = plain(said).split(separator: " ")
        var i = 0, end = reply.startIndex
        for m in reply.matches(of: /[\p{L}\p{N}']+/) {
            guard i < want.count, reply[m.range].lowercased() == want[i] else { break }
            i += 1
            end = m.range.upperBound
        }
        let rest = reply[end...].drop { $0.isWhitespace || $0.isPunctuation }
        return (String(rest), i == want.count)
    }

    // MARK: LFM

    /// LFM says the backend's short answer, from a fresh context (first audio 0.48 s on the M1, one try).
    private func relay(_ reply: String, lfm: LFMVoice, asked: Date) {
        let rate = lfm.sampleRate
        stopSpeaking()  // a thinking sound gives way
        phase = .speaking
        heard = []
        speakingCaption = captions.last(where: { $0.fromEllie })?.id
        let sent = Date()
        speech = Task { [weak self] in
            let (chunks, cont) = AsyncStream.makeStream(of: [Float].self, bufferingPolicy: .unbounded)
            let system = LFMVoice.interleaved + "\n\nResult from the assistant's tools: \(reply) Tell the user this now, briefly."
            let gen = Task.detached { _ = try? await lfm.turn(system: system, reset: true, maxTokens: 300, onAudio: { cont.yield($0) }); cont.finish() }
            var first = true
            await withTaskCancellationHandler {
                for await c in chunks {
                    guard let self, !Task.isCancelled else { return }
                    if first {
                        first = false
                        Diag.log("lfm first audio \(Int(Date().timeIntervalSince(sent) * 1000)) ms after the result arrived")
                    }
                    self.play(Self.to24k(c, from: rate), text: "")
                }
            } onCancel: { gen.cancel() }
        }
        Task { [weak self] in
            await self?.speech?.value
            self?.finishIfDone()
        }
    }

    private func updateNotes(user: String, reply: String, lfm: LFMVoice) {
        let writer = NotesKeeper.writer(lfm: lfm)
        if writer == nil, NoteWriterKind.chosen != .off { Diag.log("notes: \(NoteWriterKind.chosen.rawValue) writer not available") }
        // LFM as the writer shares the runner: wait until it has finished speaking.
        let speaking = speech
        Task { [weak self] in
            if NoteWriterKind.chosen == .lfm { await speaking?.value }
            self?.notes.update(user: user, reply: reply, writer: writer)
        }
    }

    nonisolated static func to24k(_ s: [Float], from rate: Int) -> [Float] {
        guard rate != 24_000, rate > 0, s.count > 1 else { return s }
        let n = Int(Double(s.count) * 24_000 / Double(rate))
        return (0..<n).map { i in
            let x = Double(i) * Double(rate) / 24_000
            let j = min(Int(x), s.count - 2)
            let f = Float(x - Double(j))
            return s[j] * (1 - f) + s[j + 1] * f
        }
    }

    private func say(_ text: String) {
        for s in Self.sentences(Self.speakable(text)) { speakStreamed(s) }
        sentencesIn?.finish()
        sentencesIn = nil
    }

    /// Adds a sentence to the reply being spoken, starting to speak if this is its first.
    private func speakStreamed(_ sentence: String) {
        if sentencesIn == nil { startSpeaking() }
        for s in Self.sentences(Self.speakable(sentence)) where !Self.onlyFiller(s) { for c in Self.clauses(s) { sentencesIn?.yield(c) } }
    }

    private func startSpeaking() {
        let opener = openerSaid
        openerSaid = nil
        if opener == nil { stopSpeaking() }  // a filler that is still playing gives way to the answer
        else { speech?.cancel(); sentencesIn?.finish(); sentencesIn = nil }  // the opener plays on; the answer follows it
        let (stream, cont) = AsyncStream.makeStream(of: String.self, bufferingPolicy: .unbounded)
        sentencesIn = cont
        phase = .speaking
        // An opener that already finished playing counts as heard; one still playing is added when it ends.
        heard = opener.map { o in scheduled.contains { $0.text == o } || openerMaking != nil ? [] : [o] } ?? []
        speakingCaption = captions.last(where: { $0.fromEllie })?.id
        speech = Task { [weak self] in
            // The voice may still be loading on the first turn.
            guard let tts = await VoiceModels.shared.voice() else { return }
            let opening = self?.openerMaking
            var after = opener  // the first sentence carries on from the opener
            for await sentence in stream {
                guard !Task.isCancelled else { return }
                let samples: [Float]
                if let o = after, let s = try? await VoiceModels.continuation(of: o, sentence, tts) { samples = s }
                else if let r = try? await tts.synthesizeDetailed(text: sentence, voice: VoiceModels.voice) { samples = r.samples }
                else { continue }
                after = nil
                await opening?.value  // an opener made on the spot goes first
                guard let self, !Task.isCancelled else { return }
                self.play(samples, text: sentence)
            }
        }
        Task { [weak self] in
            await self?.speech?.value
            self?.finishIfDone()
        }
    }

    /// Splits streamed text into the sentences already finished and the start of the next one.
    nonisolated static func completeSentences(_ text: String) -> ([String], String) {
        guard let r = text.range(of: #"(?s)^.*[.!?…](?=\s)"#, options: [.regularExpression]) else { return ([], text) }
        let done = String(text[r.lowerBound..<r.upperBound])
        return (sentences(done), String(text[r.upperBound...]))
    }

    private func play(_ samples: [Float], text: String = "") {
        guard !samples.isEmpty, let buf = AVAudioPCMBuffer(pcmFormat: playFormat, frameCapacity: AVAudioFrameCount(samples.count)) else { return }
        buf.frameLength = AVAudioFrameCount(samples.count)
        samples.withUnsafeBufferPointer { buf.floatChannelData![0].update(from: $0.baseAddress!, count: samples.count) }
        // Where this buffer will start on the player's clock, and on the recording's (16 kHz, mic timeline).
        let now = playerTime() ?? 0
        let start = max(scheduledEnd, now)
        scheduledEnd = start + Int64(samples.count)
        let recordAt = recorder.map { $0.micPosition + Int(Double(start - now) * 16 / 24) }
        let item = Scheduled(samples: samples, text: text, start: start, recordAt: recordAt)
        scheduled.append(item)
        queuedBuffers += 1
        let loud = min(1, Self.rms(samples) * 6)
        echoRms = max(echoRms, Self.rms(samples))
        player.scheduleBuffer(buf, completionCallbackType: .dataPlayedBack) { [weak self] _ in
            Task { @MainActor in
                guard let self, let i = self.scheduled.firstIndex(where: { $0.id == item.id }) else { return }
                // Played to the end: it goes into the recording and counts as heard.
                self.scheduled.remove(at: i)
                if let at = item.recordAt { self.recorder?.ellie(item.samples, at: at) }
                if !item.text.isEmpty { self.heard.append(item.text) }
                self.echoRms = self.scheduled.map { Self.rms($0.samples) }.max() ?? 0
                self.queuedBuffers = max(0, self.queuedBuffers - 1)
                self.finishIfDone()
            }
        }
        if let since = awaitingFirstAudio, !text.isEmpty {
            // Approximate: the buffer starts (start - now) samples from now.
            let lead = Double(start - now) / 24_000
            Diag.log("first reply audio \(Int((Date().timeIntervalSince(since) + lead) * 1000)) ms after the end of speech")
            awaitingFirstAudio = nil
        }
        if let since = awaitingAnswer, !text.isEmpty, text != answerOpener {
            let lead = Double(start - now) / 24_000
            Diag.log("answer audio \(Int((Date().timeIntervalSince(since) + lead) * 1000)) ms after the end of speech (\(endReason); \(draftNote))")
            awaitingAnswer = nil
        }
        if phase == .speaking { level = loud }
        if !player.isPlaying { player.play() }
    }

    /// Back to listening once the last sentence is synthesized and played.
    private func finishIfDone() {
        guard phase == .speaking, queuedBuffers == 0, let s = speech, !s.isCancelled else { return }
        Task { [weak self] in
            await s.value
            guard let self, self.phase == .speaking, self.queuedBuffers == 0 else { return }
            self.phase = self.muted ? .muted : .listening
            self.level = 0
            VoiceModels.shared.makeOpeners()
        }
    }

    // MARK: helpers

    private func haptic(_ s: UIImpactFeedbackGenerator.FeedbackStyle) { UIImpactFeedbackGenerator(style: s).impactOccurred() }

    nonisolated static func rms(_ x: [Float]) -> Float {
        guard !x.isEmpty else { return 0 }
        return (x.reduce(0) { $0 + $1 * $1 } / Float(x.count)).squareRoot()
    }

    /// Links, code and markdown are for reading, not saying.
    nonisolated static func speakable(_ text: String) -> String {
        text.replacingOccurrences(of: #"https?://\S+"#, with: "the link in WhatsApp", options: .regularExpression)
            .replacingOccurrences(of: #"[*_`#>]"#, with: "", options: .regularExpression)
            // Dots after a word split it into a sentence of its own, and Kokoro says a lone "Hmm..." as noise.
            .replacingOccurrences(of: #"\.{3}|…"#, with: ",", options: .regularExpression)
    }

    /// A sentence that is only thinking sounds ("Hmm.", "Um, uh."): the app says its own, and Kokoro turns these into
    /// noise ("Ah, shoot", "Huh?" in the 17:54 call). Never spoken.
    nonisolated static func onlyFiller(_ sentence: String) -> Bool {
        sentence.range(of: #"^[\s,.!?…-]*((h?m+|hm+|u+m+|u+h+|a+h+|e+r+m*)[\s,.!?…-]*)+$"#, options: [.regularExpression, .caseInsensitive]) != nil
    }

    /// Words that are all from what she is saying now: her echo, not the person.
    private func onlyHerWords(_ heard: String) -> Bool {
        var said = scheduled.map(\.text)
        if let last = captions.last(where: { $0.fromEllie }) { said.append(last.text) }
        let hers = Set(Self.plain(said.joined(separator: " ")).split(separator: " "))
        let words = Self.plain(heard).split(separator: " ")
        return !words.isEmpty && words.count <= 3 && words.allSatisfy(hers.contains)
    }

    /// A long sentence split at its commas, so the voice starts on the first clause while it makes the rest.
    nonisolated static func clauses(_ sentence: String) -> [String] {
        guard sentence.count > 70 else { return [sentence] }
        var out: [String] = [], rest = Substring(sentence)
        while rest.count > 70, let r = rest.dropFirst(20).range(of: #"[,;:] "#, options: .regularExpression), rest[r.upperBound...].count >= 20 {
            out.append(String(rest[..<r.upperBound]).trimmingCharacters(in: .whitespaces))
            rest = rest[r.upperBound...]
        }
        out.append(String(rest))
        return out
    }

    nonisolated static func sentences(_ text: String) -> [String] {
        var out: [String] = []
        text.enumerateSubstrings(in: text.startIndex..., options: .bySentences) { s, _, _, _ in
            if let s = s?.trimmingCharacters(in: .whitespacesAndNewlines), !s.isEmpty { out.append(s) }
        }
        return out.isEmpty ? [text] : out
    }
}


/// A small on-device log for debugging (Library/Caches/diag.log): formats, counts, phases and errors. Never audio
/// and never words.
enum Diag {
    private static let url = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0].appendingPathComponent("diag.log")
    private static let queue = DispatchQueue(label: "diag")
    static func log(_ line: String) {
        let stamp = Date().formatted(.iso8601.time(includingFractionalSeconds: true))
        queue.async {
            let data = Data("\(stamp) \(line)\n".utf8)
            if let h = try? FileHandle(forWritingTo: url) { h.seekToEndOfFile(); h.write(data); try? h.close() }
            else { try? data.write(to: url) }
        }
    }

    /// Tap callbacks, summarized every 2 seconds.
    final class Counter: @unchecked Sendable {
        private var buffers = 0, frames = 0, converted = 0, failed = 0, peak: Float = 0, last = Date()
        private let lock = NSLock()
        private var seen = false
        func first() -> Bool { lock.lock(); defer { lock.unlock() }; if seen { return false }; seen = true; return true }
        func tick(frames f: Int, converted c: Int, peak p: Float) {
            lock.lock(); defer { lock.unlock() }
            buffers += 1; frames += f; if c < 0 { failed += 1 } else { converted += c }; peak = max(peak, p)
            if Date().timeIntervalSince(last) >= 2 {
                Diag.log("mic: \(buffers) buffers, \(frames) frames in, \(converted) samples out, \(failed) failed conversions, peak \(String(format: "%.3f", peak))")
                buffers = 0; frames = 0; converted = 0; failed = 0; peak = 0; last = Date()
            }
        }
    }
}

/// What fills the wait after an opener: a longer thinking phrase first, then "hmm" and "umm".
enum Bridges {
    static let phrases = ["let me see,", "um, so,", "hmm, how do I put it,", "okay, so,"]
    static let all = phrases
}

/// What Ellie says the moment a turn ends: "yeah" to a statement, "hmm" to a question. The person asked for it so the
/// first sound comes sooner and the call sounds like one.
enum Backchannel {
    static let statement = ["yeah", "yes", "right"], question = ["hmm", "umm"]
    static let all = statement + question.filter { !FillerPicker.fillers.contains($0) }
    nonisolated static func isQuestion(_ words: String) -> Bool {
        let t = words.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if t.hasSuffix("?") { return true }
        // "okay what do you think..." is a question: lead-ins don't count (17:54 call: it got "Yes.").
        let lead: Set<String> = ["okay", "ok", "so", "and", "but", "hey", "um", "uh", "then", "alright", "well", "oh", "i", "said", "like", "yeah", "hi", "hello"]
        let first = t.split(whereSeparator: { !$0.isLetter && $0 != "'" }).map(String.init).first { !lead.contains($0) } ?? ""
        return ["what", "what's", "who", "who's", "where", "where's", "when", "why", "how", "how's", "which", "is", "are", "am",
                "do", "does", "did", "can", "could", "would", "will", "should", "shall", "may", "have", "has", "was", "were"].contains(first)
    }
    static func pick<G: RandomNumberGenerator>(for words: String, using rng: inout G) -> String? {
        (isQuestion(words) ? question : statement).randomElement(using: &rng)
    }
}
