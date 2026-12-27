import Foundation

// Run from the repository root with:
// xcrun swiftc -swift-version 6 ios/Kuber/Kuber/ConnectionSettings.swift ios/Kuber/Kuber/PairingLink.swift ios/Kuber/Tests/ConnectionSettingsTests.swift -o /tmp/kuber-connection-tests
// /tmp/kuber-connection-tests
@main
enum ConnectionSettingsTests {
    static func main() {
        for address in ["https://kuber.example", "http://localhost:8080", "https://192.168.0.114:8080", "https://[::1]:8080", "https://kuber.example/core/"] {
            precondition(ConnectionSettings.parseAddress(address) != nil, address)
        }
        for address in ["", "localhost:8080", "/relative", "file:///tmp/data", "ftp://kuber.example", "https://", "https://bad host", "https://user:password@kuber.example", "https://kuber.example?tenant=other", "https://kuber.example#part", "https://kuber.example:0", "https://kuber.example:65536"] {
            precondition(ConnectionSettings.parseAddress(address) == nil, address)
        }
        let deployed = URL(string: "https://kuber.example")!
        precondition(ConnectionSettings.parseAddress(" \nhttps://kuber.example\n ") == deployed)
        precondition(ConnectionSettings.workspaceURL(core: deployed, override: nil) == deployed)
        let prefixed = URL(string: "https://kuber.example/workspace/")!
        precondition(ConnectionSettings.workspaceURL(core: prefixed, override: nil) == prefixed)
        let customPort = URL(string: "https://kuber.example:8443")!
        precondition(ConnectionSettings.workspaceURL(core: customPort, override: nil) == customPort)
        precondition(ConnectionSettings.workspaceURL(core: deployed, override: "https://web.example/app").absoluteString == "https://web.example/app")
        precondition(ConnectionSettings.workspaceURL(core: deployed, override: "bad value") == deployed)
        let devCore = URL(string: "https://localhost:8080")!
        precondition(ConnectionSettings.workspaceURL(core: devCore, override: nil).absoluteString == "http://localhost:3000")
        precondition(ConnectionSettings.workspaceURL(core: devCore, override: "https://dev.example").absoluteString == "https://dev.example")
        // A phone on the network: the stack's HTTPS web entry, never plain HTTP across the network.
        precondition(ConnectionSettings.workspaceURL(core: URL(string: "https://kuber-mac.local:8080")!, override: nil).absoluteString == "https://kuber-mac.local:3443")
        precondition(ConnectionSettings.workspaceURL(core: URL(string: "https://192.168.0.114:8080")!, override: nil).absoluteString == "https://192.168.0.114:3443")
        precondition(ConnectionSettings.workspaceURL(core: URL(string: "https://127.0.0.1:8080")!, override: nil).absoluteString == "http://127.0.0.1:3000")

        // Both system URL opening and the scanner use this parser.
        precondition(PairingLink.parse("kuber://pair?tenant=demo&code=one-time") == .init(tenant: "demo", code: "one-time"))
        precondition(PairingLink.parse("demo|one-time") == .init(tenant: "demo", code: "one-time"))
        precondition(PairingLink.parse("kuber://pair?tenant=demo&code=") == nil)
        precondition(PairingLink.parse("https://unrelated.example") == nil)
        // A pairing QR may carry the core address devices should use; a bad one is ignored, not trusted.
        precondition(PairingLink.parse("kuber://pair?tenant=demo&code=one-time&core=https%3A%2F%2FMac.local%3A8080")?.core?.absoluteString == "https://Mac.local:8080")
        precondition(PairingLink.parse("kuber://pair?tenant=demo&code=one-time&core=ftp%3A%2F%2Fevil")?.core == nil)
        precondition(PairingLink.parse("kuber://pair?tenant=demo&code=one-time&core=ftp%3A%2F%2Fevil")?.code == "one-time")
        // The Workspace tab enters through sign-in, so a signed-out phone never stops on the public page.
        let web = URL(string: "https://kuber.example")!
        precondition(ConnectionSettings.webEntry(web).absoluteString == "https://kuber.example/signin")
        precondition(ConnectionSettings.reloadsThroughEntry(current: nil, base: web))
        precondition(ConnectionSettings.reloadsThroughEntry(current: URL(string: "https://kuber.example/"), base: web))
        precondition(!ConnectionSettings.reloadsThroughEntry(current: URL(string: "https://kuber.example/reports"), base: web))
        precondition(!ConnectionSettings.reloadsThroughEntry(current: URL(string: "https://other.example/"), base: web))
        print("Connection settings and pairing link checks passed")
    }
}
