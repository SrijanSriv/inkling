import AVFoundation
import Foundation
import Photos
import ReplayKit

/// Records the app's own screen during a conversation ("Record the screen too"), then lays the conversation's audio
/// over it: Ellie exactly as she was played and the person's microphone, from the Recorder's conversation.m4a, placed
/// by when each started. ReplayKit's own microphone stays off: it would share the microphone with the voice-processing
/// input the conversation runs on. The video goes in the conversation's folder (video.mp4) and to Photos.
@MainActor final class ScreenRecording {
    private var started: Date?

    func start() {
        let r = RPScreenRecorder.shared()
        guard r.isAvailable else { Diag.log("screen recording unavailable"); return }
        r.isMicrophoneEnabled = false
        r.startRecording { [weak self] error in
            Task { @MainActor in
                if let error { Diag.log("screen recording not started: \(error.localizedDescription)"); return }
                self?.started = Date()
                Diag.log("screen recording started")
            }
        }
    }

    /// Stops recording. `audioStarted` is when the conversation's audio timeline began (its first microphone sample).
    func stop(into dir: URL?, audioStarted: Date?) {
        let r = RPScreenRecorder.shared()
        guard r.isRecording, let started else { return }
        self.started = nil
        guard let dir else { r.stopRecording { _, _ in }; return }
        let raw = dir.appendingPathComponent("screen.mp4")
        r.stopRecording(withOutput: raw) { error in
            if let error { Diag.log("screen recording not saved: \(error.localizedDescription)"); return }
            Task.detached(priority: .utility) {
                let video = dir.appendingPathComponent("video.mp4")
                let offset = audioStarted.map { $0.timeIntervalSince(started) } ?? 0
                let made = await Self.combine(screen: raw, audio: dir.appendingPathComponent("conversation.m4a"), offset: offset, into: video)
                if made { try? FileManager.default.removeItem(at: raw) }
                await Self.saveToPhotos(made ? video : raw)
            }
        }
    }

    /// The screen's picture with the conversation's audio. The audio is mixed in the background when the conversation
    /// ends, so this waits for it (up to 30 s). Without it (audio not kept), the screen recording stays as it is.
    nonisolated private static func combine(screen: URL, audio: URL, offset: TimeInterval, into out: URL) async -> Bool {
        for _ in 0..<60 where !FileManager.default.fileExists(atPath: audio.path) { try? await Task.sleep(for: .milliseconds(500)) }
        guard FileManager.default.fileExists(atPath: audio.path) else { Diag.log("screen recording: no conversation audio to add"); return false }
        try? await Task.sleep(for: .seconds(1))  // the mix writes the file in one go; let it close
        do {
            let s = AVURLAsset(url: screen), a = AVURLAsset(url: audio)
            guard let v = try await s.loadTracks(withMediaType: .video).first, let at = try await a.loadTracks(withMediaType: .audio).first else { return false }
            let comp = AVMutableComposition()
            let length = try await s.load(.duration), audioLength = try await a.load(.duration)
            let cv = comp.addMutableTrack(withMediaType: .video, preferredTrackID: kCMPersistentTrackID_Invalid)
            try cv?.insertTimeRange(CMTimeRange(start: .zero, duration: length), of: v, at: .zero)
            cv?.preferredTransform = try await v.load(.preferredTransform)
            // Audio that began after the screen recording starts later in the video; audio from before it is cut.
            let shift = CMTime(seconds: offset, preferredTimescale: 600)
            let from = shift < .zero ? CMTimeMultiply(shift, multiplier: -1) : .zero
            let place = shift > .zero ? shift : .zero
            let take = CMTimeMinimum(CMTimeSubtract(audioLength, from), CMTimeSubtract(length, place))
            if take > .zero {
                let ca = comp.addMutableTrack(withMediaType: .audio, preferredTrackID: kCMPersistentTrackID_Invalid)
                try ca?.insertTimeRange(CMTimeRange(start: from, duration: take), of: at, at: place)
            }
            try? FileManager.default.removeItem(at: out)
            guard let export = AVAssetExportSession(asset: comp, presetName: AVAssetExportPresetPassthrough) else { return false }
            try await export.export(to: out, as: .mp4)
            Diag.log(String(format: "screen recording saved with the conversation's audio (audio offset %.2f s)", offset))
            return true
        } catch {
            Diag.log("screen recording: adding audio failed: \(error.localizedDescription)")
            return false
        }
    }

    nonisolated private static func saveToPhotos(_ file: URL) async {
        guard await PHPhotoLibrary.requestAuthorization(for: .addOnly) == .authorized else { Diag.log("screen recording kept in the app only: no Photos access"); return }
        do {
            try await PHPhotoLibrary.shared().performChanges { _ = PHAssetCreationRequest.creationRequestForAssetFromVideo(atFileURL: file) }
            Diag.log("screen recording added to Photos")
        } catch { Diag.log("screen recording not added to Photos: \(error.localizedDescription)") }
    }
}
