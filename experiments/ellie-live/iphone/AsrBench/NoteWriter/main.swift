// NoteWriter: reads one JSON object per line ({"prompt": ...}) and answers each with Apple's on-device
// model, one fresh session per request. Prints {"text": ..., "s": seconds} or {"error": ...} per line.
import Foundation
import FoundationModels

let model = SystemLanguageModel.default
guard case .available = model.availability else {
    print("{\"error\":\"model unavailable: \(model.availability)\"}"); exit(1)
}
print("{\"ready\":true}"); fflush(stdout)
while let line = readLine() {
    guard let obj = try? JSONSerialization.jsonObject(with: Data(line.utf8)) as? [String: Any],
          let prompt = obj["prompt"] as? String else { continue }
    let t0 = ContinuousClock.now
    var out: [String: Any]
    do {
        let session = LanguageModelSession()
        let r = try await session.respond(to: prompt, options: GenerationOptions(temperature: 0))
        let d = t0.duration(to: .now)
        out = ["text": r.content, "s": Double(d.components.seconds) + Double(d.components.attoseconds) / 1e18]
    } catch { out = ["error": "\(error)"] }
    print(String(data: try! JSONSerialization.data(withJSONObject: out), encoding: .utf8)!); fflush(stdout)
}
