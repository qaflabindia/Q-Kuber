import Foundation

// Run from the repository root with:
// xcrun swiftc -swift-version 6 ios/Kuber/Kuber/RequestTarget.swift ios/Kuber/Tests/RequestTargetTests.swift -o /tmp/kuber-request-tests
// /tmp/kuber-request-tests
@main
enum RequestTargetTests {
    static func main() throws {
        let base = URL(string: "https://core.example:8080")!
        let route = "/v1/tenants/demo/groups/group-1/reporting-steps"
        let filtered = try RequestTarget(baseURL: base, path: route + "?periodEnd=2027-03-31")
        let components = URLComponents(url: filtered.url, resolvingAgainstBaseURL: false)!
        precondition(components.path == route)
        precondition(components.queryItems == [URLQueryItem(name: "periodEnd", value: "2027-03-31")])
        precondition(filtered.path == route + "?periodEnd=2027-03-31")
        precondition(filtered.url.absoluteString == base.absoluteString + filtered.path)

        let unfiltered = try RequestTarget(baseURL: base, path: route)
        precondition(unfiltered.path == route && unfiltered.url.query == nil)

        // Encoded separators and literal percent signs must survive once, including in signatures.
        for value in ["group/child", "group?x=1#anchor", "50% complete", "தமிழ்", "2027-03-31&other=1", "a+b"] {
            let encoded = RequestTarget.encodeSegment(value)
            let target = try RequestTarget(baseURL: base, path: "/groups/" + encoded + "?periodEnd=" + encoded)
            let parts = URLComponents(url: target.url, resolvingAgainstBaseURL: false)!
            precondition(parts.percentEncodedPath == "/groups/" + encoded)
            precondition(parts.queryItems == [URLQueryItem(name: "periodEnd", value: value)])
            precondition(target.path == parts.percentEncodedPath + "?" + parts.percentEncodedQuery!)
        }

        let prefixed = try RequestTarget(baseURL: URL(string: "https://core.example/proxy/?old=1#old")!, path: route)
        precondition(prefixed.path == "/proxy" + route)
        precondition(prefixed.url.query == nil && prefixed.url.fragment == nil)
        for invalid in ["relative/path", "//other.example/path", "/path#fragment"] {
            do {
                _ = try RequestTarget(baseURL: base, path: invalid)
                preconditionFailure("Accepted invalid target: \(invalid)")
            } catch let error as URLError {
                precondition(error.code == .badURL)
            }
        }
        print("RequestTarget regression checks passed")
    }
}
