// EouRepro <clips dir>
// Does Parakeet's streaming EOU manager lose words spoken after a pause, the way the app feeds it (reset per turn,
// 160 ms chunks, nothing else), and does rearm() after a confirmed EOU bring them back?
import AVFoundation
import FluidAudio
import Foundation

func load16k(_ url: URL) throws -> [Float] {
    let file = try AVAudioFile(forReading: url)
    let fmt = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 16000, channels: 1, interleaved: false)!
    let src = AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: AVAudioFrameCount(file.length))!
    try file.read(into: src)
    let conv = AVAudioConverter(from: file.processingFormat, to: fmt)!
    let out = AVAudioPCMBuffer(pcmFormat: fmt, frameCapacity: AVAudioFrameCount(Double(file.length) * 16000 / file.processingFormat.sampleRate) + 1024)!
    var fed = false; var err: NSError?
    conv.convert(to: out, error: &err) { _, s in if fed { s.pointee = .endOfStream; return nil }; fed = true; s.pointee = .haveData; return src }
    if let err { throw err }
    return Array(UnsafeBufferPointer(start: out.floatChannelData![0], count: Int(out.frameLength)))
}
func pcm(_ x: [Float]) -> AVAudioPCMBuffer {
    let b = AVAudioPCMBuffer(pcmFormat: AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 16000, channels: 1, interleaved: false)!, frameCapacity: AVAudioFrameCount(x.count))!
    b.frameLength = AVAudioFrameCount(x.count)
    x.withUnsafeBufferPointer { memcpy(b.floatChannelData![0], $0.baseAddress!, x.count * 4) }
    return b
}
var rng = SystemRandomNumberGenerator()
func room(_ s: Double) -> [Float] { (0..<Int(s * 16000)).map { _ in Float.random(in: -0.003...0.003, using: &rng) } }

// rearm: when speech resumed after a pause of 300 ms or more and 0.8 s of voice has brought no new words, the
// recognizer is stuck after a raw <EOU>: re-arm it (replays the audio since the EOU), once per resume.
let rearmFrames = Int(ProcessInfo.processInfo.environment["REARM_FRAMES"] ?? "") ?? 25
func run(_ asr: StreamingEouAsrManager, _ x: [Float], rearm: Bool) async throws -> (String, Int) {
    await asr.reset()
    var i = 0, rearms = 0, quiet = 0, voiced = false, sinceResume = -1, textAtResume = ""
    let all = x + room(1.0)
    while i < all.count {
        let n = min(2560, all.count - i)
        let c = Array(all[i..<i + n])
        for j in stride(from: 0, to: c.count, by: 512) {
            let f = c[j..<min(j + 512, c.count)]
            let rms = (f.reduce(0) { $0 + $1 * $1 } / Float(f.count)).squareRoot()
            if rms > 0.02 {
                if voiced, quiet >= 10 { sinceResume = 0; textAtResume = await asr.getPartialTranscript() }
                if sinceResume >= 0 { sinceResume += 1 }
                voiced = true; quiet = 0
            } else { quiet += 1 }
        }
        _ = try await asr.process(audioBuffer: pcm(c))
        if rearm, sinceResume >= rearmFrames {
            if await asr.getPartialTranscript() == textAtResume { try await asr.rearm(keepTranscript: true); rearms += 1 }
            sinceResume = -1
        }
        i += n
    }
    return (await asr.getPartialTranscript(), rearms)
}

func gain(_ x: [Float], _ g: Float) -> [Float] { x.map { max(-1, min(1, $0 * g)) } }
// The app's level evening (Transcribers.swift gained()): 1x to 6x towards peaks of 0.35.
func appGain(_ x: [Float]) -> [Float] {
    var level: Float = 0.3, out: [Float] = []
    for j in stride(from: 0, to: x.count, by: 512) {
        let f = x[j..<min(j + 512, x.count)]; let peak = f.reduce(0) { max($0, abs($1)) }
        if peak > 0.02 { level = 0.8 * level + 0.2 * peak }
        let g = min(6, max(1, 0.35 / level)); out += f.map { max(-1, min(1, $0 * g)) }
    }
    return out
}
if CommandLine.arguments[1] == "segments" {
    // EouRepro segments <audio> start-end ...: each stretch fresh, with the app's gain, as the app would feed it.
    let x = try load16k(URL(fileURLWithPath: CommandLine.arguments[2]))
    let size: StreamingChunkSize = ProcessInfo.processInfo.environment["CHUNK"] == "320" ? .ms320 : .ms160
    let asr = StreamingEouAsrManager(chunkSize: size, eouDebounceMs: 1280)
    try await asr.loadModels()
    for spec in CommandLine.arguments.dropFirst(3) {
        let p = spec.split(separator: "-").map { Double($0)! }
        let seg = Array(x[min(x.count, Int(p[0] * 16000))..<min(x.count, Int(p[1] * 16000))])
        let peak = seg.reduce(0) { max($0, abs($1)) }
        let (t, _) = try await run(asr, appGain(seg), rearm: false)
        let (r, n) = try await run(asr, appGain(seg), rearm: true)
        print(String(format: "%@ s (peak %.2f): %@\n   rearm %dx: %@", spec, peak, t, n, r))
    }
    exit(0)
}
let dir = URL(fileURLWithPath: CommandLine.arguments[1])
func clip(_ name: String) throws -> [Float] { try load16k(dir.appendingPathComponent(name)) }
let a = try clip("what-s-the-capital-of-japan--1.wav"), b = try clip("tell-me-about-the-history-of-rome--1.wav")
let c = try clip("i-m-a-bit-tired-today-it-was-a-long-day-at-work--1.wav")
let her = try load16k(URL(fileURLWithPath: CommandLine.arguments[2]))
let cases: [(String, [Float])] = [
    ("her echo tail (0.6 s at 10%), then the person", gain(Array(her.suffix(9600)), 0.1) + room(0.3) + c),
    ("her echo tail (0.6 s at 30%), then the person", gain(Array(her.suffix(9600)), 0.3) + room(0.3) + c),
    ("loud and clipped (x4)", room(0.5) + gain(c, 4)),
    ("loud and clipped (x8)", room(0.5) + gain(c, 8)),
    ("app gain on a quiet voice (x0.15)", appGain(room(0.5) + gain(c, 0.15))),
    ("one sentence", room(0.5) + a),
    ("pause 0.8 s, more words", room(0.5) + a + room(0.8) + b),
    ("pause 1.4 s, more words", room(0.5) + a + room(1.4) + b),
    ("pause 2.0 s, more words", room(0.5) + a + room(2.0) + b),
    ("three parts, 1.0 s pauses", room(0.5) + a + room(1.0) + c + room(1.0) + b),
    ("2 s of room first", room(2.0) + c),
]
let asr = StreamingEouAsrManager(chunkSize: .ms160, eouDebounceMs: 1280)
try await asr.loadModels()
for (name, x) in cases {
    let (plain, _) = try await run(asr, x, rearm: false)
    let (fixed, n) = try await run(asr, x, rearm: true)
    print("\(name)\n  app today: \(plain)\n  rearm (\(n)x): \(fixed)")
}
