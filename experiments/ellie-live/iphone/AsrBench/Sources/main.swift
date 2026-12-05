// AsrBench <refs.json> <out.jsonl> [locale]
// For each clip: Apple SpeechTranscriber (on device only) and Parakeet EOU streaming, fed in 160 ms chunks
// like the app. Records each final text and how long each engine took after the last audio arrived.
import AVFoundation
import FluidAudio
import Foundation
import Speech

struct Ref: Decodable { let file: String; let set: String; let id: String; let text: String }

func load16k(_ url: URL) throws -> AVAudioPCMBuffer {
    let file = try AVAudioFile(forReading: url)
    let fmt = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 16000, channels: 1, interleaved: false)!
    let src = AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: AVAudioFrameCount(file.length))!
    try file.read(into: src)
    let conv = AVAudioConverter(from: file.processingFormat, to: fmt)!
    let cap = AVAudioFrameCount(Double(file.length) * 16000 / file.processingFormat.sampleRate) + 1024
    let out = AVAudioPCMBuffer(pcmFormat: fmt, frameCapacity: cap)!
    var fed = false
    var err: NSError?
    conv.convert(to: out, error: &err) { _, status in
        if fed { status.pointee = .endOfStream; return nil }
        fed = true; status.pointee = .haveData; return src
    }
    if let err { throw err }
    return out
}

func slice(_ b: AVAudioPCMBuffer, _ start: Int, _ n: Int) -> AVAudioPCMBuffer {
    let out = AVAudioPCMBuffer(pcmFormat: b.format, frameCapacity: AVAudioFrameCount(n))!
    out.frameLength = AVAudioFrameCount(n)
    memcpy(out.floatChannelData![0], b.floatChannelData![0] + start, n * 4)
    return out
}

func parakeet(_ asr: StreamingEouAsrManager, _ pcm: AVAudioPCMBuffer) async throws -> (String, Double) {
    await asr.reset()
    let chunk = 2560  // 160 ms at 16 kHz
    var i = 0
    var lastFed = ContinuousClock.now
    while i < Int(pcm.frameLength) {
        let n = min(chunk, Int(pcm.frameLength) - i)
        _ = try await asr.process(audioBuffer: slice(pcm, i, n))
        lastFed = .now
        i += n
    }
    // Trailing silence, as a speaker pausing would give, so the final words come out.
    let silence = AVAudioPCMBuffer(pcmFormat: pcm.format, frameCapacity: AVAudioFrameCount(chunk))!
    silence.frameLength = AVAudioFrameCount(chunk)
    for _ in 0..<6 { _ = try await asr.process(audioBuffer: silence) }
    let text = await asr.getPartialTranscript()
    let dt = lastFed.duration(to: .now)
    return (text, Double(dt.components.seconds) + Double(dt.components.attoseconds) / 1e18)
}

func apple(_ locale: Locale, _ pcm: AVAudioPCMBuffer) async throws -> (String, Double) {
    let transcriber = SpeechTranscriber(locale: locale, transcriptionOptions: [], reportingOptions: [],
                                        attributeOptions: [])
    let analyzer = SpeechAnalyzer(modules: [transcriber])
    let want = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: [transcriber])!
    let input = (want == pcm.format) ? pcm : try convert(pcm, to: want)
    let (stream, cont) = AsyncStream<AnalyzerInput>.makeStream()
    let collect = Task { () -> String in
        var text = ""
        for try await r in transcriber.results where r.isFinal { text += String(r.text.characters) }
        return text
    }
    try await analyzer.start(inputSequence: stream)
    let chunk = Int(want.sampleRate * 0.16)
    var i = 0
    while i < Int(input.frameLength) {
        let n = min(chunk, Int(input.frameLength) - i)
        cont.yield(AnalyzerInput(buffer: sliceAny(input, i, n)))
        i += n
    }
    let lastFed = ContinuousClock.now
    cont.finish()
    try await analyzer.finalizeAndFinishThroughEndOfInput()
    let text = try await collect.value
    let dt = lastFed.duration(to: .now)
    return (text.trimmingCharacters(in: .whitespaces), Double(dt.components.seconds) + Double(dt.components.attoseconds) / 1e18)
}

func convert(_ b: AVAudioPCMBuffer, to fmt: AVAudioFormat) throws -> AVAudioPCMBuffer {
    let conv = AVAudioConverter(from: b.format, to: fmt)!
    let out = AVAudioPCMBuffer(pcmFormat: fmt, frameCapacity: AVAudioFrameCount(Double(b.frameLength) * fmt.sampleRate / b.format.sampleRate) + 1024)!
    var fed = false
    var err: NSError?
    conv.convert(to: out, error: &err) { _, status in
        if fed { status.pointee = .endOfStream; return nil }
        fed = true; status.pointee = .haveData; return b
    }
    if let err { throw err }
    return out
}

func sliceAny(_ b: AVAudioPCMBuffer, _ start: Int, _ n: Int) -> AVAudioPCMBuffer {
    let out = AVAudioPCMBuffer(pcmFormat: b.format, frameCapacity: AVAudioFrameCount(n))!
    out.frameLength = AVAudioFrameCount(n)
    let bpf = Int(b.format.streamDescription.pointee.mBytesPerFrame)
    let src = b.audioBufferList.pointee.mBuffers.mData!.advanced(by: start * bpf)
    memcpy(out.audioBufferList.pointee.mBuffers.mData!, src, n * bpf)
    return out
}

let args = CommandLine.arguments
let refsURL = URL(fileURLWithPath: args[1])
let outURL = URL(fileURLWithPath: args[2])
let locale = Locale(identifier: args.count > 3 ? args[3] : "en-US")
let refs = try JSONDecoder().decode([Ref].self, from: Data(contentsOf: refsURL))
let dir = refsURL.deletingLastPathComponent()

guard SpeechTranscriber.isAvailable else { fatalError("SpeechTranscriber is not available on this Mac") }
let probe = SpeechTranscriber(locale: locale, transcriptionOptions: [], reportingOptions: [], attributeOptions: [])
if let req = try await AssetInventory.assetInstallationRequest(supporting: [probe]) {
    print("installing Apple's \(locale.identifier) speech model")
    try await req.downloadAndInstall()
}
let asr = StreamingEouAsrManager(chunkSize: .ms160, eouDebounceMs: 1280)
try await asr.loadModels()
FileManager.default.createFile(atPath: outURL.path, contents: nil)
let out = try FileHandle(forWritingTo: outURL)
// Alternate which engine goes first, so warm caches favour neither.
for (k, r) in refs.enumerated() {
    let pcm = try load16k(dir.appendingPathComponent(r.file))
    var rec: [String: Any] = ["id": r.id, "set": r.set, "ref": r.text, "seconds": Double(pcm.frameLength) / 16000]
    for engine in (k % 2 == 0 ? ["apple", "parakeet"] : ["parakeet", "apple"]) {
        do {
            let (text, dt) = engine == "apple" ? try await apple(locale, pcm) : try await parakeet(asr, pcm)
            rec[engine] = text; rec[engine + "_after_s"] = dt
        } catch { rec[engine + "_error"] = "\(error)" }
    }
    out.write(try JSONSerialization.data(withJSONObject: rec) + Data("\n".utf8))
    if k % 20 == 0 { print("\(k)/\(refs.count)") }
}
print("done")
