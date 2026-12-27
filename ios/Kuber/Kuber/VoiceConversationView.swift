import SwiftUI
import AVFoundation

/// Hands-free voice: open the tab and talk. No record button, no transcript to review.
struct VoiceConversationView: View {
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.openURL) private var openURL
    // The conversation is kept on the phone per pairing, so locking the screen or closing the app loses nothing.
    @StateObject private var conversation = VoiceConversation(audio: NativeHandsFreeAudio(), service: APIClient.shared, onDevice: AppleOnDeviceSpeech(),
        transcriptURL: VoiceConversation.transcriptFile(for: APIClient.shared.paired?.deviceId ?? "default"))
    @State private var visible = false
    @State private var typed = ""
    @FocusState private var typing: Bool
    /// Opened from the home chat's mic button: voice only (the home chat is the text mode), with Done to go back.
    var voiceOnly = false
    var onClose: (() -> Void)? = nil
    /// Language first, then one of the providers that support it.
    @State private var providers: [VoiceProvidersResponse.Option] = []
    @State private var provider: String?

    // Indian languages are heard and spoken by Sarvam (India); the rest by OpenAI (US). The workspace's
    // processing approval decides which of the two it may use.
    private let languages = [
        ("English (US)", "en-US"), ("English (UK)", "en-GB"), ("English (India)", "en-IN"),
        ("हिन्दी", "hi-IN"), ("தமிழ்", "ta-IN"), ("తెలుగు", "te-IN"), ("ಕನ್ನಡ", "kn-IN"), ("മലയാളം", "ml-IN"),
        ("मराठी", "mr-IN"), ("বাংলা", "bn-IN"), ("ગુજરાતી", "gu-IN"), ("ਪੰਜਾਬੀ", "pa-IN"), ("ଓଡ଼ିଆ", "od-IN"),
        ("Español", "es-ES"), ("Français", "fr-FR"), ("Deutsch", "de-DE"), ("العربية", "ar-SA"), ("中文", "zh-CN"), ("日本語", "ja-JP"),
    ]

    var body: some View {
        ZStack {
            KuberBackground()
            if conversation.state == .needsConsent {
                consentCard.padding(20)
            } else {
                VStack(spacing: 0) {
                    header.padding(.horizontal, 20).padding(.top, 8)
                    transcript
                    if [.listening, .hearing, .speaking, .typing].contains(conversation.state) {
                        Text(conversation.nextQuestions.title).font(.caption.weight(.semibold)).tracking(1).foregroundStyle(.secondary)
                            .frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 20).padding(.bottom, 6)
                        suggestionCards.padding(.bottom, 10)
                    }
                    controls.padding(.horizontal, 20).padding(.bottom, 14)
                }
            }
        }
        .navigationTitle("Q-Kuber")
        .task(id: conversation.state) {
            // While Q-Kuber works, a soft pulse every 1.5 s says it's still going; a firmer tap when it answers.
            if conversation.state == .speaking || (conversation.state == .typing && conversation.lines.last?.role == .kuber) {
                UINotificationFeedbackGenerator().notificationOccurred(.success)
            }
            guard conversation.state == .thinking else { return }
            let pulse = UIImpactFeedbackGenerator(style: .soft)
            while !Task.isCancelled, conversation.state == .thinking {
                pulse.impactOccurred(intensity: 0.6)
                try? await Task.sleep(for: .milliseconds(1500))
            }
        }
        .task {
            visible = true; keepAwake()
            if voiceOnly, conversation.mode != .voice { await conversation.setMode(.voice) }
            await conversation.appear()
        }
        .onDisappear { visible = false; keepAwake(); conversation.disappear() }
        .onChange(of: conversation.state) { _, _ in keepAwake() }
        .onChange(of: scenePhase) { _, phase in
            // Only leaving for the background stops the mic; the permission sheet briefly makes the scene inactive.
            if phase == .background { Task { await conversation.setSceneActive(false) } }
            else if phase == .active { Task { await conversation.setSceneActive(true) } }
        }
        .onChange(of: conversation.language) { _, _ in conversation.interruptReply() }
        .onReceive(NotificationCenter.default.publisher(for: AVAudioSession.interruptionNotification)) { note in
            if (note.userInfo?[AVAudioSessionInterruptionTypeKey] as? NSNumber)?.uintValue == AVAudioSession.InterruptionType.began.rawValue {
                conversation.pause()
            }
        }
        .onReceive(NotificationCenter.default.publisher(for: AVAudioSession.mediaServicesWereResetNotification)) { _ in
            conversation.pause()
        }
    }

    /// The providers for the chosen language; keeps the person's earlier choice, else the first usable one.
    private func loadProviders() async {
        let language = conversation.language
        guard let list = try? await APIClient.shared.voiceProviders(language: language).providers, language == conversation.language else { return }
        providers = list
        let saved = APIClient.chosenVoiceProvider(for: language)
        let pick = list.first { $0.id == saved }?.id ?? list.first { $0.usable }?.id ?? list.first?.id
        provider = pick
        APIClient.chooseVoiceProvider(pick, for: language)
    }

    private func choose(_ id: String) {
        guard providers.contains(where: { $0.id == id }) else { return }
        provider = id
        APIClient.chooseVoiceProvider(id, for: conversation.language)
        conversation.interruptReply()
    }

    /// While the chat is on screen and not paused, the phone doesn't dim or lock (it would cut the conversation).
    private func keepAwake() {
        let on = visible && ![.paused, .needsConsent, .off].contains(conversation.state)
        if UIApplication.shared.isIdleTimerDisabled != on { UIApplication.shared.isIdleTimerDisabled = on }
    }

    // MARK: pieces

    private var header: some View {
        HStack {
            if voiceOnly {
                Button("Done") { onClose?() }.font(.body.weight(.semibold))
                    .accessibilityHint("Back to the chat")
            } else {
                Picker("Mode", selection: Binding(get: { conversation.mode }, set: { m in Task { await conversation.setMode(m) } })) {
                    Label("Voice", systemImage: "waveform").tag(VoiceConversation.Mode.voice)
                    Label("Text", systemImage: "keyboard").tag(VoiceConversation.Mode.text)
                }
                .pickerStyle(.segmented).frame(maxWidth: 190)
            }
            Spacer()
            Menu {
                Picker("Language", selection: $conversation.language) {
                    ForEach(languages, id: \.1) { Text($0.0).tag($0.1) }
                }
            } label: {
                Label(languages.first { $0.1 == conversation.language }?.0 ?? conversation.language, systemImage: "globe")
                    .font(.footnote.weight(.medium))
            }
            .accessibilityLabel("Voice language")
            .opacity(conversation.mode == .voice ? 1 : 0)
            Menu {
                Picker("Provider", selection: Binding(get: { provider ?? "" }, set: { choose($0) })) {
                    ForEach(providers) { p in
                        Text(p.usable ? "\(p.name) · \(p.location.uppercased())" : "\(p.name) · \(p.approved ? "no key" : "not approved")").tag(p.id)
                    }
                }
            } label: {
                Label(providers.first { $0.id == provider }?.name ?? "Provider", systemImage: "server.rack")
                    .font(.footnote.weight(.medium))
            }
            .accessibilityLabel("Speech provider for this language")
            .disabled(providers.isEmpty)
            .opacity(conversation.mode == .voice ? 1 : 0)
            .task(id: conversation.language) { await loadProviders() }
            Menu {
                Button("New conversation", systemImage: "square.and.pencil", role: .destructive) { conversation.clearConversation() }
                    .disabled(conversation.lines.isEmpty || conversation.state == .thinking)
            } label: { Image(systemName: "ellipsis.circle").font(.body) }
            .accessibilityLabel("Conversation options")
        }
    }

    private var transcript: some View {
        ScrollViewReader { proxy in
            ScrollView {
                VStack(spacing: 10) {
                    orb.padding(.vertical, 24)
                    ForEach(conversation.lines) { line in bubble(line).id(line.id) }
                    Color.clear.frame(height: 1).id("end")
                }
                .padding(.horizontal, 20)
            }
            .onChange(of: conversation.lines.count) { _, _ in
                withAnimation(.easeOut(duration: 0.25)) { proxy.scrollTo("end", anchor: .bottom) }
            }
        }
    }

    private var orb: some View {
        let active = [.listening, .hearing, .speaking].contains(conversation.state)
        let scale = 1 + CGFloat(conversation.state == .hearing ? conversation.level : conversation.level * 0.35) * 0.45
        return VStack(spacing: 14) {
            ZStack {
                Circle().fill(KuberPalette.brass.opacity(0.14)).frame(width: 150, height: 150).scaleEffect(active ? scale * 1.12 : 1)
                Circle().fill(KuberPalette.gild)
                    .frame(width: 104, height: 104).scaleEffect(active ? scale : 0.92)
                    .opacity(conversation.state == .paused || conversation.state == .off ? 0.45 : 1)
                if conversation.state == .thinking || conversation.state == .starting {
                    ProgressView().tint(KuberPalette.brassInk).scaleEffect(1.3)
                } else {
                    Image(systemName: conversation.state == .speaking ? "waveform" : conversation.mode == .text ? "text.bubble.fill" : conversation.muted ? "mic.slash.fill" : "mic.fill")
                        .font(.system(size: 34, weight: .semibold)).foregroundStyle(KuberPalette.brassInk)
                }
            }
            .animation(.easeOut(duration: 0.12), value: conversation.level)
            .animation(.spring(duration: 0.35), value: conversation.state)
            .onTapGesture { if conversation.state == .speaking { conversation.interruptReply() } }
            Text(statusText).font(.headline)
            if let hint = statusHint { Text(hint).font(.footnote).foregroundStyle(.secondary).multilineTextAlignment(.center) }
        }
        .frame(maxWidth: .infinity)
        .accessibilityElement(children: .combine)
    }

    private var statusText: String {
        switch conversation.state {
        case .needsConsent, .off: "Voice is off"
        case .typing: "Ask Q-Kuber anything"
        case .starting: "Starting…"
        case .listening: conversation.muted ? "Muted" : "Listening"
        case .hearing: "Hearing you…"
        case .thinking: "Thinking…"
        case .speaking: "Speaking"
        case .paused: "Paused"
        case .unavailable: "Voice is unavailable"
        }
    }

    private var statusHint: String? {
        switch conversation.state {
        case .listening: conversation.muted ? "The microphone is off. Tap a card, or Unmute to talk." : "Just talk. Take your time; Q-Kuber waits for you to finish."
        case .speaking: "Talk, or tap, to interrupt."
        case .thinking: conversation.activity.map { "\($0)…" } ?? "Working on it. Keep talking to add to your question."
        case .paused: "Tap Resume to talk again."
        case .unavailable(let message): message
        default: nil
        }
    }

    private func bubble(_ line: VoiceConversation.Line) -> some View {
        HStack {
            if line.role == .you { Spacer(minLength: 48) }
            VStack(alignment: .leading, spacing: 6) {
                Text(line.text).font(line.role == .note ? .footnote : .body)
                    .foregroundStyle(line.role == .note ? .secondary : .primary)
                    .textSelection(.enabled)
                if line.needsReview {
                    Label("A plan is waiting for your approval in Tasks.", systemImage: "checkmark.seal")
                        .font(.footnote.weight(.medium)).foregroundStyle(KuberPalette.brass)
                }
            }
            .padding(.horizontal, 14).padding(.vertical, 10)
            .background(line.role == .you ? KuberPalette.brass.opacity(0.18) : .clear,
                        in: RoundedRectangle(cornerRadius: 16, style: .continuous))
            .kuberInset(cornerRadius: 16)
            if line.role != .you { Spacer(minLength: 48) }
        }
        .accessibilityLabel((line.role == .you ? "You: " : line.role == .kuber ? "Q-Kuber: " : "") + line.text)
    }

    private var suggestionCards: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 10) {
                ForEach(conversation.nextQuestions.items, id: \.self) { text in
                    Button { conversation.ask(text) } label: {
                        Text(text).font(.subheadline.weight(.medium)).multilineTextAlignment(.leading)
                            .frame(width: 140, alignment: .leading).padding(12)
                            .kuberInset()
                            .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).stroke(KuberPalette.brass.opacity(0.35)))
                    }
                    .buttonStyle(.plain)
                    .accessibilityHint("Asks Q-Kuber this question")
                }
            }
            .padding(.horizontal, 20)
        }
    }

    private var controls: some View {
        HStack(spacing: 12) {
            switch conversation.state {
            case .typing, .thinking where conversation.mode == .text:
                TextField("Ask Q-Kuber…", text: $typed, axis: .vertical)
                    .lineLimit(1...4).focused($typing).submitLabel(.send)
                    .onSubmit(send)
                    .padding(.horizontal, 14).padding(.vertical, 10)
                    .kuberField(cornerRadius: 18)
                Button(action: send) {
                    Image(systemName: "arrow.up.circle.fill").font(.system(size: 34)).foregroundStyle(KuberPalette.brass)
                }
                .disabled(typed.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || conversation.state == .thinking)
                .accessibilityLabel("Send")
            case .paused, .off:
                Button { Task { await conversation.resume() } } label: {
                    Label("Resume", systemImage: "mic.fill").frame(maxWidth: .infinity)
                }.buttonStyle(KuberPrimaryButtonStyle())
            case .unavailable:
                if conversation.permissionDenied {
                    Button("Open Settings") { if let url = URL(string: UIApplication.openSettingsURLString) { openURL(url) } }
                        .buttonStyle(KuberPrimaryButtonStyle())
                } else {
                    Button { Task { await conversation.resume() } } label: {
                        Label("Try again", systemImage: "arrow.clockwise").frame(maxWidth: .infinity)
                    }.buttonStyle(KuberPrimaryButtonStyle())
                }
            default:
                // Mute stops only the microphone (Q-Kuber can still answer and speak); Pause stops everything.
                Button { conversation.setMuted(!conversation.muted) } label: {
                    Label(conversation.muted ? "Unmute" : "Mute", systemImage: conversation.muted ? "mic.fill" : "mic.slash.fill").frame(maxWidth: .infinity)
                }
                .buttonStyle(KuberSecondaryButtonStyle(active: conversation.muted))
                .accessibilityHint(conversation.muted ? "Turns the microphone back on" : "Turns off the microphone only; Q-Kuber can still speak")
                Button { conversation.pause() } label: {
                    Label("Pause", systemImage: "pause.fill").frame(maxWidth: .infinity)
                }
                .buttonStyle(KuberSecondaryButtonStyle())
                .accessibilityHint("Stops listening and speaking until you resume")
            }
        }
    }

    private func send() {
        let text = typed.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty, conversation.state != .thinking else { return }
        typed = ""
        conversation.ask(text)
    }

    private var consentCard: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text("VOICE AGENT").font(.caption.weight(.semibold)).tracking(2).foregroundStyle(KuberPalette.brass)
            Text("Talk to Q-Kuber").kuberHeading()
            Text("Q-Kuber listens while this tab is open and answers when you pause. You can interrupt it at any time.")
                .font(.subheadline).foregroundStyle(.secondary)
            Text("What you say is sent to your workspace's speech provider to be understood, and Q-Kuber's reply to be spoken. Q-Kuber does not keep the audio. Anything that would change your books comes back as a plan for you to approve.")
                .font(.footnote).foregroundStyle(.secondary)
            Button { Task { await conversation.grantConsent() } } label: {
                Label("Let's talk", systemImage: "mic.fill").frame(maxWidth: .infinity)
            }.buttonStyle(KuberPrimaryButtonStyle())
            Button("Type instead") { Task { await conversation.setMode(.text) } }
                .frame(maxWidth: .infinity).foregroundStyle(KuberPalette.brass)
        }
        .padding(20).kuberGlassCard()
    }
}
