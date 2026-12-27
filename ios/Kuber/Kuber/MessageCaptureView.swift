import SwiftUI

/// Explicit message capture for payment confirmations. iOS does not expose a background SMS
/// inbox to third-party apps, so the user shares or pastes the confirmation here. The server keeps
/// it as a provisional signal; the authoritative bank statement later confirms or reviews it.
struct MessageCaptureView: View {
    @EnvironmentObject private var api: APIClient
    @Environment(\.scenePhase) private var scenePhase
    @StateObject private var shared = SharedInboxStore(inbox: SharedInbox.shared(), service: APIClient.shared)
    @State private var channel = "sms"
    @State private var text = ""
    @State private var isSending = false
    @State private var result: String?
    @State private var error: String?

    private let channels = [("sms", "SMS"), ("notification", "App notification"), ("email", "Email")]

    var body: some View {
        NavigationStack {
            ScrollView {
                if !shared.items.isEmpty || shared.error != nil || shared.notice != nil { sharedInbox }
                VStack(alignment: .leading, spacing: 18) {
                    VStack(alignment: .leading, spacing: 8) {
                        Label("Payment confirmation", systemImage: "checkmark.shield")
                            .font(.headline)
                        Text("Share a PhonePe, Google Pay, Paytm, bank or email confirmation. Q-Kuber creates a provisional entry now and waits for the bank statement to confirm it.")
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                    }

                    Picker("Source", selection: $channel) {
                        ForEach(channels, id: \.0) { Text($0.1).tag($0.0) }
                    }
                    .pickerStyle(.segmented)
                    .disabled(isSending)

                    TextEditor(text: $text)
                        .frame(minHeight: 150)
                        .padding(10)
                        .scrollContentBackground(.hidden)
                        .kuberField()
                        .overlay(alignment: .topLeading) {
                            if text.isEmpty {
                                Text("Paste the confirmation, for example: Paid ₹450 to plumber via Google Pay")
                                    .foregroundStyle(.secondary)
                                    .padding(.horizontal, 16)
                                    .padding(.vertical, 18)
                                    .allowsHitTesting(false)
                            }
                        }
                    .disabled(isSending)

                    Button {
                        Task { await capture() }
                    } label: {
                        if isSending { ProgressView() } else { Label("Capture for reconciliation", systemImage: "arrow.down.doc") }
                    }
                    .buttonStyle(KuberPrimaryButtonStyle())
                    .disabled(text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || isSending)

                    if let result { Label(result, systemImage: "checkmark.circle").foregroundStyle(.green) }
                    if let error { Label(error, systemImage: "exclamationmark.triangle").foregroundStyle(.red) }

                    Text("Nothing is silently read from Messages. In Messages, PhonePe, Google Pay, Paytm or Mail, select the confirmation and choose Share › Q-Kuber, or paste it here. The bank statement remains the final reconciliation checkpoint.")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                .padding(20)
                .kuberGlassCard()
                .padding()

                RecurringProposalsCard()
                    .id("recurring|\(api.baseURL.absoluteString)|\(api.paired?.deviceId ?? "")")
                    .padding(.bottom)
            }
            .kuberScreen()
            .navigationTitle("Capture payment")
            .onAppear { shared.reload() }
            .onChange(of: scenePhase) { _, phase in if phase == .active { shared.reload() } }
        }
    }

    /// Messages saved from the Share Sheet. Nothing is sent until the user taps Send.
    private var sharedInbox: some View {
        VStack(alignment: .leading, spacing: 12) {
            Label("Shared with Q-Kuber", systemImage: "square.and.arrow.down.on.square")
                .font(.headline)
            Text("Saved from the Share Sheet. Check each one, then send it for reconciliation.")
                .font(.subheadline).foregroundStyle(.secondary)
            if let notice = shared.notice { Label(notice, systemImage: "checkmark.circle").foregroundStyle(.green).font(.footnote) }
            if let error = shared.error { Label(error, systemImage: "exclamationmark.triangle").foregroundStyle(.red).font(.footnote) }
            ForEach(shared.items) { item in
                VStack(alignment: .leading, spacing: 8) {
                    Text("\(SharedInbox.channels.first { $0.id == item.channel }?.label ?? item.channel) · shared \(item.sharedOn)")
                        .font(.caption).foregroundStyle(.secondary)
                    Text(item.text).font(.callout).lineLimit(6).textSelection(.enabled)
                    HStack {
                        Button { Task { await shared.send(id: item.id) } } label: {
                            if shared.sending == item.id { ProgressView() } else { Label("Send", systemImage: "paperplane") }
                        }
                        .buttonStyle(KuberPrimaryButtonStyle(compact: true))
                        Button("Edit") {
                            if let taken = shared.takeForEditing(id: item.id) { text = taken.text; channel = taken.channel; result = nil; error = nil }
                        }
                        .buttonStyle(KuberSecondaryButtonStyle(compact: true))
                        .disabled(isSending)
                        Spacer()
                        Button(role: .destructive) { shared.discard(id: item.id) } label: { Image(systemName: "trash") }
                            .accessibilityLabel("Discard shared message")
                    }
                    .disabled(shared.sending != nil)
                }
                .padding(12)
                .kuberInset()
                .accessibilityElement(children: .contain)
            }
        }
        .padding(20)
        .kuberGlassCard()
        .padding([.horizontal, .top])
    }

    private func capture() async {
        guard !isSending, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
        let sentText = text
        let sentChannel = channel
        isSending = true
        result = nil
        error = nil
        defer { isSending = false }
        do {
            let r = try await api.captureMessage(channel: sentChannel, text: sentText)
            result = r.duplicate ? "Already captured; awaiting bank reconciliation." : "Captured provisionally; review or wait for the bank statement."
            if text == sentText && channel == sentChannel { text = "" }
        } catch let captureError { error = captureError.localizedDescription }
    }
}
