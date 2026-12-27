import SwiftUI
import AVFoundation

/// Redeems a one-time pairing code for this device's own keypair — never for a password. Two
/// distinct kinds of code work here, and `Identity.pairDevice` tells them apart server-side:
///   - your OWN code, from "Pair a device" on the Members settings page while you're already
///     signed in — it pairs to your own account, proven by your session at the moment you asked
///     for it, not by anything this screen sends;
///   - an invitation code an owner/admin issued for someone who has no account yet ("Invite
///     someone", or `identity-cli invite`) — it creates that person's membership, same as a
///     passkey redeeming it would.
struct PairingView: View {
    @EnvironmentObject private var api: APIClient
    /// Set when shown from the tenant list to add another tenant: called after a pairing succeeds.
    var onPaired: (() -> Void)? = nil
    var onCancel: (() -> Void)? = nil
    @State private var tenantId = ""
    @State private var code = ""
    @State private var deviceName = UIDevice.current.name
    @State private var coreAddress = ""
    @State private var webAddress = ""
    @State private var showAdvanced = false
    @State private var isPairing = false
    @State private var error: String?
    @State private var showScanner = false
    /// Set when a scanned code names a core other than the current one: pairing waits for a tap.
    @State private var pendingCoreHost: String?

    private var cameraAvailable: Bool { AVCaptureDevice.default(for: .video) != nil }

    var body: some View {
        NavigationStack {
            Form {
                Group {
                if let reason = api.unpairedReason {
                    Section { Label(reason, systemImage: "exclamationmark.triangle.fill").foregroundStyle(.orange) }
                }
                if let host = pendingCoreHost {
                    Section {
                        Text("This code is for Q-Kuber at \(host). Check that's your workspace, then tap Pair device.")
                    }
                }
                Section {
                    Text("Each tenant is paired on its own. On the web, open the tenant you want, go to your profile (Settings \u{2192} Members), tap \u{201c}Pair a device\u{201d} and confirm with your passkey, then scan its QR code here. That pairing opens only that tenant. An invitation code from \u{201c}Invite someone\u{201d} works here too, for someone joining Q-Kuber for the first time.")
                        .foregroundStyle(.secondary)
                    if cameraAvailable {
                        Button { showScanner = true } label: { Label("Scan QR code", systemImage: "qrcode.viewfinder") }
                    }
                }
                Section("Workspace") {
                    TextField("Tenant", text: $tenantId)
                        .textInputAutocapitalization(.never).autocorrectionDisabled()
                    TextField("Invitation code", text: $code)
                        .textInputAutocapitalization(.never).autocorrectionDisabled()
                    TextField("This device's name", text: $deviceName)
                }
                DisclosureGroup("Advanced", isExpanded: $showAdvanced) {
                    TextField("Core address", text: $coreAddress, prompt: Text(api.baseURL.absoluteString))
                        .textInputAutocapitalization(.never).autocorrectionDisabled().keyboardType(.URL)
                    TextField("Web workspace address (optional)", text: $webAddress, prompt: Text(api.webBaseURL.absoluteString))
                        .textInputAutocapitalization(.never).autocorrectionDisabled().keyboardType(.URL)
                }
                if let error {
                    Section { Text(error).foregroundStyle(.red) }
                }
                Section {
                    Button {
                        Task { await pair() }
                    } label: {
                        if isPairing { ProgressView() } else { Text("Pair device") }
                    }
                    .disabled(tenantId.isEmpty || code.isEmpty || isPairing)
                }
                }
                .kuberRows()
            }
            .kuberScreen()
            .disabled(isPairing)
            .navigationTitle(onCancel == nil ? "Pair with Q-Kuber" : "Add a tenant")
            .toolbar {
                if let onCancel {
                    ToolbarItem(placement: .cancellationAction) { Button("Cancel", action: onCancel) }
                }
            }
            .tint(KuberPalette.brass)
            .onAppear {
                if webAddress.isEmpty { webAddress = UserDefaults.standard.string(forKey: "web-base-url") ?? "" }
                if coreAddress.isEmpty { coreAddress = api.baseURL.absoluteString }
            }
            .onChange(of: api.pendingPairingLink, initial: true) { _, _ in
                consumePendingLink()
            }
            .onChange(of: isPairing) { _, pairing in
                if !pairing { consumePendingLink() }
            }
            .sheet(isPresented: $showScanner) {
                NavigationStack {
                    QRScannerView { raw in
                        showScanner = false
                        handleScan(raw)
                    }
                    .ignoresSafeArea()
                    .navigationTitle("Scan pairing code")
                    .navigationBarTitleDisplayMode(.inline)
                    .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Cancel") { showScanner = false } } }
                }
            }
        }
    }

    private func consumePendingLink() {
        guard !isPairing, let link = api.pendingPairingLink else { return }
        api.pendingPairingLink = nil
        apply(link)
    }

    /// Fills the form from a pairing link. A link that names the current core (or none) pairs at
    /// once; one that names a different core fills it in and waits for the person to confirm, so a
    /// stray QR code can't quietly point this phone at another server.
    private func apply(_ link: PairingLink.Fields) {
        error = nil
        tenantId = link.tenant
        code = link.code
        if let core = link.core, core.absoluteString != api.baseURL.absoluteString {
            coreAddress = core.absoluteString
            showAdvanced = true
            pendingCoreHost = core.host ?? core.absoluteString
            return
        }
        pendingCoreHost = nil
        Task { await pair() }
    }

    private func handleScan(_ raw: String) {
        guard !isPairing else { return }
        guard let fields = PairingLink.parse(raw) else {
            error = "That QR code isn't a Q-Kuber pairing code."
            return
        }
        apply(fields)
    }

    private func pair() async {
        guard !isPairing else { return }
        error = nil
        let tenant = tenantId.trimmingCharacters(in: .whitespacesAndNewlines)
        let pairingCode = code.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !tenant.isEmpty, !pairingCode.isEmpty else {
            error = "Enter a tenant and pairing code."
            return
        }
        let core = coreAddress.trimmingCharacters(in: .whitespacesAndNewlines)
        let web = webAddress.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let coreURL = core.isEmpty ? api.baseURL : ConnectionSettings.parseAddress(core) else {
            error = "Enter a valid HTTP or HTTPS core address without credentials, a query or a fragment."
            return
        }
        let webURL = web.isEmpty ? nil : ConnectionSettings.parseAddress(web)
        guard web.isEmpty || webURL != nil else {
            error = "Enter a valid HTTP or HTTPS web workspace address without credentials, a query or a fragment."
            return
        }
        isPairing = true
        pendingCoreHost = nil
        defer { isPairing = false }
        do {
            _ = try await api.pair(tenantId: tenant, code: pairingCode,
                                    deviceName: deviceName.isEmpty ? "iPhone" : deviceName, core: coreURL, web: webURL)
            onPaired?()
        } catch {
            self.error = error.localizedDescription
        }
    }
}
