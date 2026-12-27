import Foundation

enum ConnectionSettings {
    static func parseAddress(_ raw: String) -> URL? {
        let value = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let parts = URLComponents(string: value),
              let scheme = parts.scheme?.lowercased(), ["http", "https"].contains(scheme),
              let host = parts.host, !host.isEmpty,
              host.rangeOfCharacter(from: .whitespacesAndNewlines.union(.controlCharacters)) == nil,
              parts.user == nil, parts.password == nil,
              parts.query == nil, parts.fragment == nil,
              parts.port.map({ (1...65535).contains($0) }) ?? true else { return nil }
        return parts.url
    }

    static func workspaceURL(core: URL, override: String?) -> URL {
        if let override, let url = parseAddress(override) { return url }
        // The local development stack serves core on 8080 and the web app on HTTP 3000 on the Mac
        // itself (the Simulator); a phone on the network reaches the web app through the stack's
        // HTTPS entry on 3443 instead, so its session cookie never crosses the network in clear.
        guard core.port == 8080 else { return core }
        var parts = URLComponents(url: core, resolvingAgainstBaseURL: false)!
        let local = ["localhost", "127.0.0.1", "::1"].contains(core.host?.lowercased() ?? "")
        parts.scheme = local ? "http" : "https"
        parts.port = local ? 3000 : 3443
        return parts.url!
    }

    /// Where the Workspace tab starts. Signed out, the web app serves its public home page at "/",
    /// which the app cannot sign in from; `/signin` asks for sign-in, or goes on to "/" when the
    /// session is still good.
    static func webEntry(_ base: URL) -> URL { base.appendingPathComponent("signin") }

    /// Reloading "/" (or nothing) goes through `webEntry`; any other page reloads in place.
    static func reloadsThroughEntry(current: URL?, base: URL) -> Bool {
        guard let current else { return true }
        let path = current.path
        return current.host?.lowercased() == base.host?.lowercased() && (path.isEmpty || path == "/")
    }
}
