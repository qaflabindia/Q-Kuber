import SwiftUI

@main
struct KuberApp: App {
    @StateObject private var api = APIClient.shared

    init() { KuberChrome.apply() }

    var body: some Scene {
        WindowGroup {
            RootView()
                .environmentObject(api)
                .onOpenURL { url in
                    if let fields = PairingLink.parse(url.absoluteString) { api.pendingPairingLink = fields }
                }
        }
    }
}

/// Pairing gates everything else: unpaired, the app shows only the pairing screen; paired, the
/// shared workspace plus native task monitoring, intake, review, voice and reports.
struct RootView: View {
    @EnvironmentObject private var api: APIClient
    @Environment(\.scenePhase) private var scenePhase
    @State private var addingFromLink = false

    var body: some View {
        ZStack {
            KuberBackground()
            if api.pairings.isEmpty {
                PairingView()
            } else if api.paired == nil {
                // Paired with one or more tenants but not connected: choose one and Connect.
                TenantListView()
            } else if api.profile == nil {
                // Not yet confirmed by the core: say so, instead of tabs that load forever.
                DeviceLinkGateView()
            } else {
                tabs
            }
        }
        .tint(KuberPalette.brass)
        .task(id: api.paired?.deviceId) { await api.verifyLink() }
        // A kuber://pair link opened while already paired adds that tenant.
        .onChange(of: api.pendingPairingLink) { _, link in
            if link != nil, !api.pairings.isEmpty { addingFromLink = true }
        }
        .sheet(isPresented: $addingFromLink) {
            PairingView(onPaired: { addingFromLink = false }, onCancel: { api.pendingPairingLink = nil; addingFromLink = false })
        }
        .onChange(of: scenePhase) { _, phase in
            if phase == .active, api.paired != nil { Task { await api.verifyLink() } }
        }
    }

    private var tabs: some View {
                TabView {
                    WebWorkspaceView()
                        .id("web|\(api.paired?.deviceId ?? "")")
                        .tabItem { Label("Workspace", systemImage: "square.grid.2x2") }
                    TaskMonitorView()
                        .id("\(api.baseURL.absoluteString)|\(api.paired?.deviceId ?? "")")
                        .tabItem { Label("Tasks", systemImage: "list.bullet.clipboard") }
                    InboxView()
                        .id("inbox|\(api.baseURL.absoluteString)|\(api.paired?.deviceId ?? "")")
                        .tabItem { Label("Inbox", systemImage: "tray.full") }
                    ScanView()
                        .tabItem { Label("Scan", systemImage: "camera.viewfinder") }
                    MessageCaptureView()
                        .tabItem { Label("Capture", systemImage: "message.badge.filled.fill") }
                    ReviewView()
                        .tabItem { Label("Review", systemImage: "checklist") }
                    CombinedReportingView()
                        .tabItem { Label("Reports", systemImage: "chart.bar.xaxis") }
                    TenantListView()
                        .tabItem { Label("Tenants", systemImage: "building.2") }
                }
                // Every tab starts afresh for the connected tenant: nothing carries over from another.
                .id("tabs|\(api.paired?.deviceId ?? "")")
                .tint(KuberPalette.brass)
                .safeAreaInset(edge: .top, spacing: 0) {
                    if case .unreachable(let message) = api.link {
                        Label(message, systemImage: "wifi.exclamationmark")
                            .font(.footnote)
                            .lineLimit(2)
                            .padding(.horizontal, 14).padding(.vertical, 8)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(.orange.opacity(0.18))
                            .onTapGesture { Task { await api.verifyLink() } }
                    }
                }
    }
}
