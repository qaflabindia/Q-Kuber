import Foundation

/// The `kuber://pair?tenant=…&code=…[&core=…]` link the "Invite someone" page's QR encodes
/// (`apps/web/src/routes/settings/members`), shared by both the in-app scanner and the app's own
/// URL scheme (opening the link from the system Camera app, Messages, etc. works the same way).
enum PairingLink {
    struct Fields: Equatable {
        let tenant: String
        let code: String
        /// The core address devices should use, when the web app knows it (`KUBER_DEVICE_CORE_URL`).
        var core: URL? = nil
    }

    static func parse(_ raw: String) -> Fields? {
        if let url = URL(string: raw), url.scheme?.lowercased() == "kuber", url.host == "pair",
           let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems,
           let tenant = items.first(where: { $0.name == "tenant" })?.value, !tenant.isEmpty,
           let code = items.first(where: { $0.name == "code" })?.value, !code.isEmpty {
            let core = items.first(where: { $0.name == "core" })?.value.flatMap(ConnectionSettings.parseAddress)
            return Fields(tenant: tenant, code: code, core: core)
        }
        // Lenient fallback for a QR that isn't the web app's own (e.g. hand-typed "tenant|code").
        let parts = raw.split(separator: "|", maxSplits: 1).map(String.init)
        if parts.count == 2, !parts[0].isEmpty, !parts[1].isEmpty { return Fields(tenant: parts[0], code: parts[1]) }
        return nil
    }
}
