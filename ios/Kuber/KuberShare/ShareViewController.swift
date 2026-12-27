import SwiftUI
import UIKit
import UniformTypeIdentifiers

/// Share Sheet entry point ("Share › Q-Kuber" from Messages, PhonePe, Google Pay, Paytm, Mail…).
/// It saves the shared text into Q-Kuber's App Group inbox and closes. It never signs or sends
/// anything: the app shows the message on its Capture tab and sends it only when the user taps Send.
final class ShareViewController: UIViewController {
    override func viewDidLoad() {
        super.viewDidLoad()
        let model = ShareModel(close: { [weak self] in self?.extensionContext?.completeRequest(returningItems: nil) },
                               cancel: { [weak self] in self?.extensionContext?.cancelRequest(withError: CocoaError(.userCancelled)) })
        let host = UIHostingController(rootView: ShareComposeView(model: model))
        addChild(host)
        host.view.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(host.view)
        NSLayoutConstraint.activate([
            host.view.leadingAnchor.constraint(equalTo: view.leadingAnchor), host.view.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            host.view.topAnchor.constraint(equalTo: view.topAnchor), host.view.bottomAnchor.constraint(equalTo: view.bottomAnchor),
        ])
        host.didMove(toParent: self)
        collect((extensionContext?.inputItems as? [NSExtensionItem]) ?? [], into: model)
    }

    /// The shared text: the item's own text, then any plain-text attachment, then a shared URL.
    private func collect(_ items: [NSExtensionItem], into model: ShareModel) {
        for item in items {
            if let t = item.attributedContentText?.string { model.append(t) }
            for provider in item.attachments ?? [] {
                let type = provider.hasItemConformingToTypeIdentifier(UTType.plainText.identifier) ? UTType.plainText.identifier
                    : provider.hasItemConformingToTypeIdentifier(UTType.url.identifier) ? UTType.url.identifier : nil
                guard let type else { continue }
                model.pending += 1
                provider.loadItem(forTypeIdentifier: type, options: nil) { value, _ in
                    let text = (value as? String) ?? (value as? URL)?.absoluteString
                    Task { @MainActor in
                        if let text { model.append(text) }
                        model.pending -= 1
                    }
                }
            }
        }
    }
}

@MainActor
final class ShareModel: ObservableObject {
    @Published var text = ""
    @Published var channel = "sms"
    @Published var pending = 0
    var loaded: Bool { pending == 0 }
    @Published var error: String?
    let close: () -> Void
    let cancel: () -> Void
    init(close: @escaping () -> Void, cancel: @escaping () -> Void) { self.close = close; self.cancel = cancel }

    /// Add one piece of shared text, skipping repeats (an app often sends the same text twice).
    func append(_ raw: String) {
        guard let clean = SharedInbox.clean(raw), !text.contains(clean) else { return }
        text = text.isEmpty ? clean : text + "\n" + clean
    }

    func save() {
        guard let inbox = SharedInbox.shared() else { error = SharedInboxError.unavailable.localizedDescription; return }
        do { try inbox.add(text: text, channel: channel); close() }
        catch { self.error = error.localizedDescription }
    }
}

struct ShareComposeView: View {
    @ObservedObject var model: ShareModel

    var body: some View {
        NavigationStack {
            Form {
                Group {
                Section {
                    Picker("Source", selection: $model.channel) {
                        ForEach(SharedInbox.channels, id: \.id) { Text($0.label).tag($0.id) }
                    }
                    .pickerStyle(.segmented)
                    TextField("Payment confirmation", text: $model.text, axis: .vertical)
                        .lineLimit(4...12)
                } footer: {
                    Text("Q-Kuber saves this message on this iPhone. Open Q-Kuber's Capture tab to check and send it; the bank statement still confirms the payment.")
                }
                if let error = model.error { Section { Label(error, systemImage: "exclamationmark.triangle").foregroundStyle(.red) } }
                }
                .kuberRows()
            }
            .kuberScreen()
            .overlay { if !model.loaded { ProgressView() } }
            .navigationTitle("Save to Q-Kuber")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { model.cancel() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Save") { model.save() }
                        .disabled(!model.loaded || SharedInbox.clean(model.text) == nil)
                }
            }
        }
    }
}
