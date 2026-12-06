import SwiftUI

@main
struct BenchApp: App {
    @StateObject private var runner = Runner()

    var body: some Scene {
        WindowGroup {
            ScrollView {
                Text(runner.log.joined(separator: "\n"))
                    .font(.system(.footnote, design: .monospaced))
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding()
            }
            .task {
                UIApplication.shared.isIdleTimerDisabled = true
                await runner.run()
                UIApplication.shared.isIdleTimerDisabled = false
            }
        }
    }
}
