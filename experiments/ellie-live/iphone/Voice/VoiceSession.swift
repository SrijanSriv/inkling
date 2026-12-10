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
    private var savedMaking = false
    /// One saved reply ready per fixed kind (SavedReplies.swift), so small talk is answered the moment a turn ends.
    private(set) var saved: [SavedReplies.Kind: (text: String, samples: [Float])] = [:]
    func takeSaved(_ kind: SavedReplies.Kind) -> (text: String, samples: [Float])? { saved.removeValue(forKey: kind) }

    /// Makes the missing saved replies. Called while Ellie listens, never while she answers: Kokoro does one thing
    /// at a time, and a reply's first sentence must not wait behind one for a later turn.
    func makeSaved() {
        guard !savedMaking, let tts else { return }
        let missing = SavedReplies.fixed.filter { saved[$0] == nil }
        guard !missing.isEmpty else { return }
        savedMaking = true
        Task {
            defer { savedMaking = false }
            for kind in missing {
                let text = SavedReplies.pick(kind)
                do { saved[kind] = (text, try await tts.synthesizeDetailed(text: text, voice: Self.voice).samples) }
                catch { Diag.log("saved reply for \(kind.rawValue) failed: \(error)") }
            }
            Diag.log("saved replies ready: \(saved.count) of \(SavedReplies.fixed.count)")
        }
    }
    static let voice = "af_heart"

    /// A short phrase ("Okaaay,", "let me think,") cut out of the middle of a longer sentence (`Openers.cut`), so it
    /// has no stray sound in front and ends unfinished. Silence around it is kept to 30 ms before and 20 ms after.
    static func phrase(_ text: String, _ tts: KokoroAneManager, speed: Float) async throws -> [Float] {
        let r = try await tts.synthesizeDetailed(text: Openers.lead + " " + text + Openers.carrier, voice: voice, speed: speed)
        let cut = Openers.cut(samples: r.samples, ids: r.inputIds, durations: r.predictedDurations, words: text.split(separator: " ").count)
        let first = cut.firstIndex { abs($0) > 0.01 } ?? 0
        let last = (cut.lastIndex { abs($0) > 0.01 } ?? cut.count - 1) + 1
        return Array(cut[max(0, first - 720)..<min(cut.count, last + 480)])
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
        let engine = AsrEngine.chosen == .apple && !AsrEngine.appleSupported ? AsrEngine.parakeet : AsrEngine.chosen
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
            } else if engine == .nano {
                asr = try await NanoTranscriber.load()  // the first time, downloads the model (about 500 MB)
            } else {
                let a = StreamingEouAsrManager(chunkSize: .ms160, eouDebounceMs: 1280)
                try await a.loadModels()
                let p = ParakeetTranscriber(a)
                asr = p
                // Apple's recognizer as a backup for turns Parakeet hears nothing in. Ready in the background, so
                // listening doesn't wait for it; until then (or before iOS 26) there is no backup.
                if #available(iOS 26, *), AsrEngine.appleSupported {
                    Task {
                        let b = AppleTranscriber(locale: Locale(identifier: "en-US"))
                        do { try await b.prepare(); p.backup = b; Diag.log("speech recognition: Apple backup ready") }
                        catch { Diag.log("speech recognition: no Apple backup: \(error.localizedDescription)") }
                    }
                }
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
        // FluidAudio after 0.18.5 adds a folded ANE generator (beta) whose seven length buckets each compile on first
        // use: 8 to 19 s of silence before a sentence of a new length (phone, 2026-12-08). The base chain is what the
        // app ran before, at 0.1 to 0.2 s per piece.
        let t = KokoroAneManager(version: .v3, foldedGenerator: false)
        try await t.initialize(preloadVoices: [Self.voice])
        // Fillers are the same audio every run: synthesize once, then read them from disk.
        let dir = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0].appendingPathComponent("fillers-v7-\(Self.voice)")
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        // The hums are recorded files: srijan picked them by ear (`Ack`), so they are played exactly as heard.
        for h in Ack.hums + [Ack.so] {
            guard let url = Bundle.main.url(forResource: h, withExtension: "f32"), let d = try? Data(contentsOf: url) else {
                Diag.log("hum \(h) missing from the app"); continue
            }
            fillers[h] = d.withUnsafeBytes { Array($0.bindMemory(to: Float.self)) }
        }
        for f in Backchannel.statement + Bridges.phrases {
            let file = dir.appendingPathComponent(String(f.unicodeScalars.filter(CharacterSet.alphanumerics.contains).map(Character.init)) + ".f32")
            if let d = try? Data(contentsOf: file), !d.isEmpty {
                fillers[f] = d.withUnsafeBytes { Array($0.bindMemory(to: Float.self)) }
            } else {
                // Said slower than the answer: at normal speed a "hmm" was 0.26 s of sound, "too hurried, too quick"
                // (srijan).
                let samples = try await Self.phrase(f, t, speed: f.contains(" ") ? 0.75 : 0.6)
                fillers[f] = samples
                try? samples.withUnsafeBufferPointer { Data(buffer: $0) }.write(to: file)
            }
        }
        tts = t
        makeSaved()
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
    /// Where the player stood when it paused for a possible barge-in. A paused player's clock stops answering, so
    /// without this the sentence she was partway through was missing from the recording and the caption.
    private var pausedAt: Int64?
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
    private var screen: ScreenRecording?
    private let notes = NotesKeeper()
    /// The hum (or waiting phrase) said for the turn being answered: the answer plays after it instead of cutting it off.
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
    private var awaitingAnswer: Date?        // end of the person's speech, until the answer's own first audio
    private var turnId = ""                   // the requestId of the turn being answered, on every stage line in diag.log
    private var draftNote = ""                // what happened to this turn's draft, for the logs
    private var started = Date()
    private var turnCount = 0
    private var voiceSpeed: Float = 1           // Kokoro's speed, following the person's speaking rate (matchedSpeed in Turn.swift)
    private var lastSynth = Date.distantPast  // the voice's last use: after a long idle it is warmed while the person talks
    private var endReason = ""                // how the turn being answered ended (smart turn, silence ceiling), for the logs

    /// A draft of Ellie's answer started while the person may still be finishing (docs/ellie-live/speculation-audit.md).
    /// One per turn, on every other turn so the logs compare with and without, within 12 requests a minute shared
    /// with real turns, and none for 5 minutes after a rate limit.
    private struct Draft { let id: String; let words: String; let heard: String?; let task: Task<Void, Never> }
    private var draft: Draft?
    private var firstPieceSent = false      // whether this reply's first piece went to the voice (firstPhrase)
    private var readAheadSent = ""          // the words last sent to be read ahead in this turn
    private var readAheadAt = Date.distantPast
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
        if settings.mode == "ellie" { let settings = settings; Task { await Ellie.warm(settings: settings) } }
        do {
            // Ask for the microphone before the long load, so the prompt appears straight away.
            let allowed = await AVAudioApplication.requestRecordPermission()
            Diag.log("--- voice mode opened; microphone allowed \(allowed), mode \(settings.mode)")
            guard allowed else {
                phase = .failed("Ellie can't hear you. Turn on the microphone for Ellie in the Settings app.")
                return
            }
            if settings.recordScreen, settings.saveConversations, settings.keepAudio { screen = ScreenRecording(); screen?.start() }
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
                    // A scripted eval call (--eval) ends 20 s after its last turn, so it saves without anyone tapping.
                    let limit = self.settings.silenceMinutes, quiet = Eval.on ? 20 : Double(limit * 60)
                    if limit > 0 || Eval.on, self.phase == .listening || self.phase == .muted, Date().timeIntervalSince(self.lastVoiced) > quiet {
                        Diag.log(Eval.on ? "eval: ended after 20 s of silence" : "ended after \(limit) min of silence")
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
        screen?.stop(into: recorder?.dir, audioStarted: recorder?.firstMicAt)
        screen = nil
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
            let nano = VoiceModels.shared.asrEngine == .nano  // words come from re-reads, so the last one is awaited at the end
            // A soft end at Smart Turn 0.3 or more starts a draft of the answer (startDraft); 0.5 only marked the phase.
            let rules = Rules(softProb: 0.3, staleMs: apple ? 5000 : 3000)
            let bargeInWait: TimeInterval = apple ? 4 : 1.5
            var pauses = PauseHistory()  // this person's mid-turn pauses, so the silence ceiling never cuts them short
            var policy = TurnPolicy(rules, floorMs: pauses.floor(rules))
            var bestProb: Float = 0  // Smart Turn's highest score in this turn's pauses, logged at its end
            var pending: [Float] = [], chunk: [Float] = [], ring: [Float] = []
            var text = "", speechRun = 0, overRun = 0, runPeak: Float = 0
            var tail: [Float] = [], wasSpeaking = false, tentative: Date?, echoLogged = false
            // For comparing engines in real conversations: when speech began, when the first words showed, when the
            // words last changed.
            let engine = VoiceModels.shared.asrEngine?.rawValue ?? "?"
            var speechBegan: Date?, firstWordsLogged = false, lastText = "", textChanged = Date()
            // While paused on a possible barge-in: when a voice was last heard, and how many voiced frames.
            var pausedVoiceAt = Date(), pausedVoiced = 0
            // Turns in a row with clear speech and no words: the recognizer has gone deaf.
            var deafTurns = 0
            // Audio while she thinks, and when she started speaking. If the person was still talking when she began,
            // a barge-in keeps those words: in the 2026-12-07 call "can tell me about" was said in the second before
            // she spoke, and the reset at her first word turned the turn into "some entrust sang person from".
            var sinceEnd: [Float] = [], speakStart = Date(), talkingAtStart = false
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
                            speakStart = Date()
                            talkingAtStart = speakStart.timeIntervalSince(self.lastVoiced) < 0.5
                            // Words heard while she was thinking (a filler's echo, the room) don't carry over, unless a
                            // barge-in soon shows the person was still talking (below).
                            policy = TurnPolicy(rules, floorMs: pauses.floor(rules))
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
                            // "No", "stop", "wait" can be her own words too, but with a voice still going while she is
                            // paused (her echo is gone) they are the person's: stop at once, not after the 1.5 s wait.
                            if startsWithStop(text), pausedVoiced >= 3 {
                                Diag.log("barge-in confirmed by a stop word after \(Int(Date().timeIntervalSince(since) * 1000)) ms")
                                tentative = nil
                                wasSpeaking = false
                                self.personSpoke()
                                if speech { self.lastVoiced = Date() }
                                // The turn policy never saw the voice while she was paused: without this a person who had
                                // finished by now was never heard to stop, and the turn waited for them to say it again
                                // (2026-12-10 call, 9 s twice).
                                _ = policy.frame(speech: true, ms: 32, transcript: text)
                                if speechBegan == nil { speechBegan = since.addingTimeInterval(-0.8) }
                                // Their voice while she was paused: without it the final read was skipped as too short and
                                // the turn kept its rough partial words.
                                self.lastVoiced = max(self.lastVoiced, pausedVoiceAt)
                            } else if !text.trimmingCharacters(in: .whitespaces).isEmpty, self.onlyHerWords(text) {
                                if !echoLogged { Diag.log("barge-in words are her own (\(text.count) characters): waiting"); echoLogged = true }
                            } else if !text.trimmingCharacters(in: .whitespaces).isEmpty {
                                Diag.log("barge-in confirmed by words after \(Int(Date().timeIntervalSince(since) * 1000)) ms")
                                tentative = nil
                                wasSpeaking = false
                                self.personSpoke()
                                if speech { self.lastVoiced = Date() }
                                // The turn policy never saw the voice while she was paused: without this a person who had
                                // finished by now was never heard to stop, and the turn waited for them to say it again
                                // (2026-12-10 call, 9 s twice).
                                _ = policy.frame(speech: true, ms: 32, transcript: text)
                                if speechBegan == nil { speechBegan = since.addingTimeInterval(-0.8) }
                                // Their voice while she was paused: without it the final read was skipped as too short and
                                // the turn kept its rough partial words.
                                self.lastVoiced = max(self.lastVoiced, pausedVoiceAt)
                            } else if Date().timeIntervalSince(since) > bargeInWait, pausedVoiced >= 25 {
                                // About 0.8 s of voice while she is paused (her echo is gone): a person is talking
                                // and the recognizer is behind. Resuming would talk over them.
                                Diag.log("barge-in confirmed by voice (\(pausedVoiced) frames) after \(Int(Date().timeIntervalSince(since) * 1000)) ms")
                                tentative = nil
                                wasSpeaking = false
                                self.personSpoke()
                                self.lastVoiced = pausedVoiceAt
                                _ = policy.frame(speech: true, ms: 32, transcript: text)
                                if speechBegan == nil { speechBegan = since.addingTimeInterval(-0.8) }
                                // Their voice while she was paused: without it the final read was skipped as too short and
                                // the turn kept its rough partial words.
                                self.lastVoiced = max(self.lastVoiced, pausedVoiceAt)
                            } else if Date().timeIntervalSince(since) > bargeInWait, Date().timeIntervalSince(pausedVoiceAt) > 0.6 {
                                Diag.log("barge-in dropped: no words, \(pausedVoiced) voiced frames; resuming")
                                tentative = nil
                                self.pausedAt = nil
                                self.player.play()
                                await asr.reset()
                                text = ""
                                chunk.removeAll(keepingCapacity: true)
                                ring.removeAll(keepingCapacity: true)
                            }
                            continue
                        }
                        // Kept for a barge-in: the ~320 ms that wins one starts after the person's first words, so a
                        // shorter tail lost them ("is it close to Indonesia" came out "close to inertia", 2026-12-10).
                        tail += audio
                        if tail.count > 24 * 512 { tail.removeFirst(tail.count - 24 * 512) }
                        let floor = max(0.12, self.echoRms * 2.5)
                        let peak = audio.reduce(0) { max($0, abs($1)) }
                        overRun = speech && peak > floor ? overRun + 1 : max(0, overRun - 1)
                        if overRun == 10 {
                            Diag.log(String(format: "barge-in? peak %.3f over floor %.3f; pausing for words", peak, floor))
                            // Pause, not stop: a cough or a door would otherwise cut her off. The turn starts fresh
                            // from the last ~320 ms that won the barge-in, nothing from before it.
                            self.pausedAt = self.playerTime() ?? 0
                            self.player.pause()
                            tentative = Date()
                            pausedVoiceAt = Date()
                            pausedVoiced = 0
                            policy = TurnPolicy(rules, floorMs: pauses.floor(rules))
                            await asr.reset()
                            text = ""
                            let carry = talkingAtStart && Date().timeIntervalSince(speakStart) < 1.5 ? Array(sinceEnd.suffix(2 * 16000)) : []
                            if !carry.isEmpty { Diag.log("barge-in keeps \(carry.count * 1000 / 16000) ms said before she spoke") }
                            ring = carry + tail
                            chunk = carry + tail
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
                    if self.phase == .thinking { sinceEnd += audio; if sinceEnd.count > 4 * 16000 { sinceEnd.removeFirst(sinceEnd.count - 4 * 16000) } }
                    if chunk.count >= 2560 {
                        await asr.process(chunk)
                        chunk.removeAll(keepingCapacity: true)
                        text = await asr.partial()
                        if !text.isEmpty { self.partial = text }
                        if text != lastText { lastText = text; textChanged = Date(); self.readAhead([self.pendingText, text].filter { !$0.isEmpty }.joined(separator: " ")) }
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
                    if self.phase == .listening && speechRun >= 6 { self.phase = .hearing; self.warmVoice() }  // ~200 ms: a click is not a voice
                    let prob = policy.wantsCheck && !speech ? try? st.probability(ring[...]) : nil
                    let words = [self.pendingText, text].filter { !$0.isEmpty }.joined(separator: " ")
                    let event = policy.frame(speech: speech, ms: 32, prob: prob, transcript: text)
                    if let p = prob { bestProb = max(bestProb, p) }
                    if let e = event, e.phase == .softEnd, !hanging(text) || weaklyHanging(text), !text.trimmingCharacters(in: .whitespaces).isEmpty {
                        self.startDraft(words, why: "\(e.reason), \(e.silenceMs) ms of silence")
                    }
                    if let e = event, e.phase == .listening {
                        pauses.resumed(after: e.silenceMs)
                        if e.silenceMs >= 300 { Diag.log("pause \(e.silenceMs) ms, then more words; ceiling floor now \(pauses.floor(rules)) ms") }
                    }
                    if let e = event, e.phase == .listening, e.reason.hasPrefix("resumed, soft") { self.dropDraft("they kept talking") }
                    if let e = event, e.phase == .hardEnd {
                        // Feed the last partial chunk before deciding the turn was empty.
                        if !chunk.isEmpty {
                            await asr.process(chunk)
                            chunk.removeAll(keepingCapacity: true)
                            text = await asr.partial()
                        }
                        // Apple's words lag: ask for its final words rather than drop a turn that had speech. Parakeet
                        // with no words asks its backup recognizer for the same audio.
                        let ownWords = text.split(separator: " ").count
                        if apple || nano || ownWords == 0, let began = speechBegan, self.lastVoiced.timeIntervalSince(began) >= 0.4 {
                            let waited = Date()
                            let final = await asr.finish(seconds: 2)
                            Diag.log("asr \(engine): final \(final.count) characters (partial \(text.count)) after \(Int(Date().timeIntervalSince(waited) * 1000)) ms")
                            if final.count >= text.count { text = final }
                        }
                        let words = [self.pendingText, text].filter { !$0.isEmpty }.joined(separator: " ")
                        let silence = Int(Date().timeIntervalSince(self.lastVoiced) * 1000)
                        if text != lastText { textChanged = Date() }
                        Diag.log("asr \(engine): words last changed \(Int(textChanged.timeIntervalSince(self.lastVoiced) * 1000)) ms after end of speech")
                        if let b = speechBegan {
                            let n = text.split(separator: " ").count
                            let secs = self.lastVoiced.timeIntervalSince(b)
                            // Counted on the recognizer's own words: a backup's words don't mean it hears again.
                            deafTurns = ownWords == 0 && secs >= 0.8 ? deafTurns + 1 : ownWords > 0 ? 0 : deafTurns
                            if deafTurns >= 2 {
                                let t = Date()
                                await asr.rebuild()
                                Diag.log("asr \(engine): \(deafTurns) turns of speech with no words; recognizer rebuilt in \(Int(Date().timeIntervalSince(t) * 1000)) ms")
                                deafTurns = 0
                            }
                            self.voiceSpeed = matchedSpeed(words: n, seconds: secs, previous: self.voiceSpeed)
                            Diag.log(String(format: "speaking rate %.1f words/s over %.1f s; voice speed %.2f", Double(n) / max(secs, 0.1), secs, self.voiceSpeed))
                        }
                        speechBegan = nil
                        firstWordsLogged = false
                        lastText = ""
                        Diag.log("hard end (\(e.reason)); end of speech \(silence) ms ago; transcript \(text.count) characters; smart turn best \(String(format: "%.2f", bestProb))\(hanging(text) ? ", hanging word" : "")")
                        bestProb = 0
                        self.endReason = e.reason.hasPrefix("smart turn") ? "smart turn" : e.reason.hasPrefix("silence ceiling ") ? "shorter ceiling" : e.reason
                        // Words while she thinks or speaks that never counted as the person talking (personSpoke
                        // moves the phase to hearing) are her own voice through the speaker: in the 16:13 call her
                        // "Right." came back as "eight" and got a second reply.
                        if !text.trimmingCharacters(in: .whitespaces).isEmpty, self.phase == .thinking || self.phase == .speaking {
                            Diag.log("words while \(self.phase == .thinking ? "thinking" : "speaking") ignored (likely echo): \(text.count) characters")
                        } else if !text.trimmingCharacters(in: .whitespaces).isEmpty { self.awaitingFirstAudio = self.lastVoiced; self.awaitingAnswer = self.lastVoiced; self.endOfTurn(words) }
                        else { self.dropDraft("no words"); self.draftTried = false; if self.phase == .hearing { self.phase = .listening } }
                        policy = TurnPolicy(rules, floorMs: pauses.floor(rules))
                        await asr.reset()
                        text = ""
                        ring.removeAll(keepingCapacity: true)
                        sinceEnd.removeAll(keepingCapacity: true)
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
            stopSpeaking()     // a hum or a waiting phrase may be playing
            openerSaid = nil
            phase = .hearing
        default:
            break
        }
    }

    private func stopSpeaking() {
        speech?.cancel()
        sentencesIn?.finish()
        sentencesIn = nil
        // Only what actually played goes into the recording.
        if let now = playerTime(), let head = scheduled.first, let at = head.recordAt {
            let n = Int(min(max(0, now - head.start), Int64(head.samples.count)))
            if n > 0 { recorder?.ellie(Array(head.samples.prefix(n)), at: at) }
        }
        player.stop()
        pausedAt = nil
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
        if let pausedAt { return pausedAt }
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
        readAheadSent = ""
        // Small talk, the whole turn of it: a saved reply at once, and the Pi only records the turn.
        if lfm == nil, !revising, let kind = SavedReplies.kind(of: words) {
            dropDraft("saved reply")
            savedReply(kind, words: words, heardBefore: heard, requestId: requestId)
            return
        }
        // The moment the turn ends (Kokoro voice only): a hum on a turn that gets a real answer, else
        // "yeah" to a statement. A revised turn (they spoke again while she thought) already had its own.
        let kind = lfm == nil && !revising ? Openers.kind(of: words) : nil
        let fillers = settings.startWithUm
        let hum = kind != nil && fillers && settings.sayUm ? Ack.next() : nil
        // With fillers switched off, nothing comes before the answer: no um, no "yeah", no "so", no waiting phrase.
        let ack = hum ?? (fillers && lfm == nil && !revising && kind == nil ? Backchannel.pick(for: words, using: &rng) : nil)
        openerSaid = hum  // the answer waits for the hum to finish instead of cutting it off
        draftNote = (turnCount % 2 == 1) ? "draft on, none fired" : "draft off"
        if let a = ack, let s = VoiceModels.shared.fillers[a] {
            Diag.log("\(kind == nil ? "backchannel" : a) \(Int(Date().timeIntervalSince(lastVoiced) * 1000)) ms after end of speech")
            play(s)
        }
        // A slow answer still gets its "so" at 1.8 s without the uhm before it.
        if lfm == nil, fillers { bridge(so: kind != nil) }
        // A draft started while they finished goes with the turn when it was made from the same words and
        // interruption note; the Pi checks its own context too. Case and punctuation from the recognizer don't count.
        var askText = words, draftId: String?
        if let d = draft {
            draft = nil
            if Self.plain(d.words) == Self.plain(words), d.heard == heard {
                draftId = d.id
                askText = d.words
                draftNote = "draft sent"
            } else {
                d.task.cancel()
                draftNote = Self.plain(d.words) != Self.plain(words) ? "draft unused, words changed" : "draft unused, note changed"
            }
            Diag.log("\(d.id): \(draftNote)")
        }
        Self.requestTimes.append(Date())
        let ellieSentences = settings.mode == "ellie"
        request = Task { [weak self] in
            guard let settings = self?.settings else { return }
            do {
                self?.turnId = requestId
                Diag.log("asking \(requestId) (\(words.count) characters)")
                // The reply is spoken as it streams in: each finished sentence goes to the voice at once.
                var buffer = "", caption: UUID?, streamed: [String] = []
                let reply = try await Ellie.ask(settings: settings, requestId: requestId, text: askText, history: history, heard: heard, opener: nil, draftId: draftId, onStatus: { [weak self] status in
                    // Ellie's tools started: say so, in her words, while they run. It names what started, never a result.
                    guard let self, !Task.isCancelled, self.phase == .thinking || self.phase == .speaking else { return }
                    Diag.log("status \(requestId) after \(Int(Date().timeIntervalSince(asked) * 1000)) ms")
                    self.captions.append(Caption(fromEllie: true, text: status))
                    self.speakStreamed(status)
                }) { [weak self] delta in
                    guard let self, !Task.isCancelled, self.phase == .thinking || self.phase == .speaking else { return }
                    if caption == nil {
                        Diag.log("first words \(requestId) after \(Int(Date().timeIntervalSince(asked) * 1000)) ms")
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
                self.recorder?.event("ellie", reply, ms: Date().timeIntervalSince(asked) * 1000)
                Diag.log("reply \(requestId) after \(Int(Date().timeIntervalSince(asked) * 1000)) ms")
                self.pendingText = ""
                if let i = self.captions.firstIndex(where: { $0.id == caption }) { self.captions[i].text = reply }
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
                // The hum or waiting phrase finishes first, as before an answer: cut off by the rate limit message
                // it sounded broken (srijan, 2026-12-06). openerSaid stays set, so startSpeaking queues after it.
                self.say(message)  // the real failure, in Kokoro's exact words, never LFM's paraphrase
            }
        }
    }

    /// While the answer is slow: after the um, "so" 1.8 s after the turn ended, "let me think" at 3 s, and a
    /// different phrase at 8 s, in plain words Kokoro says well. Fast answers get nothing; tools say their own status
    /// line, which ends the wait. The old hums ("hmm", "umm") came out as noise ("Ah, shoot", "Huh?", 17:54 call).
    /// Real answers started a median 3.0 s after the end of speech (22 in the 2026-12-06 calls), and the um ends
    /// near 1.0 s: the "so" goes in the middle of that silence. An answer that arrives during it waits for it.
    private func bridge(so: Bool) {
        let turn = turnCount, ended = lastVoiced  // speaking again starts a new wait
        Task { [weak self] in
            var said: String?
            for at in (so ? [1.8] : []) + [3.0, 8.0] {
                try? await Task.sleep(for: .seconds(max(0, at - Date().timeIntervalSince(ended))))
                guard let self, self.turnCount == turn, self.lastVoiced == ended, self.phase == .thinking else { return }
                let f = at == 1.8 ? Ack.so : said == nil || said == Ack.so ? Bridges.phrases[0] : Bridges.phrases.dropFirst().filter { $0 != said }.randomElement()!
                guard let s = VoiceModels.shared.fillers[f] else { return }
                Diag.log("waiting phrase after \(Int(Date().timeIntervalSince(self.lastVoiced) * 1000)) ms (\(f))")
                self.openerSaid = f  // the answer waits for it to finish: cut off, it was half a word (20:41 call)
                self.play(s)
                said = f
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
        let id = "draft-\(Int(started.timeIntervalSince1970))-\(turn)"
        let heard = heardBeforeCut, settings = settings, fired = Date()
        Self.requestTimes.append(fired)
        let task = Task {
            do {
                let ok = try await Ellie.draft(settings: settings, draftId: id, text: words, heard: heard, opener: nil)
                Diag.log("\(id) \(ok ? "ready" : "declined") after \(Int(Date().timeIntervalSince(fired) * 1000)) ms")
            } catch {
                if error is CancellationError || (error as? URLError)?.code == .cancelled { return }
                Diag.log("\(id) failed: \(error)")
            }
        }
        draft = Draft(id: id, words: words, heard: heard, task: task)
        Diag.log("\(id) fired (\(why))")
    }

    /// While the person talks, the Pi's local model reads the words so far (see Ellie.readAhead). At most one a
    /// second: the Pi keeps only the newest anyway, and the model has one slot.
    private func readAhead(_ words: String) {
        guard phase == .hearing, settings.mode == "ellie", words.count >= 8, words != readAheadSent,
              Date().timeIntervalSince(readAheadAt) >= 0.8 else { return }
        readAheadSent = words
        readAheadAt = Date()
        Diag.log("read-ahead \(words.count) characters")
        let settings = settings, heard = heardBeforeCut
        Task { await Ellie.readAhead(settings: settings, text: words, heard: heard) }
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
        for s in Self.sentences(Self.speakable(sentence)) where !Self.onlyFiller(s) {
            // The first piece of a reply is cut short: the voice's time grows with its length (39 characters took
            // 281 ms, 77 took 674 ms, 2026-12-09), and nothing plays until it is made.
            let pieces = firstPieceSent ? Self.clauses(s) : Self.firstPhrase(s)
            firstPieceSent = true
            for c in pieces { sentencesIn?.yield(c) }
        }
    }

    private func startSpeaking() {
        let opener = openerSaid
        openerSaid = nil
        if opener == nil { stopSpeaking() }  // a filler that is still playing gives way to the answer
        else { speech?.cancel(); sentencesIn?.finish(); sentencesIn = nil }  // the hum plays on; the answer follows it
        let (stream, cont) = AsyncStream.makeStream(of: String.self, bufferingPolicy: .unbounded)
        sentencesIn = cont
        firstPieceSent = false
        phase = .speaking
        heard = []
        speakingCaption = captions.last(where: { $0.fromEllie })?.id
        let speed = voiceSpeed, idle = Int(Date().timeIntervalSince(lastSynth))
        lastSynth = Date()
        speech = Task { [weak self] in
            // The voice may still be loading on the first turn.
            guard let tts = await VoiceModels.shared.voice() else { return }
            var first = true
            for await sentence in stream {
                guard !Task.isCancelled else { return }
                let made = Date()
                guard let r = try? await tts.synthesizeDetailed(text: sentence, voice: VoiceModels.voice, speed: speed) else { continue }
                self?.lastSynth = Date()
                if first { first = false; Diag.log("voice: first piece \(self?.turnId ?? "") made in \(Int(Date().timeIntervalSince(made) * 1000)) ms (\(sentence.count) characters, speed \(String(format: "%.2f", speed)), idle \(idle) s)") }
                let samples = r.samples
                guard let self, !Task.isCancelled else { return }
                self.play(samples, text: sentence)
            }
        }
        Task { [weak self] in
            await self?.speech?.value
            self?.finishIfDone()
        }
    }

    /// After a long idle the voice model may have gone cold: make a throwaway word while the person is still
    /// talking, so the answer's first piece doesn't pay for it.
    private func warmVoice() {
        guard Date().timeIntervalSince(lastSynth) > 30 else { return }
        lastSynth = Date()
        Task {
            guard let tts = await VoiceModels.shared.voice() else { return }
            let t = Date()
            _ = try? await tts.synthesizeDetailed(text: "Okay.", voice: VoiceModels.voice)
            Diag.log("voice: warmed in \(Int(Date().timeIntervalSince(t) * 1000)) ms")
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
            Diag.log("first reply audio \(turnId) \(Int((Date().timeIntervalSince(since) + lead) * 1000)) ms after the end of speech")
            awaitingFirstAudio = nil
        }
        if let since = awaitingAnswer, !text.isEmpty {
            let lead = Double(start - now) / 24_000
            Diag.log("answer audio \(turnId) \(Int((Date().timeIntervalSince(since) + lead) * 1000)) ms after the end of speech (\(endReason); \(draftNote))")
            awaitingAnswer = nil
        }
        if phase == .speaking { level = loud }
        // Paused on a possible barge-in: a sentence arriving now waits, or she would talk over the person.
        if !player.isPlaying, pausedAt == nil { player.play() }
    }

    /// Back to listening once the last sentence is synthesized and played.
    private func finishIfDone() {
        guard phase == .speaking, queuedBuffers == 0, let s = speech, !s.isCancelled else { return }
        Task { [weak self] in
            await s.value
            guard let self, self.phase == .speaking, self.queuedBuffers == 0 else { return }
            self.phase = self.muted ? .muted : .listening
            self.level = 0
            VoiceModels.shared.makeSaved()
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
        Speakable.text(text.replacingOccurrences(of: #"https?://\S+"#, with: "the link in WhatsApp", options: .regularExpression))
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

    /// The first sentence of a reply, split after a short first phrase: at a comma, semicolon or colon after 12
    /// characters, else before "and", "but", "so", "because", "which" or "or" after three words. The rest follows the
    /// usual clause rule. Short sentences stay whole: a cut in them is heard as a seam for little gain.
    nonisolated static func firstPhrase(_ sentence: String) -> [String] {
        guard sentence.count > 40 else { return [sentence] }
        let ns = sentence as NSString
        let full = NSRange(location: 0, length: ns.length)
        let punct = try! NSRegularExpression(pattern: #"^.{12,}?[,;:](?= )"#)
        let joiner = try! NSRegularExpression(pattern: #"^(?:\S+\s+){3,}?(?=(?:and|but|so|because|which|or)\s)"#, options: .caseInsensitive)
        for re in [punct, joiner] {
            guard let m = re.firstMatch(in: sentence, range: full) else { continue }
            let head = ns.substring(to: m.range.length).trimmingCharacters(in: .whitespaces)
            let tail = ns.substring(from: m.range.length).trimmingCharacters(in: .whitespaces)
            guard tail.count >= 15, head.count <= 60 else { continue }
            return [head] + clauses(tail)
        }
        return clauses(sentence)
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

/// What Ellie says while a slow answer is still coming, first "let me think", then one of the others.
enum Bridges {
    static let phrases = ["let me think,", "one sec,", "let me see,", "hang on,"]
}

/// The hum said the moment a turn ends, on turns that get a real answer: two recorded hums, taken in turn (srijan,
/// 2026-12-06, picked 2 and 3 from `results/starter-choices-2026-12-06.m4a`). Each is Ellie's own Kokoro voice,
/// rebuilt as a source-filter hum: one fixed closed-mouth filter from the most nasal frames of her "Hmmm" or "mmm",
/// a glottal pulse on a 205 -> 210 -> 170 Hz line, 0.85 s. Kokoro's own hums were "hə-m" and short; stretched ones
/// changed shape 4 to 5 times as much per 10 ms and were heard as "huh, mama, mama". Made by
/// experiments/ellie-live/iphone/make_hums.py.
enum Ack {
    // "Uhm" in Ellie's voice, the "uh" held, level then rising at the end like the hum before it (205 -> 222 Hz,
    // 0.5 s): picked by srijan by ear from results/um-choices.m4a on 2026-12-06 over hum-4 ("the hums sound not
    // very natural still"). Rebuild with make_um_samples.py (um-uhm-rise.wav, 30 ms of silence before, 20 after).
    static let hums = ["um-rise"]
    // "So", said when the answer is still coming after the um: Kokoro's own "So..." said alone (cut out of "and
    // so..." it lost its "s" and was heard as "though"), the vowel held a little, settling in pitch, with a 0.18 s
    // fade so it trails off instead of stopping (0.58 s).
    // Picked from results/so-choices.m4a, made by make_so_samples.py (so-held-fall.wav).
    static let so = "so"
    @MainActor private static var turn = 0
    @MainActor static func next() -> String { defer { turn += 1 }; return hums[turn % hums.count] }
}

/// What Ellie says the moment a turn ends that gets no hum: "yeah" to a statement, nothing to a question (its "hmm"
/// came out as noise). The person asked for it so the first sound comes sooner and the call sounds like one.
enum Backchannel {
    static let statement = ["yeah"]  // "right", cut this short, was heard as "Right?"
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
        isQuestion(words) ? nil : statement.randomElement(using: &rng)
    }
}
