import Accelerate
import CoreML
import Foundation

/// Smart Turn v3.2 (Core ML, converted from the fp32 ONNX) with Whisper's feature extraction, matching
/// transformers' WhisperFeatureExtractor(chunk_length=8, do_normalize=True): the last 8 s, zero-mean unit-variance,
/// zero padded at the end, 400-point periodic Hann STFT with reflect centering, 80 Slaney mels, log10, floor at
/// max - 8, then (x + 4) / 4. The DFT is two matrix products, since 400 points is not an FFT size vDSP supports.
final class SmartTurn {
    static let samples = 8 * 16000
    private let nFFT = 400, hop = 160, bins = 201, mels = 80, frames = 800
    private let model: MLModel
    private let melFilters: [Float]  // bins x mels, row-major
    private let cosM: [Float], sinM: [Float]  // nFFT x bins, window folded in
    private(set) var computeMs: [Double] = []

    init(bundle: Bundle = .main) throws {
        let cfg = MLModelConfiguration()
        cfg.computeUnits = .cpuAndNeuralEngine
        model = try MLModel(contentsOf: bundle.url(forResource: "SmartTurn", withExtension: "mlmodelc")!, configuration: cfg)
        let data = try Data(contentsOf: bundle.url(forResource: "mel_filters", withExtension: "f32")!)
        melFilters = data.withUnsafeBytes { Array($0.bindMemory(to: Float.self)) }
        var c = [Float](repeating: 0, count: nFFT * bins), s = c
        for n in 0..<nFFT {
            let w = 0.5 - 0.5 * cos(2 * Double.pi * Double(n) / Double(nFFT))
            for k in 0..<bins {
                let a = 2 * Double.pi * Double(k * n) / Double(nFFT)
                c[n * bins + k] = Float(w * cos(a))
                s[n * bins + k] = Float(-w * sin(a))
            }
        }
        cosM = c
        sinM = s
    }

    /// Log-mel features, laid out (80, 800) row-major as the model expects.
    func features(_ audio: ArraySlice<Float>) -> [Float] {
        var x = Array(audio.suffix(Self.samples))
        var mean: Float = 0, sd: Float = 0
        vDSP_normalize(x, 1, nil, 1, &mean, &sd, vDSP_Length(x.count))
        let denom = sqrt(sd * sd + 1e-7)
        x = x.map { ($0 - mean) / denom }
        x += [Float](repeating: 0, count: Self.samples - x.count)
        // reflect-pad nFFT/2 on both sides
        let pad = nFFT / 2
        var padded = [Float](repeating: 0, count: x.count + 2 * pad)
        for i in 0..<pad {
            padded[pad - 1 - i] = x[i + 1]
            padded[pad + x.count + i] = x[x.count - 2 - i]
        }
        padded.replaceSubrange(pad..<(pad + x.count), with: x)
        let nFrames = 1 + (padded.count - nFFT) / hop  // 801
        var framesM = [Float](repeating: 0, count: nFrames * nFFT)
        for f in 0..<nFrames { framesM.replaceSubrange(f * nFFT..<(f + 1) * nFFT, with: padded[f * hop..<f * hop + nFFT]) }
        var re = [Float](repeating: 0, count: nFrames * bins), im = re
        cblas_sgemm(CblasRowMajor, CblasNoTrans, CblasNoTrans, Int32(nFrames), Int32(bins), Int32(nFFT), 1, framesM, Int32(nFFT),
                    cosM, Int32(bins), 0, &re, Int32(bins))
        cblas_sgemm(CblasRowMajor, CblasNoTrans, CblasNoTrans, Int32(nFrames), Int32(bins), Int32(nFFT), 1, framesM, Int32(nFFT),
                    sinM, Int32(bins), 0, &im, Int32(bins))
        var power = [Float](repeating: 0, count: nFrames * bins)
        vDSP_vmma(re, 1, re, 1, im, 1, im, 1, &power, 1, vDSP_Length(power.count))
        var mel = [Float](repeating: 0, count: nFrames * mels)
        cblas_sgemm(CblasRowMajor, CblasNoTrans, CblasNoTrans, Int32(nFrames), Int32(mels), Int32(bins), 1, power, Int32(bins),
                    melFilters, Int32(mels), 0, &mel, Int32(mels))
        var logm = mel.prefix(frames * mels).map { log10(max($0, 1e-10)) }  // drop the last frame
        let top = logm.max() ?? 0
        logm = logm.map { (max($0, top - 8) + 4) / 4 }
        var out = [Float](repeating: 0, count: mels * frames)  // transpose to (mels, frames)
        for f in 0..<frames { for m in 0..<mels { out[m * frames + f] = logm[f * mels + m] } }
        return out
    }

    func probability(_ audio: ArraySlice<Float>) throws -> Float {
        let t = DispatchTime.now().uptimeNanoseconds
        let p = try probability(features: features(audio))
        computeMs.append(Double(DispatchTime.now().uptimeNanoseconds - t) / 1e6)
        return p
    }

    func probability(features f: [Float]) throws -> Float {
        let arr = try MLMultiArray(shape: [1, 80, 800], dataType: .float32)
        f.withUnsafeBufferPointer { src in arr.dataPointer.assumingMemoryBound(to: Float.self).update(from: src.baseAddress!, count: f.count) }
        let out = try model.prediction(from: MLDictionaryFeatureProvider(dictionary: ["input_features": arr]))
        return out.featureValue(for: "probability")!.multiArrayValue![0].floatValue
    }
}

/// Silero VAD (Core ML, 16 kHz) on 512-sample frames with 64 samples of carried context and the LSTM state.
final class SileroVad {
    private let model: MLModel
    private var context = [Float](repeating: 0, count: 64)
    private var state: MLMultiArray

    init(bundle: Bundle = .main) throws {
        let cfg = MLModelConfiguration()
        cfg.computeUnits = .cpuOnly  // tiny model; the Neural Engine round trip costs more than it saves
        model = try MLModel(contentsOf: bundle.url(forResource: "SileroVad", withExtension: "mlmodelc")!, configuration: cfg)
        state = try MLMultiArray(shape: [2, 1, 128], dataType: .float32)
        reset()
    }

    func reset() {
        context = [Float](repeating: 0, count: 64)
        for i in 0..<state.count { state[i] = 0 }
    }

    func probability(_ frame: ArraySlice<Float>) throws -> Float {
        let x = context + frame
        let input = try MLMultiArray(shape: [1, 576], dataType: .float32)
        x.withUnsafeBufferPointer { input.dataPointer.assumingMemoryBound(to: Float.self).update(from: $0.baseAddress!, count: 576) }
        let out = try model.prediction(from: MLDictionaryFeatureProvider(dictionary: ["input": input, "vad_state": state]))
        state = out.featureValue(for: "state_out")!.multiArrayValue!
        context = Array(x.suffix(64))
        return out.featureValue(for: "probability")!.multiArrayValue![0].floatValue
    }
}
