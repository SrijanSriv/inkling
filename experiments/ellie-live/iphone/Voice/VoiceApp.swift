import AVFoundation
import SwiftUI

@main
struct EllieVoiceApp: App {
    @StateObject private var settings = Settings()
    init() { VoiceModels.shared.warmUp() }
    var body: some Scene {
        WindowGroup { HomeView().environmentObject(settings).preferredColorScheme(.dark) }
    }
}

// MARK: home: the orb to start talking, and saved conversations once there are some

struct HomeView: View {
    @EnvironmentObject var settings: Settings
    @ObservedObject private var models = VoiceModels.shared
    @State private var talking = false
    @State private var showSettings = false
    @State private var drawer = false
    @State private var drag: CGFloat = 0
    @State private var path: [URL] = []
    @State private var saved: [(dir: URL, meta: SavedConversation)] = []
    private let drawerWidth: CGFloat = 330

    var body: some View {
        NavigationStack(path: $path) {
            ZStack(alignment: .leading) {
                home.blur(radius: drawer ? 18 : 0).scaleEffect(drawer ? 0.97 : 1)
                Color.black.opacity(drawer ? 0.3 : 0).ignoresSafeArea()
                    .allowsHitTesting(drawer)
                    .onTapGesture { withAnimation(.snappy) { drawer = false } }
                HistoryDrawer(saved: saved, saving: settings.saveConversations,
                              open: { dir in withAnimation(.snappy) { drawer = false }; path.append(dir) },
                              delete: { dir in try? FileManager.default.removeItem(at: dir); reload() },
                              settings: { showSettings = true },
                              talk: { guard models.ready else { return }; withAnimation(.snappy) { drawer = false }; talking = true })
                    .frame(width: drawerWidth)
                    .offset(x: (drawer ? 0 : -drawerWidth) + min(0, drag))
                    .gesture(DragGesture().onChanged { drag = $0.translation.width }.onEnded { v in
                        withAnimation(.snappy) { if v.translation.width < -80 { drawer = false }; drag = 0 }
                    })
            }
            .navigationDestination(for: URL.self) { dir in
                if let c = saved.first(where: { $0.dir == dir }) { SavedView(dir: c.dir, meta: c.meta) }
            }
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button { reload(); withAnimation(.snappy) { drawer.toggle() } } label: {
                        Image(systemName: "line.3.horizontal").font(.system(size: 17, weight: .semibold)).foregroundStyle(.white)
                    }
                    .accessibilityLabel("Conversations")
                }
                ToolbarItem(placement: .principal) {
                    Text("Ellie").font(.system(size: 18, weight: .semibold, design: .rounded)).opacity(drawer ? 0 : 1)
                }
            }
            .toolbarBackground(.hidden, for: .navigationBar)
            .sheet(isPresented: $showSettings) { SettingsView() }
            .fullScreenCover(isPresented: $talking, onDismiss: reload) { VoiceView(session: VoiceSession(settings: settings)) }
            .onAppear(perform: reload)
            // Debugging from the Mac: launched with --talk, voice mode opens by itself once setup is done.
            .onChange(of: models.ready, initial: true) { _, ready in
                if ready, ProcessInfo.processInfo.arguments.contains("--talk") { talking = true }
            }
        }
    }

    private var home: some View {
        ZStack(alignment: .bottom) {
            Color.black.ignoresSafeArea()
            VStack(spacing: 0) {
                Spacer()
                Button { if models.ready { talking = true } } label: { Orb(level: 0, phase: .listening).frame(width: 200, height: 200) }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Start voice mode")
                Text(greeting)
                    .font(.system(size: 30, weight: .semibold, design: .rounded))
                    .padding(.top, 52)
                Group {
                    if !models.ready {
                        SetupList(models: models)
                    } else {
                        Text(settings.mode == "direct" ? "Talking to Gemini directly." : "Just talk, and pause when you're done.")
                    }
                }
                    .font(.subheadline).foregroundStyle(.secondary)
                    .padding(.top, 8)
                Spacer()
                Spacer()
            }
            Button { if models.ready { talking = true } } label: {
                Label("Talk to Ellie", systemImage: "waveform")
                    .font(.system(size: 17, weight: .semibold, design: .rounded))
                    .foregroundStyle(.black)
                    .frame(maxWidth: .infinity, minHeight: 56)
                    .background(Capsule().fill(.white))
            }
            .disabled(!models.ready)
            .opacity(models.ready ? 1 : 0.35)
            .padding(.horizontal, 24).padding(.bottom, 12)
        }
    }

    private var greeting: String {
        switch Calendar.current.component(.hour, from: Date()) {
        case 5..<12: return "Good morning"
        case 12..<17: return "Good afternoon"
        default: return "Good evening"
        }
    }

    private func reload() { saved = Recorder.all() }
}

/// The side panel: frosted glass over the blurred home, past conversations as plain titles, and a floating
/// "New" button with settings at the bottom.
struct HistoryDrawer: View {
    let saved: [(dir: URL, meta: SavedConversation)]
    let saving: Bool
    let open: (URL) -> Void
    let delete: (URL) -> Void
    let settings: () -> Void
    let talk: () -> Void

    var body: some View {
        ZStack(alignment: .bottom) {
            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    Text("Conversations").font(.system(size: 30, weight: .bold, design: .rounded))
                        .padding(.top, 70).padding(.bottom, 22)
                    if saved.isEmpty {
                        Text(saving ? "Your conversations will appear here. Audio and transcripts stay on this phone." : "Saving conversations is off.")
                            .foregroundStyle(.secondary)
                    }
                    ForEach(sections, id: \.0) { title, items in
                        Text(title).font(.subheadline.weight(.semibold)).foregroundStyle(.secondary).padding(.top, 14).padding(.bottom, 4)
                        ForEach(items, id: \.dir) { c in
                            Button { open(c.dir) } label: {
                                Text(c.meta.events.first { $0.who == "person" }?.text ?? "No words")
                                    .font(.system(size: 19, weight: .medium)).lineLimit(1).foregroundStyle(.white)
                                    .frame(maxWidth: .infinity, minHeight: 50, alignment: .leading)
                                    .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .contextMenu { Button(role: .destructive) { delete(c.dir) } label: { Label("Delete", systemImage: "trash") } }
                        }
                    }
                }
                .padding(.horizontal, 26).padding(.bottom, 120)
            }
            .scrollIndicators(.hidden)
            .mask(LinearGradient(stops: [.init(color: .black, location: 0.82), .init(color: .clear, location: 0.95)], startPoint: .top, endPoint: .bottom))
            HStack {
                Button(action: talk) {
                    Label("New", systemImage: "square.and.pencil")
                        .font(.system(size: 18, weight: .semibold)).foregroundStyle(.white)
                        .padding(.horizontal, 22).frame(height: 52)
                        .background(Capsule().fill(Color(red: 0.05, green: 0.6, blue: 1)))
                }
                Spacer()
                Button(action: settings) {
                    Image(systemName: "gearshape").font(.system(size: 20, weight: .medium)).foregroundStyle(.white)
                        .frame(width: 52, height: 52)
                        .background(Circle().fill(.ultraThinMaterial))
                        .overlay(Circle().strokeBorder(.white.opacity(0.12)))
                }
                .accessibilityLabel("Settings")
            }
            .padding(.horizontal, 22).padding(.bottom, 8)
        }
        .frame(maxHeight: .infinity)
        .background(.ultraThinMaterial.opacity(0.9), ignoresSafeAreaEdges: .all)
        .background(Color.black.opacity(0.35).ignoresSafeArea())
    }

    /// Today, Yesterday, then earlier, like a chat list.
    private var sections: [(String, [(dir: URL, meta: SavedConversation)])] {
        let cal = Calendar.current
        let groups = Dictionary(grouping: saved) { c -> String in
            cal.isDateInToday(c.meta.started) ? "Today" : cal.isDateInYesterday(c.meta.started) ? "Yesterday" : "Earlier"
        }
        return ["Today", "Yesterday", "Earlier"].compactMap { k in groups[k].map { (k, $0) } }
    }
}

struct SavedRow: View {
    let meta: SavedConversation
    var body: some View {
        HStack(spacing: 14) {
            Image(systemName: "waveform").font(.system(size: 15, weight: .semibold)).foregroundStyle(Color(red: 0.55, green: 0.75, blue: 1))
                .frame(width: 36, height: 36).background(Circle().fill(Color(red: 0.55, green: 0.75, blue: 1).opacity(0.14)))
            VStack(alignment: .leading, spacing: 3) {
                Text(meta.events.first { $0.who == "person" }?.text ?? "No words").lineLimit(1).foregroundStyle(.white)
                Text("\(meta.started.formatted(date: .omitted, time: .shortened)) · \(duration)").font(.caption).foregroundStyle(.secondary)
            }
            Spacer(minLength: 0)
        }
        .padding(12)
        .background(RoundedRectangle(cornerRadius: 16, style: .continuous).fill(Color(white: 0.11)))
    }

    private var duration: String {
        let s = Int(meta.seconds ?? 0)
        return s < 60 ? "\(s)s" : "\(s / 60)m \(s % 60)s"
    }
}

struct SavedView: View {
    let dir: URL
    let meta: SavedConversation
    @State private var player: AVAudioPlayer?
    @State private var playing = false
    @State private var problem: String?

    var audio: URL { dir.appendingPathComponent("conversation.m4a") }
    var hasAudio: Bool { FileManager.default.fileExists(atPath: audio.path) }

    var body: some View {
        List {
            Section {
                if hasAudio {
                    Button { toggle() } label: { Label(playing ? "Pause" : "Play conversation", systemImage: playing ? "pause.fill" : "play.fill") }
                    ShareLink(item: audio, preview: SharePreview("Conversation with Ellie")) { Label("Share audio", systemImage: "square.and.arrow.up") }
                } else {
                    Label("No audio was recorded in this conversation.", systemImage: "waveform.slash").foregroundStyle(.secondary)
                }
                if let problem { Text(problem).font(.caption).foregroundStyle(.red) }
            }
            Section("Transcript") {
                ForEach(Array(meta.events.enumerated()), id: \.offset) { _, e in
                    VStack(alignment: .leading, spacing: 2) {
                        Text(e.who == "person" ? "You" : e.who == "ellie" ? "Ellie" : "Failed").font(.caption.bold())
                            .foregroundStyle(e.who == "failed" ? .red : .secondary)
                        Text(e.text)
                        Text(String(format: "%d:%02d", Int(e.at) / 60, Int(e.at) % 60) + (e.replyMs.map { String(format: " · answered in %.1f s", $0 / 1000) } ?? ""))
                            .font(.caption2).foregroundStyle(.tertiary)
                    }
                }
            }
        }
        .navigationTitle(meta.started.formatted(date: .abbreviated, time: .shortened))
        .onDisappear { player?.stop() }
    }

    private func toggle() {
        if player == nil {
            do {
                try AVAudioSession.sharedInstance().setCategory(.playback)
                try AVAudioSession.sharedInstance().setActive(true)
                player = try AVAudioPlayer(contentsOf: audio)
            } catch { problem = "Couldn't play it: \(error.localizedDescription)"; return }
        }
        guard let p = player else { return }
        if p.isPlaying { p.pause() } else { p.play() }
        playing = p.isPlaying
    }
}

// MARK: voice mode

struct VoiceView: View {
    @StateObject var session: VoiceSession
    @Environment(\.dismiss) private var dismiss
    @State private var captionsOn = false

    var body: some View {
        ZStack {
            Color.black.ignoresSafeArea()
            VStack {
                Spacer()
                Orb(level: CGFloat(session.level), phase: session.phase)
                    .frame(width: 220, height: 220)
                Group {
                    if case .loading = session.phase { SetupList(models: VoiceModels.shared) }
                    else { Text(session.phase.label).font(.subheadline).foregroundStyle(.secondary).multilineTextAlignment(.center).padding(.horizontal, 40) }
                }
                .padding(.top, 36)
                    .animation(.easeInOut, value: session.phase)
                Spacer()
                if captionsOn { captions.padding(.horizontal, 24).padding(.bottom, 16) }
                HStack(spacing: 28) {
                    round(session.muted ? "mic.slash.fill" : "mic.fill", fill: session.muted ? .white : Color(white: 0.18), ink: session.muted ? .black : .white) {
                        session.toggleMute()
                    }.accessibilityLabel(session.muted ? "Unmute" : "Mute")
                    round("captions.bubble", fill: captionsOn ? .white : Color(white: 0.18), ink: captionsOn ? .black : .white) {
                        captionsOn.toggle()
                    }.accessibilityLabel("Captions")
                    round("xmark", fill: Color(red: 0.95, green: 0.25, blue: 0.25), ink: .white) {
                        session.end()
                        dismiss()
                    }.accessibilityLabel("End")
                }
                .padding(.bottom, 32)
            }
        }
        .task {
            UIApplication.shared.isIdleTimerDisabled = true
            await session.start()
        }
        .onChange(of: session.endedBySilence) { _, ended in if ended { dismiss() } }
        .onDisappear { UIApplication.shared.isIdleTimerDisabled = false }
    }

    private var captions: some View {
        VStack(alignment: .leading, spacing: 10) {
            ForEach(session.captions.suffix(2)) { c in
                Text(c.text).font(c.fromEllie ? .body : .body.italic()).foregroundStyle(c.fromEllie ? .white : .secondary)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            if !session.partial.isEmpty { Text(session.partial).italic().foregroundStyle(.tertiary).frame(maxWidth: .infinity, alignment: .leading) }
        }
        .lineLimit(4)
    }

    private func round(_ icon: String, fill: Color, ink: Color, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: icon).font(.system(size: 22, weight: .semibold)).foregroundStyle(ink)
                .frame(width: 64, height: 64).background(Circle().fill(fill))
        }
    }
}

/// A soft sphere: it swells with the voice that is speaking, drifts while Ellie thinks, and dims when the mic is off.
struct Orb: View {
    let level: CGFloat
    let phase: VoicePhase

    var body: some View {
        TimelineView(.animation) { t in
            let time = t.date.timeIntervalSinceReferenceDate
            let thinking = phase == .thinking
            let loading: Bool = { if case .loading = phase { return true }; return false }()
            let breathe = 1 + 0.03 * sin(time * (thinking ? 4 : 1.6))
            let scale = (breathe + level * 0.28) * (loading ? 0.85 : 1)
            ZStack {
                Circle().fill(AngularGradient(colors: [Color(red: 0.55, green: 0.8, blue: 1), .white, Color(red: 0.35, green: 0.55, blue: 1),
                                                       Color(red: 0.8, green: 0.92, blue: 1), Color(red: 0.55, green: 0.8, blue: 1)],
                                              center: .center, angle: .radians(time * (thinking ? 1.6 : 0.4))))
                    .blur(radius: 18)
                Circle().fill(RadialGradient(colors: [.white.opacity(0.85), .clear], center: .init(x: 0.38, y: 0.32), startRadius: 2, endRadius: 120))
            }
            .clipShape(Circle())
            .scaleEffect(scale)
            .opacity(phase == .muted || loading ? 0.45 : 1)
            .animation(.easeOut(duration: 0.12), value: level)
        }
    }
}

// MARK: settings

struct SettingsView: View {
    @EnvironmentObject var settings: Settings
    @Environment(\.dismiss) private var dismiss
    @State private var secret = ""

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    Picker("Talk to", selection: $settings.mode) {
                        Text("Ellie").tag("ellie")
                        Text("Gemini").tag("direct")
                    }
                    .pickerStyle(.segmented)
                } footer: {
                    Text(settings.mode == "ellie" ? "The real Ellie: her tools and memory. Replies also appear in WhatsApp."
                         : "Gemini straight, through the Pi. Faster, but no tools, no memory and nothing in WhatsApp.")
                }
                Section {
                    Picker("Speech recognition", selection: $settings.asr) {
                        Text("Parakeet").tag("parakeet")
                        Text("Apple").tag("apple")
                        Text("Nano").tag("nano")
                    }
                    .pickerStyle(.segmented)
                    .disabled(!AsrEngine.appleSupported && settings.asr != "apple")
                    .onChange(of: settings.asr) { VoiceModels.shared.warmUp() }
                    if settings.asr == "apple" {
                        Picker("Language", selection: $settings.asrLocale) {
                            Text("English (US)").tag("en-US")
                            Text("English (India)").tag("en-IN")
                        }
                        .onChange(of: settings.asrLocale) { VoiceModels.shared.warmUp() }
                    }
                } header: {
                    Text("Speech recognition")
                } footer: {
                    Text(!AsrEngine.appleSupported ? "Apple's on-device recognizer needs iOS 26."
                         : settings.asr == "apple" ? "Apple's recognizer, on this phone only: no audio leaves it. Its model downloads once per language."
                         : settings.asr == "nano" ? "Cohere Transcribe 2 Nano, an open model running on this phone. It downloads once (about 500 MB)."
                         : "Parakeet, an open model running on this phone.")
                }
                Section {
                    Picker("Voice", selection: $settings.voice) {
                        Text("Kokoro + fillers").tag("kokoro")
                        Text("LFM (experimental)").tag("lfm")
                    }
                    .onChange(of: settings.voice) { VoiceModels.shared.warmUp() }
                    Toggle("Fillers while she thinks (\u{201C}so\u{201D}, \u{201C}yeah\u{201D})", isOn: $settings.startWithUm)
                    Toggle("Start answers with \u{201C}uhm\u{201D}", isOn: $settings.sayUm)
                        .disabled(!settings.startWithUm)
                    if settings.voice == "lfm" {
                        Picker("Notes written by", selection: $settings.notes) {
                            Text("Apple").tag("apple")
                            Text("LFM").tag("lfm")
                            Text("Off").tag("off")
                        }
                    }
                } header: {
                    Text("Voice")
                } footer: {
                    Text(settings.voice == "lfm"
                         ? "Experimental: in real conversations LFM often said something other than Ellie's answer. LFM says Ellie's or Gemini's short answers; long answers, failures and thinking sounds stay with Kokoro. First use downloads about 1.1 GB. Notes of what you said (for testing) stay on this phone and are deleted when the conversation ends."
                         : "Kokoro reads each answer, with a short thinking sound when the answer is slow.")
                }
                Section {
                    Toggle("Keep audio for debugging", isOn: $settings.keepAudio)
                    Stepper(settings.silenceMinutes == 0 ? "End after silence: never" : "End after \(settings.silenceMinutes) min of silence",
                            value: $settings.silenceMinutes, in: 0...30)
                } footer: {
                    Text("Without audio, only the transcript of each conversation is saved.")
                }
                Section("Ellie on the Pi") {
                    TextField("Address", text: $settings.url).keyboardType(.URL).autocorrectionDisabled().textInputAutocapitalization(.never)
                    SecureField(settings.hasSecret ? "Secret saved (paste to replace)" : "Secret", text: $secret)
                    Text("Reached over Tailscale. Turn Tailscale on before talking.").font(.caption).foregroundStyle(.secondary)
                }
                Section {
                    Toggle("Save conversations", isOn: $settings.saveConversations)
                    Toggle("Record the screen too", isOn: $settings.recordScreen)
                        .disabled(!settings.saveConversations || !settings.keepAudio)
                } footer: {
                    Text("Both voices and the transcript stay on this phone. Others nearby are recorded too, so ask them first. Screen recordings get the conversation's sound (Ellie as she was played, and your microphone) and go to Photos too; they need \u{201C}Keep audio\u{201D} on.")
                }
            }
            .navigationTitle("Settings")
            .toolbar { Button("Done") { settings.setSecret(secret); dismiss() } }
        }
    }
}

/// The setup checklist: each step with a tick, a spinner and its own timer, or the error.
struct SetupList: View {
    @ObservedObject var models: VoiceModels
    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            ForEach(models.steps) { step in
                HStack(spacing: 10) {
                    switch step.state {
                    case .done: Image(systemName: "checkmark.circle.fill").foregroundStyle(.green)
                    case .working: ProgressView().controlSize(.small)
                    case .waiting: Image(systemName: "circle").foregroundStyle(.tertiary)
                    case .failed: Image(systemName: "exclamationmark.circle.fill").foregroundStyle(.red)
                    }
                    Text(step.title).foregroundStyle(step.state == .waiting ? .tertiary : .primary)
                    Spacer(minLength: 12)
                    if case .working(let since) = step.state {
                        TimelineView(.periodic(from: .now, by: 1)) { ctx in
                            let s = Int(ctx.date.timeIntervalSince(since))
                            Text(String(format: "%d:%02d", s / 60, s % 60)).monospacedDigit().foregroundStyle(.secondary)
                        }
                    }
                }
                .font(.subheadline)
                if case .failed(let why) = step.state {
                    Text("\(why) Close and reopen the app to try again.").font(.caption).foregroundStyle(.red)
                }
            }
            Text(models.detail).font(.caption).foregroundStyle(.secondary).padding(.top, 4)
        }
        .frame(maxWidth: 280)
    }
}
