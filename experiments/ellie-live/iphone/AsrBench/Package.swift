// swift-tools-version:6.0
// Apple's on-device speech recognition against Parakeet (the app's), on the same clips, on this Mac.
import PackageDescription

let package = Package(
    name: "AsrBench",
    platforms: [.macOS("26.0")],
    dependencies: [.package(url: "https://github.com/FluidInference/FluidAudio", exact: "0.18.5")],
    targets: [.executableTarget(name: "AsrBench", dependencies: ["FluidAudio"], path: "Sources"),
              .executableTarget(name: "NoteWriter", path: "NoteWriter"),
              .executableTarget(name: "EouRepro", dependencies: ["FluidAudio"], path: "EouRepro")],
    swiftLanguageModes: [.v5]
)
