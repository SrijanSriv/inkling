import AVFoundation
import Foundation
import Security

// Talking to Ellie on the Pi: POST /v1/turn on the live-turns endpoint, reached over Tailscale.
// The secret lives in the Keychain; the address and the recording switch in UserDefaults.

enum EllieError: Error {
    case setup(String), notConfigured, rejected, unavailable(String), failed(String), timedOut, unreachable(String)
    /// The full error, for the caption and the log; never read aloud.
    var detail: String? {
        switch self { case .failed(let s), .unavailable(let s): return s; default: return nil }
    }
    /// Google's "model overloaded" answer (503 UNAVAILABLE, "high demand").
    static func busy(_ s: String) -> Bool { s.contains("503") || s.localizedCaseInsensitiveContains("high demand") || s.contains("UNAVAILABLE") }

    /// What the person hears: the real failure, in a short sentence.
    var spoken: String {
        switch self {
        case .setup(let s): return "Something on the phone failed: \(s)."
        case .notConfigured: return "Ellie's address or secret isn't set up yet. Open settings to add them."
        case .rejected: return "Ellie refused the connection. The secret on this phone doesn't match the Pi's."
        case .unavailable(let s): return Self.busy(s) ? "Gemini is busy right now. Try again in a moment." : "Ellie can't answer right now: \(s)."
        case .failed(let s): return Self.busy(s) ? "Gemini is busy right now. Try again in a moment." : "Ellie couldn't answer that."
        case .timedOut: return "Ellie didn't answer within two minutes."
        case .unreachable(let s): return "I can't reach Ellie. \(s) Is Tailscale on?"
        }
    }
}

final class Settings: ObservableObject {
    private let defaults = UserDefaults.standard
    @Published var url: String { didSet { defaults.set(url, forKey: "url") } }
    @Published var saveConversations: Bool { didSet { defaults.set(saveConversations, forKey: "save") } }
    @Published var hasSecret: Bool
    /// "ellie": the real Ellie on the Pi (tools, memory, WhatsApp). "direct": a plain Gemini call through the Pi.
    @Published var mode: String { didSet { defaults.set(mode, forKey: "mode") } }
    /// "parakeet" (default) or "apple": which on-device speech recognizer listens. Read at load time (AsrEngine.chosen).
    @Published var asr: String { didSet { defaults.set(asr, forKey: "asr") } }
    /// Apple's recognizer language: "en-US" or "en-IN".
    @Published var asrLocale: String { didSet { defaults.set(asrLocale, forKey: "asrLocale") } }
    /// "kokoro" (Kokoro + fillers, default) or "lfm" (LFM2.5-Audio answers at once, then says short results).
    @Published var voice: String { didSet { defaults.set(voice, forKey: "voice") } }
    /// Who writes the fact notes (kept for comparing writers; nothing reads them yet): "apple", "lfm" or "off".
    @Published var notes: String { didSet { defaults.set(notes, forKey: "notes") } }
    /// Raw audio of each conversation, for debugging. On by default; off keeps only transcripts.
    @Published var keepAudio: Bool { didSet { defaults.set(keepAudio, forKey: "keepAudio") } }
    /// A conversation ends by itself after this many minutes with nobody speaking (0: never).
    @Published var silenceMinutes: Int { didSet { defaults.set(silenceMinutes, forKey: "silenceMinutes") } }
    /// Fillers before an answer: the "uhm" (Ack, also under `sayUm`), "so" when the answer is slow, "yeah" to a statement, and the
    /// waiting phrases. On by default; off, it is just the person speaking and Ellie answering. The stored key keeps
    /// its old name so the choice survives the update.
    @Published var startWithUm: Bool { didSet { defaults.set(startWithUm, forKey: "startWithUm") } }
    /// The "uhm" the moment the person stops, under the fillers switch. Off by default: heard on every answer it
    /// grated (srijan, 2026-12-06), and in the listening test the old bank's "Hmm," after it doubled the hesitation.
    @Published var sayUm: Bool { didSet { defaults.set(sayUm, forKey: "sayUm") } }
    /// Record the screen during each conversation, with the conversation's audio laid over it (ScreenRecording). Off
    /// by default. Needs the conversation's audio kept.
    @Published var recordScreen: Bool { didSet { defaults.set(recordScreen, forKey: "recordScreen") } }

    init() {
        // The Pi's address: the one saved in Settings, else the one build.sh put in Info.plist from .env.live. The
        // history rewrite that took the address out of git left builds without one (notConfigured, 2026-12-07).
        url = defaults.string(forKey: "url") ?? Bundle.main.object(forInfoDictionaryKey: "EllieDefaultURL") as? String ?? ""
        saveConversations = defaults.object(forKey: "save") as? Bool ?? true
        hasSecret = Keychain.read() != nil
        // A scripted eval call talks to Gemini directly: in ellie mode its words would land in the owner's real chat,
        // memory and WhatsApp. Set in init, so the stored choice is not overwritten.
        mode = Eval.on ? "direct" : defaults.string(forKey: "mode") ?? "ellie"
        AsrEngine.moveToNano()
        asr = defaults.string(forKey: "asr") ?? "nano"
        asrLocale = defaults.string(forKey: "asrLocale") ?? "en-US"
        // LFM misrelayed most answers in real conversations (docs/ellie-live/phone-2026-12-05.md) and made the reply wait
        // for the whole answer, so this build moves everyone back to Kokoro once. LFM stays as an experimental choice.
        if defaults.string(forKey: "voiceReset") != "2026-12-05" { defaults.set("kokoro", forKey: "voice"); defaults.set("2026-12-05", forKey: "voiceReset") }
        voice = defaults.string(forKey: "voice") ?? "kokoro"
        notes = defaults.string(forKey: "notes") ?? "apple"
        keepAudio = defaults.object(forKey: "keepAudio") as? Bool ?? true
        silenceMinutes = defaults.object(forKey: "silenceMinutes") as? Int ?? 3
        startWithUm = defaults.object(forKey: "startWithUm") as? Bool ?? true
        sayUm = defaults.object(forKey: "sayUm") as? Bool ?? false
        recordScreen = defaults.object(forKey: "recordScreen") as? Bool ?? false
        importDroppedSecret()
    }

    var secret: String? { Keychain.read() }

    func setSecret(_ s: String) {
        let t = s.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !t.isEmpty else { return }
        Keychain.write(t)
        hasSecret = true
    }

    /// A secret copied into the app's Documents as ellie-secret.txt (from the Mac, by devicectl) moves into the
    /// Keychain and the file is deleted, so nobody has to type 64 characters on the phone.
    private func importDroppedSecret() {
        let f = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0].appendingPathComponent("ellie-secret.txt")
        guard let s = try? String(contentsOf: f, encoding: .utf8) else { return }
        setSecret(s)
        try? FileManager.default.removeItem(at: f)
    }
}

enum Keychain {
    private static let query: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: "ellie-live", kSecAttrAccount as String: "pi"]
    static func read() -> String? {
        var q = query
        q[kSecReturnData as String] = true
        var out: AnyObject?
        guard SecItemCopyMatching(q as CFDictionary, &out) == errSecSuccess, let d = out as? Data else { return nil }
        return String(data: d, encoding: .utf8)
    }
    static func write(_ s: String) {
        SecItemDelete(query as CFDictionary)
        var q = query
        q[kSecValueData as String] = Data(s.utf8)
        q[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        SecItemAdd(q as CFDictionary, nil)
    }
}

enum Ellie {
    /// Gemini's "high demand" 503 usually clears within a moment: one quick retry, unless words already arrived.
    /// `onDelta` gets the reply as it is written: direct mode streams pieces of text, Ellie mode whole sentences of her first step.
    static func ask(settings: Settings, requestId: String, text: String, history: [Caption] = [], heard: String? = nil, opener: String? = nil, draftId: String? = nil,
                    onStatus: @escaping @MainActor (String) -> Void = { _ in }, onDelta: @escaping @MainActor (String) -> Void = { _ in }) async throws -> String {
        var got = false
        let relay: @MainActor (String) -> Void = { got = true; onDelta($0) }
        let status: @MainActor (String) -> Void = { got = true; onStatus($0) }
        do { return try await askOnce(settings: settings, requestId: requestId, text: text, history: history, heard: heard, opener: opener, draftId: draftId, onStatus: status, onDelta: relay) } catch let e as EllieError {
            guard !got, let d = e.detail, EllieError.busy(d) else { throw e }
            Diag.log("busy, retrying once")
            try await Task.sleep(for: .milliseconds(400))
            return try await askOnce(settings: settings, requestId: requestId + "-retry", text: text, history: history, heard: heard, opener: opener, draftId: nil, onStatus: onStatus, onDelta: onDelta)
        }
    }

    /// Where a reply's wait went, from the phone's times and the Pi's own durations for the same request (no shared
    /// clock): "network" is the phone's wait for the first words minus the Pi's, so it holds both trips and the Pi's
    /// own work before the model. Durations and the provider only, never words.
    private static func split(_ id: String, sent: Date, headers: Double, firstWords: Double?, pi: [String: Any]) {
        let ms = { (x: Double?) in x.map { String(Int($0 * 1000)) } ?? "-" }
        let n = { (k: String) in (pi[k] as? NSNumber)?.doubleValue }
        let model = n("firstTokenMs"), total = Date().timeIntervalSince(sent)
        let network = firstWords.flatMap { f in model.map { f * 1000 - $0 } }
        Diag.log("split \(id): headers \(ms(headers)) ms, first words \(ms(firstWords)) ms, done \(ms(total)) ms on the phone; "
            + "pi queued \(n("queuedMs").map { String(Int($0)) } ?? "-") ms, model first words \(model.map { String(Int($0)) } ?? "-") ms, "
            + "total \(n("totalMs").map { String(Int($0)) } ?? "-") ms, provider \(pi["provider"] as? String ?? "-"); "
            + "network and pi \(network.map { String(Int($0)) } ?? "-") ms")
    }

    /// A POST to the Pi with the secret, as JSON.
    private static func post(_ settings: Settings, _ path: String, _ body: [String: Any], timeout: TimeInterval) throws -> URLRequest {
        guard let secret = settings.secret, let base = URL(string: settings.url) else { throw EllieError.notConfigured }
        var req = URLRequest(url: base.appendingPathComponent(path), timeoutInterval: timeout)
        req.httpMethod = "POST"
        req.setValue("Bearer \(secret)", forHTTPHeaderField: "authorization")
        req.setValue("application/json", forHTTPHeaderField: "content-type")
        req.httpBody = try JSONSerialization.data(withJSONObject: body)
        return req
    }

    /// Starts the first step of Ellie's answer for words the person may not have finished (/v1/draft). Returns once
    /// the Pi has it (true) or declined (false). Cancelling the task closes the request, and the Pi stops the model
    /// call unless a turn already took the draft. Nothing is saved or said.
    static func draft(settings: Settings, draftId: String, text: String, heard: String?, opener: String?) async throws -> Bool {
        var body: [String: Any] = ["requestId": draftId, "text": text]
        if let heard { body["heard"] = String(heard.prefix(1000)) }
        if let opener { body["opener"] = opener }
        let (data, response) = try await URLSession.shared.data(for: post(settings, "v1/draft", body, timeout: 30))
        guard (response as? HTTPURLResponse)?.statusCode == 200 else { return false }
        return ((try? JSONSerialization.jsonObject(with: data)) as? [String: Any])?["drafted"] as? Bool ?? false
    }

    /// Asks the Pi to have the local model read Ellie's prompt now, as voice mode opens: by the first question it is
    /// ready (re-reading a changed prompt took 10 s on 2026-12-08). Nothing is said or saved; failures don't matter.
    static func warm(settings: Settings) async {
        guard let req = try? post(settings, "v1/warm", [:], timeout: 10) else { return }
        _ = try? await URLSession.shared.data(for: req)
    }

    /// Sends the words heard so far while the person is still talking, so the local model has read them by the time
    /// the turn ends and only reads the last few words then (reading took a median 0.5 s a turn, 2026-12-09).
    static func readAhead(settings: Settings, text: String, heard: String?) async {
        var body: [String: Any] = ["text": text]
        if let heard { body["heard"] = String(heard.prefix(1000)) }
        guard let req = try? post(settings, "v1/warm", body, timeout: 5) else { return }
        _ = try? await URLSession.shared.data(for: req)
    }

    /// Tells the Pi about a turn the phone answered with a saved reply, so Ellie's history has it. No model call.
    static func record(settings: Settings, requestId: String, text: String, heard: String?, reply: String) async throws {
        var body: [String: Any] = ["requestId": requestId, "text": text, "spoken": reply]
        if let heard { body["heard"] = String(heard.prefix(1000)) }
        let (_, response) = try await URLSession.shared.data(for: post(settings, "v1/turn", body, timeout: 20))
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        if status != 200 { throw EllieError.failed("HTTP \(status)") }
    }

    private static func askOnce(settings: Settings, requestId: String, text: String, history: [Caption], heard: String?, opener: String?, draftId: String?,
                                onStatus: @escaping @MainActor (String) -> Void, onDelta: @escaping @MainActor (String) -> Void) async throws -> String {
        var body: [String: Any] = [
            "requestId": requestId, "text": text, "mode": settings.mode, "stream": true,
            // Ellie keeps her own history; a direct call only knows what the phone sends.
            "history": settings.mode == "direct" ? history.suffix(40).map { ["who": $0.fromEllie ? "ellie" : "person", "text": String($0.text.prefix(2000))] } : [],
        ]
        // What the person heard of the last reply before cutting in, so Ellie knows she was stopped.
        if let heard { body["heard"] = String(heard.prefix(1000)) }
        // The first words of the reply, already said on the phone: Ellie writes only what comes next.
        if let opener { body["opener"] = opener }
        // A draft started while the person was finishing; the Pi uses it only if nothing changed since.
        if let draftId { body["draftId"] = draftId }
        let req = try post(settings, "v1/turn", body, timeout: 130)
        let sent = Date()
        do {
            let (bytes, response) = try await URLSession.shared.bytes(for: req)
            let status = (response as? HTTPURLResponse)?.statusCode ?? 0
            if status == 200, response.mimeType == "application/x-ndjson" {
                // A streamed reply: {"status"} lines while Ellie's tools run, {"delta"} lines, then {"reply"} or {"error"}.
                let headers = Date().timeIntervalSince(sent)
                var firstWords: Double?
                for try await line in bytes.lines {
                    guard let o = (try? JSONSerialization.jsonObject(with: Data(line.utf8))) as? [String: Any] else { continue }
                    if let t = o["timing"] as? [String: Any] { split(requestId, sent: sent, headers: headers, firstWords: firstWords, pi: t) }
                    if let s = o["status"] as? String { await onStatus(s) }
                    if let d = o["delta"] as? String { if firstWords == nil { firstWords = Date().timeIntervalSince(sent) }; await onDelta(d) }
                    if let r = o["reply"] as? String { return r }
                    if let e = o["error"] as? String { throw EllieError.failed(e) }
                }
                throw EllieError.failed("The reply stream ended early")
            }
            var data = Data()
            for try await b in bytes { data.append(b) }
            let body = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] ?? [:]
            switch status {
            case 200:
                guard let reply = body["reply"] as? String else { throw EllieError.failed("The reply had no text") }
                await onDelta(reply)
                return reply
            case 401: throw EllieError.rejected
            case 503: throw EllieError.unavailable(body["error"] as? String ?? "HTTP 503")
            case 504: throw EllieError.timedOut
            default: throw EllieError.failed(body["error"] as? String ?? "HTTP \(status)")
            }
        } catch let e as URLError {
            if e.code == .cancelled { throw CancellationError() }
            if e.code == .timedOut { throw EllieError.timedOut }
            throw EllieError.unreachable(e.localizedDescription)
        }
    }
}

func pcm16k(_ s: [Float]) -> AVAudioPCMBuffer {
    let fmt = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 16000, channels: 1, interleaved: false)!
    let b = AVAudioPCMBuffer(pcmFormat: fmt, frameCapacity: AVAudioFrameCount(s.count))!
    b.frameLength = AVAudioFrameCount(s.count)
    s.withUnsafeBufferPointer { b.floatChannelData![0].update(from: $0.baseAddress!, count: s.count) }
    return b
}
