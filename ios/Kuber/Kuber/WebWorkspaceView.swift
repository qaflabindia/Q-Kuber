import SwiftUI
import WebKit

/// Full Q-Kuber product surface on iOS.
///
/// Q-Kuber's web shell is already the source of truth for the complete role-aware product surface.
/// Keeping that shell in a WKWebView gives the phone the same routes and controls as desktop while
/// the native tabs retain the device-keyed scan and review workflows. This also prevents mobile
/// feature drift: adding a web route makes it available here automatically.
///
/// Signing in: iOS lets an app's web view use passkeys only for the app's associated domains, so
/// when the web shell sends this view to its sign-in page, the device signs in with its own key
/// instead — it asks the core for a one-time code (`APIClient.webSignInCode`) and posts it to the
/// web app's `/signin/device`, which starts a session bound to this device.
struct WebWorkspaceView: View {
    @EnvironmentObject private var api: APIClient
    @State private var reloadToken = UUID()
    @State private var signInError: String?
    /// The home chat's mic button (web page → `kuberVoice` message) opens the voice conversation over it.
    @State private var showVoice = false

    var body: some View {
        // One header only: the web page's own top bar (menu, page name, help, search). The native
        // navigation bar is left out so the phone does not show "Q-Kuber" twice; pull down to reload,
        // and this iPhone's profile is under the Tenants tab.
        KuberWebView(url: api.webBaseURL, reloadToken: reloadToken,
                     signInCode: { try await api.webSignInCode() },
                     onSignInError: { signInError = $0 },
                     onVoice: { showVoice = true })
            // The page runs under the status bar; its top bar pads itself by env(safe-area-inset-top).
            .ignoresSafeArea(edges: .top)
            // The strip behind the tab bar takes the app's ground colour, not the system's black or white.
            .background { KuberPalette.ink0.ignoresSafeArea() }
            .safeAreaInset(edge: .bottom) {
                if let signInError {
                    Button { self.signInError = nil; reloadToken = UUID() } label: {
                        Label(signInError, systemImage: "arrow.clockwise")
                            .font(.footnote)
                            .foregroundStyle(.red)
                            .multilineTextAlignment(.leading)
                    }
                    .buttonStyle(.plain)
                    .padding(10)
                    .frame(maxWidth: .infinity)
                    .background(.ultraThinMaterial)
                    .accessibilityHint("Reloads the workspace")
                }
            }
            .fullScreenCover(isPresented: $showVoice) {
                VoiceConversationView(voiceOnly: true, onClose: { showVoice = false })
                    .id("voice|\(api.baseURL.absoluteString)|\(api.paired?.deviceId ?? "")")
            }
    }
}

private struct KuberWebView: UIViewRepresentable {
    let url: URL
    let reloadToken: UUID
    let signInCode: @MainActor () async throws -> (tenant: String, code: String)
    let onSignInError: @MainActor (String?) -> Void
    var onVoice: @MainActor () -> Void = {}

    func makeCoordinator() -> Coordinator { Coordinator(signInCode: signInCode, onSignInError: onSignInError, onVoice: onVoice) }

    func makeUIView(context: Context) -> WKWebView {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .default()
        configuration.allowsInlineMediaPlayback = true
        // The page's mic button asks the app to open voice (only the workspace's own pages, checked in the handler).
        configuration.userContentController.add(context.coordinator, name: "kuberVoice")
        let webView = WKWebView(frame: .zero, configuration: configuration)
        webView.navigationDelegate = context.coordinator
        webView.isOpaque = false
        webView.backgroundColor = UIColor(KuberPalette.ink0)
        webView.scrollView.backgroundColor = UIColor(KuberPalette.ink0)
        context.coordinator.webView = webView
        context.coordinator.workspaceURL = url
        context.coordinator.lastReloadToken = reloadToken
        webView.allowsBackForwardNavigationGestures = true
        webView.scrollView.contentInsetAdjustmentBehavior = .never
        let refresh = UIRefreshControl()
        refresh.addTarget(context.coordinator, action: #selector(Coordinator.pulledToReload(_:)), for: .valueChanged)
        webView.scrollView.refreshControl = refresh
        webView.load(URLRequest(url: ConnectionSettings.webEntry(url)))
        return webView
    }

    func updateUIView(_ webView: WKWebView, context: Context) {
        if context.coordinator.workspaceURL != url {
            context.coordinator.workspaceURL = url
            context.coordinator.lastReloadToken = reloadToken
            context.coordinator.lastAttempt = nil
            webView.load(URLRequest(url: ConnectionSettings.webEntry(url)))
        } else if context.coordinator.lastReloadToken != reloadToken {
            context.coordinator.lastReloadToken = reloadToken
            context.coordinator.lastAttempt = nil
            context.coordinator.reload(webView)
        }
    }

    @MainActor
    final class Coordinator: NSObject, WKNavigationDelegate, WKScriptMessageHandler {
        var workspaceURL: URL?
        var lastReloadToken: UUID?
        weak var webView: WKWebView?
        /// When this view last tried a device sign-in: at most one try per 30 s, so a refused code
        /// cannot loop between the sign-in page and the core.
        var lastAttempt: Date?
        private let signInCode: @MainActor () async throws -> (tenant: String, code: String)
        private let onSignInError: @MainActor (String?) -> Void
        private let onVoice: @MainActor () -> Void

        init(signInCode: @escaping @MainActor () async throws -> (tenant: String, code: String), onSignInError: @escaping @MainActor (String?) -> Void,
             onVoice: @escaping @MainActor () -> Void) {
            self.signInCode = signInCode
            self.onSignInError = onSignInError
            self.onVoice = onVoice
        }

        /// The home chat's mic button. Accepted only from the workspace's own host, never from another page.
        func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
            guard message.name == "kuberVoice", let base = workspaceURL,
                  message.frameInfo.isMainFrame,
                  message.frameInfo.securityOrigin.host.lowercased() == base.host?.lowercased() else { return }
            onVoice()
        }

        /// Pull down on the page to reload it (the workspace has no native toolbar).
        @objc func pulledToReload(_ control: UIRefreshControl) {
            lastAttempt = nil
            onSignInError(nil)
            guard let webView else { control.endRefreshing(); return }
            reload(webView)
        }

        /// Reloads the page. The home page goes through the entry address instead, so an ended
        /// session signs in again rather than showing the public home page.
        func reload(_ webView: WKWebView) {
            if let workspaceURL, ConnectionSettings.reloadsThroughEntry(current: webView.url, base: workspaceURL) {
                webView.load(URLRequest(url: ConnectionSettings.webEntry(workspaceURL)))
            } else {
                webView.reload()
            }
        }

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            webView.scrollView.refreshControl?.endRefreshing()
            guard let current = webView.url, let base = workspaceURL,
                  current.host?.lowercased() == base.host?.lowercased(), current.port == base.port,
                  current.path == "/signin" else {
                if webView.url?.path != "/signin" { onSignInError(nil) }
                return
            }
            if let lastAttempt, Date().timeIntervalSince(lastAttempt) < 30 { return }
            lastAttempt = Date()
            Task { @MainActor in
                do {
                    let handoff = try await signInCode()
                    var request = URLRequest(url: base.appendingPathComponent("signin/device"))
                    request.httpMethod = "POST"
                    request.setValue("application/json", forHTTPHeaderField: "content-type")
                    request.httpBody = try JSONSerialization.data(withJSONObject: ["tenant": handoff.tenant, "code": handoff.code])
                    webView.load(request)
                } catch {
                    onSignInError("Couldn't sign in this device: \(error.localizedDescription)")
                }
            }
        }

        /// A page that can't load says so (with the address) instead of leaving the tab blank.
        func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
            webView.scrollView.refreshControl?.endRefreshing()
            report(error)
        }

        func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
            webView.scrollView.refreshControl?.endRefreshing()
            report(error)
        }

        private func report(_ error: Error) {
            let ns = error as NSError
            if ns.domain == NSURLErrorDomain && ns.code == NSURLErrorCancelled { return }
            // "Frame load interrupted": a navigation replaced by another one (e.g. a redirect), not a failure.
            if ns.domain == "WebKitErrorDomain" && ns.code == 102 { return }
            onSignInError("Couldn't open the workspace at \(workspaceURL?.absoluteString ?? "the web address"): \(error.localizedDescription). Tap here or pull down to try again.")
        }

        /// The local stack's HTTPS entry uses Q-Kuber's own CA, pinned exactly as `APIClient` pins it.
        func webView(_ webView: WKWebView, didReceive challenge: URLAuthenticationChallenge,
                     completionHandler: @escaping @MainActor (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
            guard challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust,
                  let trust = challenge.protectionSpace.serverTrust else {
                completionHandler(.performDefaultHandling, nil)
                return
            }
            if DevTrust.accepts(trust) { completionHandler(.useCredential, URLCredential(trust: trust)) }
            else { completionHandler(.cancelAuthenticationChallenge, nil) }
        }
    }
}

/// Clears the Workspace tab's web session (cookies and site data) so that, after switching tenant,
/// the web view signs in again as the newly connected tenant's member, never the previous one's.
@MainActor
enum WebSessionReset {
    static func clear() async {
        let store = WKWebsiteDataStore.default()
        await store.removeData(ofTypes: WKWebsiteDataStore.allWebsiteDataTypes(), modifiedSince: .distantPast)
    }
}
