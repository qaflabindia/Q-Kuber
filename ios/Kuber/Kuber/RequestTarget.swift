import Foundation

/// Builds the wire URL and assertion target together so encoding cannot invalidate the signature.
struct RequestTarget {
    let url: URL
    let path: String

    init(baseURL: URL, path: String) throws {
        guard var endpoint = URLComponents(url: baseURL, resolvingAgainstBaseURL: false),
              let route = URLComponents(string: path), path.hasPrefix("/"),
              route.host == nil, route.fragment == nil else { throw URLError(.badURL) }
        let prefix = endpoint.percentEncodedPath.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        endpoint.percentEncodedPath = (prefix.isEmpty ? "" : "/" + prefix) + route.percentEncodedPath
        endpoint.percentEncodedQuery = route.percentEncodedQuery
        endpoint.fragment = nil
        guard let url = endpoint.url else { throw URLError(.badURL) }
        self.url = url
        self.path = endpoint.percentEncodedPath + (endpoint.percentEncodedQuery.map { "?" + $0 } ?? "")
    }

    static func encodeSegment(_ value: String) -> String {
        let allowed = CharacterSet.urlPathAllowed.subtracting(CharacterSet(charactersIn: "/?#%&=+"))
        return value.addingPercentEncoding(withAllowedCharacters: allowed) ?? value
    }
}
