import Foundation
#if canImport(FoundationModels)
import FoundationModels
#endif

// Fact notes kept by the app: a short list of what is true now ("- the dog is called Miso"), updated after each turn
// from the person's words. LFM can't hold a conversation by itself (9 of 50 three-turn scenarios), but with notes
// handed in fresh each turn it got 42 of 50. The notes stay on this phone, in a file with complete data protection,
// and are deleted when the conversation ends.

/// NOTES_PROMPT from experiments/ellie-live/frontend/lfm_eval.py, plus a third-person rule: Apple's notes came out as
/// "Your dog is called Miso", and LFM then answered as the user (22 of 50, against 42 of 50 for third-person notes).
let notesPrompt = """
You keep short notes for a voice assistant, so it remembers the conversation.
Current notes:
{notes}

The user just said: {user}
The assistant replied: {reply}

Return the updated notes: one fact per line starting with "- ", about the user and what they said.
Write in the third person about "the user", for example "- The user's dog is called Miso", never "you" or "my".
Keep only what is true now. When the user corrects something, replace the old fact and say it was corrected.
Use the user's exact names. Ignore anything the assistant said that the user did not say. Return only the notes.
"""

enum NoteWriterKind: String, CaseIterable {
    case apple, lfm, off
    static var chosen: NoteWriterKind { NoteWriterKind(rawValue: UserDefaults.standard.string(forKey: "notes") ?? "") ?? .apple }
    var title: String { switch self { case .apple: "Apple"; case .lfm: "LFM"; case .off: "Off" } }
}

protocol NoteWriter: Sendable {
    func update(_ prompt: String) async throws -> String
}

#if canImport(FoundationModels)
/// Apple's on-device model, at temperature 0, one fresh session per update.
@available(iOS 26, *)
struct AppleNoteWriter: NoteWriter {
    static var available: Bool { SystemLanguageModel.default.isAvailable }
    func update(_ prompt: String) async throws -> String {
        let session = LanguageModelSession()
        return try await session.respond(to: prompt, options: GenerationOptions(temperature: 0)).content
    }
}
#endif

/// LFM as a separate one-shot text call: its context is reset first, and it answers with text only.
struct LFMNoteWriter: NoteWriter {
    let lfm: LFMVoice
    func update(_ prompt: String) async throws -> String {
        try await lfm.turn(system: "You keep notes.", text: prompt, reset: true, audio: false, maxTokens: 300)
    }
}

@MainActor
final class NotesKeeper {
    private(set) var notes = ""
    private let file: URL
    private var running: Task<Void, Never>?

    init() {
        let dir = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        file = dir.appendingPathComponent("notes.txt")
        try? FileManager.default.removeItem(at: file)  // a conversation starts with no notes
    }

    /// Picks the chosen writer, or nil when notes are off or the writer isn't available.
    static func writer(lfm: LFMVoice?) -> (NoteWriter, String)? {
        switch NoteWriterKind.chosen {
        case .off: return nil
        case .lfm: return lfm.map { (LFMNoteWriter(lfm: $0), "lfm") }
        case .apple:
            #if canImport(FoundationModels)
            if #available(iOS 26, *), AppleNoteWriter.available { return (AppleNoteWriter(), "apple") }
            #endif
            return nil
        }
    }

    /// Updates the notes after a turn, one update at a time (a newer turn waits for the previous one).
    func update(user: String, reply: String, writer: (NoteWriter, String)?) {
        guard let (w, name) = writer else { return }
        let previous = running
        running = Task { [weak self] in
            await previous?.value
            guard let self else { return }
            let prompt = notesPrompt.replacingOccurrences(of: "{notes}", with: self.notes.isEmpty ? "(none yet)" : self.notes)
                .replacingOccurrences(of: "{user}", with: user).replacingOccurrences(of: "{reply}", with: reply)
            let t = Date()
            do {
                let out = try await w.update(prompt)
                let lines = out.split(separator: "\n").map { $0.trimmingCharacters(in: .whitespaces) }.filter { $0.hasPrefix("- ") }
                if !lines.isEmpty { self.notes = lines.prefix(30).joined(separator: "\n") }
                Diag.log("notes \(name): \(Int(Date().timeIntervalSince(t) * 1000)) ms, \(self.notes.count) characters, \(lines.count) lines")
                try? Data(self.notes.utf8).write(to: self.file, options: [.atomic, .completeFileProtection])
            } catch {
                Diag.log("notes \(name) failed after \(Int(Date().timeIntervalSince(t) * 1000)) ms: \(error)")
            }
        }
    }

    func clear() {
        running?.cancel()
        notes = ""
        try? FileManager.default.removeItem(at: file)
    }
}
