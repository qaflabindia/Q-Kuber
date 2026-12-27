import SwiftUI

/// Shown in place of the tabs until the core has answered for this device: while the first check
/// runs, and when the core can't be reached. The tabs would otherwise sit on endless spinners and a
/// blank workspace with nothing saying why.
struct DeviceLinkGateView: View {
    @EnvironmentObject private var api: APIClient
    @State private var showSettings = false

    var body: some View {
        VStack(spacing: 22) {
            Spacer()
            VStack(alignment: .leading, spacing: 14) {
                Text("Q-KUBER")
                    .font(.caption.weight(.semibold)).tracking(3)
                    .foregroundStyle(KuberPalette.brass)
                switch api.link {
                case .checking, .linked:
                    HStack(spacing: 12) {
                        ProgressView().tint(KuberPalette.brass)
                        Text("Connecting to your workspace\u{2026}").font(.title3.weight(.semibold))
                    }
                case .unreachable(let message):
                    Text("Can't reach your workspace").font(.title2.weight(.semibold))
                    Text(message).font(.callout).foregroundStyle(.secondary)
                    Text("Check that this iPhone is on the same Wi-Fi as the Mac running Q-Kuber, and that the address below is right.")
                        .font(.footnote).foregroundStyle(.secondary)
                }
                DeviceFacts()
            }
            .padding(22)
            .frame(maxWidth: .infinity, alignment: .leading)
            .kuberGlassCard()

            if case .unreachable = api.link {
                VStack(spacing: 12) {
                    Button("Try again") { Task { await api.verifyLink() } }
                        .buttonStyle(KuberPrimaryButtonStyle())
                    Button("Connection settings") { showSettings = true }
                        .buttonStyle(KuberSecondaryButtonStyle())
                    Button("Choose another tenant") { api.disconnect() }
                        .foregroundStyle(.secondary)
                }
            }
            Spacer()
        }
        .padding(.horizontal, 20)
        .sheet(isPresented: $showSettings) { DeviceSettingsView() }
    }
}

/// Tenant, member and address, for the gate and the settings sheet.
private struct DeviceFacts: View {
    @EnvironmentObject private var api: APIClient

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if let device = api.paired {
                fact("Workspace", device.tenantId)
                fact("Signed in as", api.profile?.displayName ?? device.principal)
            }
            fact("Address", api.baseURL.absoluteString)
        }
        .font(.footnote)
        .padding(.top, 4)
    }

    private func fact(_ label: String, _ value: String) -> some View {
        HStack(alignment: .firstTextBaseline) {
            Text(label).foregroundStyle(.secondary).frame(width: 96, alignment: .leading)
            Text(value).textSelection(.enabled).lineLimit(2)
        }
    }
}

/// This iPhone's link to Q-Kuber: the member and workspace the core reports for the device, its
/// books and permissions, the addresses it uses, and the ways to change them or unpair.
struct DeviceSettingsView: View {
    @EnvironmentObject private var api: APIClient
    @Environment(\.dismiss) private var dismiss
    @State private var coreAddress = ""
    @State private var webAddress = ""
    @State private var error: String?
    @State private var confirmUnpair = false

    var body: some View {
        NavigationStack {
            Form {
                Group {
                Section("Connection") {
                    HStack {
                        Text("Status")
                        Spacer()
                        switch api.link {
                        case .linked: Label("Connected", systemImage: "checkmark.circle.fill").foregroundStyle(.green)
                        case .checking: ProgressView()
                        case .unreachable: Label("Not reachable", systemImage: "exclamationmark.triangle.fill").foregroundStyle(.orange)
                        }
                    }
                    if case .unreachable(let message) = api.link {
                        Text(message).font(.footnote).foregroundStyle(.secondary)
                    }
                    Button("Check now") { Task { await api.verifyLink() } }
                }
                if let device = api.paired {
                    Section("Profile") {
                        row("Name", api.profile?.displayName ?? "\u{2014}")
                        row("Member", device.principal)
                        row("Role", api.profile?.role ?? device.role)
                        row("Workspace", device.tenantId)
                        row("Books", (device.books ?? device.workspaceBooks)?.joined(separator: ", ") ?? "All books")
                        row("Book in use", device.bookId)
                        if let permissions = api.profile?.permissions {
                            row("Permissions", "\(permissions.count)")
                        }
                        row("Device", device.deviceId)
                    }
                }
                Section {
                    TextField("Core address", text: $coreAddress)
                        .textInputAutocapitalization(.never).autocorrectionDisabled().keyboardType(.URL)
                    TextField("Web workspace address (optional)", text: $webAddress, prompt: Text(api.webBaseURL.absoluteString))
                        .textInputAutocapitalization(.never).autocorrectionDisabled().keyboardType(.URL)
                    Button("Save and reconnect") { save() }
                } header: {
                    Text("Addresses")
                } footer: {
                    Text("Q-Kuber's server is https://qkuber.com. Leave the web address empty to use the same one.")
                }
                if let error {
                    Section { Text(error).foregroundStyle(.red) }
                }
                Section {
                    Button("Switch tenant") { api.disconnect(); dismiss() }
                    Button("Remove this tenant from this iPhone", role: .destructive) { confirmUnpair = true }
                }
                }
                .kuberRows()
            }
            .kuberScreen()
            .navigationTitle("This iPhone")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
            .tint(KuberPalette.brass)
            .onAppear {
                coreAddress = api.baseURL.absoluteString
                webAddress = UserDefaults.standard.string(forKey: "web-base-url") ?? ""
            }
            .confirmationDialog("Remove \(api.paired?.tenantId ?? "this tenant") from this iPhone?", isPresented: $confirmUnpair, titleVisibility: .visible) {
                Button("Remove", role: .destructive) { api.forgetDevice(); dismiss() }
            } message: {
                Text("Your other tenants stay paired. To use this tenant here again, pair it again from its web workspace.")
            }
        }
    }

    private func row(_ label: String, _ value: String) -> some View {
        HStack(alignment: .firstTextBaseline) {
            Text(label)
            Spacer()
            Text(value).foregroundStyle(.secondary).multilineTextAlignment(.trailing).textSelection(.enabled)
        }
    }

    private func save() {
        error = nil
        guard let core = ConnectionSettings.parseAddress(coreAddress) else {
            error = "Enter a valid HTTP or HTTPS core address without credentials, a query or a fragment."
            return
        }
        let web = webAddress.trimmingCharacters(in: .whitespacesAndNewlines)
        let webURL = web.isEmpty ? nil : ConnectionSettings.parseAddress(web)
        guard web.isEmpty || webURL != nil else {
            error = "Enter a valid HTTP or HTTPS web workspace address without credentials, a query or a fragment."
            return
        }
        api.setBaseURL(core)
        api.setWebBaseURL(webURL)
        Task { await api.verifyLink() }
    }
}

/// The tenants this iPhone is paired with. Pick one and Connect; Q-Kuber then loads that tenant's
/// data only. A tenant is added by pairing from its own web workspace (Pair a device, then scan).
struct TenantListView: View {
    @EnvironmentObject private var api: APIClient
    @State private var adding = false
    @State private var connecting: String?
    @State private var removing: PairedDevice?
    @State private var showDevice = false

    var body: some View {
        NavigationStack {
            List {
                Group {
                if let reason = api.unpairedReason {
                    Section { Label(reason, systemImage: "exclamationmark.triangle.fill").foregroundStyle(.orange) }
                }
                Section {
                    ForEach(api.pairings, id: \.deviceId) { device in
                        row(device)
                            .swipeActions { Button("Remove", role: .destructive) { removing = device } }
                    }
                } header: {
                    Text("Your tenants")
                } footer: {
                    Text("Each tenant is paired separately and opens only its own data. To add one, open that tenant on the web, tap \u{201c}Pair a device\u{201d} in Settings \u{2192} Members, and scan its QR code with Add a tenant.")
                }
                Section {
                    Button { adding = true } label: { Label("Add a tenant", systemImage: "qrcode.viewfinder") }
                }
                }
                .kuberRows()
            }
            .kuberScreen()
            .navigationTitle("Tenants")
            .toolbar {
                // This iPhone's profile and connection (moved here from the Workspace tab, which has no native bar).
                ToolbarItem(placement: .topBarTrailing) {
                    Button { showDevice = true } label: { Label("This iPhone", systemImage: "person.crop.circle") }
                        .accessibilityLabel("This iPhone's Q-Kuber profile and connection")
                }
            }
            .sheet(isPresented: $showDevice) { DeviceSettingsView() }
            .tint(KuberPalette.brass)
            .sheet(isPresented: $adding) {
                PairingView(onPaired: { adding = false }, onCancel: { adding = false })
            }
            .confirmationDialog("Remove \(removing?.tenantId ?? "") from this iPhone?", isPresented: Binding(get: { removing != nil }, set: { if !$0 { removing = nil } }), titleVisibility: .visible) {
                Button("Remove", role: .destructive) { if let removing { api.remove(removing) }; removing = nil }
            } message: {
                Text("To use it here again, pair it again from its web workspace.")
            }
        }
    }

    private func row(_ device: PairedDevice) -> some View {
        let isConnected = api.paired?.deviceId == device.deviceId
        return HStack(spacing: 12) {
            Image(systemName: "building.2").foregroundStyle(KuberPalette.brass)
            VStack(alignment: .leading, spacing: 3) {
                Text(device.tenantId).font(.headline)
                Text("\(device.principal) \u{00b7} \(device.role)").font(.footnote).foregroundStyle(.secondary).lineLimit(1)
                if let core = device.coreURL.flatMap(URL.init(string:))?.host { Text(core).font(.caption).foregroundStyle(.tertiary) }
            }
            Spacer()
            if isConnected {
                Label("Connected", systemImage: "checkmark.circle.fill").labelStyle(.iconOnly).foregroundStyle(.green)
                    .accessibilityLabel("Connected")
            } else if connecting == device.deviceId {
                ProgressView()
            } else {
                Button("Connect") {
                    connecting = device.deviceId
                    Task { await api.connect(to: device); connecting = nil }
                }
                .buttonStyle(KuberPrimaryButtonStyle(compact: true))
                .disabled(connecting != nil)
            }
        }
        .padding(.vertical, 4)
    }
}
