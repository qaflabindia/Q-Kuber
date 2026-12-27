import Foundation
import CryptoKit

enum APIError: Error, LocalizedError {
    case notPaired
    case server(Int, String)
    case transport(String)
    case decoding

    var errorDescription: String? {
        switch self {
        case .notPaired: return "Pair this device with a Q-Kuber workspace first."
        case .server(_, let message): return message
        case .transport(let message): return message
        case .decoding: return "Q-Kuber sent something this app could not read."
        }
    }
}

/// Talks to the Q-Kuber core directly (Phase 3: native apps bypass the web BFF entirely, since a
/// phone is not a browser session) — every request after pairing is signed with the device's own
/// key (`KeyManager`), never a shared secret, using the same claims shape and checks
/// `@kuber/auth`'s HMAC scheme uses, just verified per-device (`@kuber/auth/device`).
@MainActor
final class APIClient: ObservableObject, AgentTaskService, VoiceTurnService, RecurringProposalService, MessageCaptureService {
    static let shared = APIClient()
    private let session: URLSession
    /// The core's origin. Defaults to the Simulator's route to the host Mac running `./scripts/dev.sh`;
    /// change on the pairing screen for a device on the same network, or a deployed core.
    @Published var baseURL: URL
    /// The web shell is served by the same host as core on port 3000 during local development.
    /// A deployment can override this independently when its web and core origins differ.
    var webBaseURL: URL {
        ConnectionSettings.workspaceURL(core: baseURL, override: UserDefaults.standard.string(forKey: "web-base-url"))
    }

    /// The tenant this iPhone is connected to now: one of `pairings`, or nil while choosing.
    @Published private(set) var paired: PairedDevice?
    /// Every tenant this iPhone is paired with. Each is its own pairing, made from that tenant's web
    /// workspace ("Pair a device"); connecting to one never opens another tenant's data.
    @Published private(set) var pairings: [PairedDevice] = []
    /// Set from `KuberApp`'s `onOpenURL` when a `kuber://pair` link is opened outside the app
    /// (the system Camera app, Messages, …) — `PairingView` picks it up and pairs. Distinct from
    /// the in-app `QRScannerView`, which calls `PairingView`'s own handler directly.
    @Published var pendingPairingLink: PairingLink.Fields?
    /// Whether the core answered for this device at the last check (`verifyLink`).
    @Published private(set) var link: DeviceLinkState = .checking
    /// The member this device acts as, as the core reported it at the last successful check.
    @Published private(set) var profile: DeviceProfile?
    /// Why the app dropped a pairing (the core no longer knows this device), for the next screen.
    @Published var unpairedReason: String?

    /// Keychain items (the Keychain survives reinstalling the app; UserDefaults does not).
    private static let pairingsKey = "paired-devices"
    private static let activeKey = "active-device"
    /// Older builds kept a single pairing here; it is moved into `pairingsKey` on first launch.
    private static let legacyPairedKey = "paired-device"

    private init() {
        let config = URLSessionConfiguration.ephemeral
        // An unreachable address must fail in seconds and say so, not leave every screen loading.
        config.timeoutIntervalForRequest = 20
        config.waitsForConnectivity = false
        session = URLSession(configuration: config, delegate: LocalDevTrustDelegate(), delegateQueue: nil)
        // Q-Kuber's dev stack runs on the GCP VM behind https://qkuber.com (core under /v1 and
        // /device, the web app on the same address), for the Simulator and a real iPhone alike.
        // Editable on the pairing screen either way.
        let defaultBase = "https://qkuber.com"
        // Addresses saved before the move pointed at the Mac's local stack, which is gone; drop
        // them once so an unpaired app starts on the VM. A pairing keeps its own address.
        if UserDefaults.standard.integer(forKey: "server-default-version") < 2 {
            UserDefaults.standard.removeObject(forKey: "core-base-url")
            UserDefaults.standard.removeObject(forKey: "web-base-url")
            UserDefaults.standard.set(2, forKey: "server-default-version")
        }
        // qkuber.com replaced kuber.qli.org.in, which no longer resolves. A saved copy of the old
        // address overrides the default, so move it, in the settings and in every pairing.
        func moved(_ address: String?) -> String? {
            address?.replacingOccurrences(of: "//kuber.qli.org.in", with: "//qkuber.com")
        }
        for key in ["core-base-url", "web-base-url"] {
            if let saved = UserDefaults.standard.string(forKey: key) { UserDefaults.standard.set(moved(saved), forKey: key) }
        }
        var list: [PairedDevice] = []
        if let data = KeychainStore.get(Self.pairingsKey), let decoded = try? JSONDecoder().decode([PairedDevice].self, from: data) {
            list = decoded
        } else if let data = KeychainStore.get(Self.legacyPairedKey), let device = try? JSONDecoder().decode(PairedDevice.self, from: data) {
            list = [device]
        }
        var movedPairing = false
        for i in list.indices where moved(list[i].coreURL) != list[i].coreURL || moved(list[i].webURL) != list[i].webURL {
            list[i].coreURL = moved(list[i].coreURL)
            list[i].webURL = moved(list[i].webURL)
            movedPairing = true
        }
        let activeId = KeychainStore.get(Self.activeKey).flatMap { String(data: $0, encoding: .utf8) }
            ?? (list.count == 1 ? list.first?.deviceId : nil)
        let active = list.first { $0.deviceId == activeId }
        // The pairing's own core address wins over a leftover setting and the build's default.
        baseURL = active?.coreURL.flatMap(ConnectionSettings.parseAddress)
            ?? UserDefaults.standard.string(forKey: "core-base-url").flatMap(ConnectionSettings.parseAddress)
            ?? URL(string: defaultBase)!
        if let active { UserDefaults.standard.set(active.webURL, forKey: "web-base-url") }
        pairings = list
        paired = active
        if movedPairing || (KeychainStore.get(Self.pairingsKey) == nil && !list.isEmpty) { savePairings() }
        KeychainStore.remove(Self.legacyPairedKey)
    }

    func setBaseURL(_ url: URL) {
        baseURL = url
        UserDefaults.standard.set(url.absoluteString, forKey: "core-base-url")
        if var device = paired { device.coreURL = url.absoluteString; store(device) }
    }

    func setWebBaseURL(_ url: URL?) {
        UserDefaults.standard.set(url?.absoluteString, forKey: "web-base-url")
        if var device = paired { device.webURL = url?.absoluteString; store(device) }
    }

    // MARK: tenants: choose, connect, add, remove

    /// Connects to one of this iPhone's tenant pairings: its own core address, its own member and
    /// books. The Workspace tab's web session belongs to the previous tenant, so it is cleared and
    /// the web view signs in again as this tenant's member.
    func connect(to device: PairedDevice) async {
        guard let device = pairings.first(where: { $0.deviceId == device.deviceId }) else { return }
        await WebSessionReset.clear()
        profile = nil
        link = .checking
        unpairedReason = nil
        if let core = device.coreURL.flatMap(ConnectionSettings.parseAddress) {
            baseURL = core
            UserDefaults.standard.set(core.absoluteString, forKey: "core-base-url")
        }
        UserDefaults.standard.set(device.webURL, forKey: "web-base-url")
        paired = device
        KeychainStore.set(Data(device.deviceId.utf8), key: Self.activeKey)
        await verifyLink()
    }

    /// Leaves the current tenant (its pairing stays) and goes back to the tenant list.
    func disconnect() {
        paired = nil
        profile = nil
        link = .checking
        KeychainStore.remove(Self.activeKey)
        Task { await WebSessionReset.clear() }
    }

    /// Removes a tenant's pairing from this iPhone. Removing the connected one disconnects.
    func remove(_ device: PairedDevice) {
        if paired?.deviceId == device.deviceId {
            KeychainStore.remove(pendingTaskKey)
            disconnect()
        }
        pairings.removeAll { $0.deviceId == device.deviceId }
        savePairings()
    }

    /// Removes the connected tenant's pairing (the core no longer knows it, or the person asked).
    func forgetDevice() {
        if let paired { remove(paired) }
    }

    private func store(_ device: PairedDevice) {
        if paired?.deviceId == device.deviceId { paired = device }
        if let i = pairings.firstIndex(where: { $0.deviceId == device.deviceId }) { pairings[i] = device } else { pairings.append(device) }
        savePairings()
    }

    private func savePairings() {
        if let encoded = try? JSONEncoder().encode(pairings) { KeychainStore.set(encoded, key: Self.pairingsKey) }
    }

    // MARK: the device link: is the core reachable, and does it still know this device?

    /// Asks the core who this device acts as (`/me`) and which books it may use, and records the
    /// answer. A core that no longer knows the device (deleted, revoked, or a database restored from
    /// before the pairing) answers 401 "unknown or revoked device": the pairing is dropped so the
    /// pairing screen comes back, with the reason. Anything else that fails leaves the pairing alone
    /// and reports the core as unreachable, so the person can fix the address or try again.
    func verifyLink() async {
        guard let device = paired else { return }
        if profile == nil { link = .checking }
        let tenant = encodedPathSegment(device.tenantId)
        do {
            let me = try decode(DeviceProfile.self, from: try await signedRequest(method: "GET", path: "/v1/tenants/\(tenant)/me", body: nil))
            var updated = device
            updated.role = me.role
            updated.books = me.books
            if me.books == nil {
                struct Book: Decodable { let book_id: String }
                if let data = try? await signedRequest(method: "GET", path: "/v1/tenants/\(tenant)/books", body: nil),
                   let books = try? JSONDecoder().decode([Book].self, from: data) {
                    let ids = books.map(\.book_id)
                    // Prefer the book this device already used, so a re-check never jumps books.
                    updated.workspaceBooks = ids.contains(device.bookId) ? [device.bookId] + ids.filter { $0 != device.bookId } : ids
                }
            }
            if updated.coreURL == nil { updated.coreURL = baseURL.absoluteString }
            guard paired?.deviceId == device.deviceId else { return }
            store(updated)
            profile = me
            link = .linked
        } catch APIError.server(401, let message) where Self.deviceUnknown(message) {
            guard paired?.deviceId == device.deviceId else { return }
            forgetDevice()
            unpairedReason = "Q-Kuber at \(baseURL.host ?? baseURL.absoluteString) no longer recognises this iPhone for \(device.tenantId) (\(message)). Pair it again from that tenant's web workspace: Pair a device, then scan."
        } catch {
            guard paired?.deviceId == device.deviceId else { return }
            link = .unreachable(error.localizedDescription)
        }
    }

    private static func deviceUnknown(_ message: String) -> Bool {
        message.contains("unknown or revoked device") || message.contains("not paired to an active member")
    }

    // MARK: pairing (outside /v1/*: no principal exists yet)

    /// Pairs with one tenant against `core` (and its web workspace `web`, if given). Other tenants'
    /// pairings and addresses are left as they are; the new tenant becomes the connected one.
    func pair(tenantId: String, code: String, deviceName: String, core: URL, web: URL?) async throws -> PairedDevice {
        let publicKey = try KeyManager.shared.publicKeyRaw()
        let body: [String: Any] = ["tenantId": tenantId, "code": code, "publicKey": publicKey.base64EncodedString(), "deviceName": deviceName]
        let data = try JSONSerialization.data(withJSONObject: body)
        let target = try RequestTarget(baseURL: core, path: "/device/pair")
        var req = URLRequest(url: target.url)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "content-type")
        req.httpBody = data
        let respData = try await perform(req)
        var device = try JSONDecoder().decode(PairedDevice.self, from: respData)
        device.coreURL = core.absoluteString
        device.webURL = web?.absoluteString
        pendingPairingLink = nil
        // A new pairing for a tenant this iPhone was already paired with replaces the old one.
        pairings.removeAll { $0.tenantId == device.tenantId && $0.deviceId != device.deviceId }
        store(device)
        await connect(to: device)
        return device
    }

    // MARK: signed requests, through the same /v1/* routes a browser session uses

    func submitDocument(base64: String, contentType: String, filename: String) async throws -> SubmitDocumentResponse {
        let device = try requirePaired()
        let body = try JSONSerialization.data(withJSONObject: ["base64": base64, "contentType": contentType, "filename": filename])
        let data = try await signedRequest(method: "POST", path: "/v1/tenants/\(encodedPathSegment(device.tenantId))/books/\(encodedPathSegment(device.bookId))/documents", body: body)
        return try decode(SubmitDocumentResponse.self, from: data)
    }

    func captureMessage(channel: String, text: String, on: String? = nil) async throws -> CaptureResponse {
        let device = try requirePaired()
        var body: [String: Any] = ["channel": channel, "text": text]
        if let on { body["on"] = on }
        let data = try JSONSerialization.data(withJSONObject: body)
        let response = try await signedRequest(method: "POST", path: "/v1/tenants/\(encodedPathSegment(device.tenantId))/books/\(encodedPathSegment(device.bookId))/messages", body: data)
        return try decode(CaptureResponse.self, from: response)
    }

    // MARK: web sign-in for the Workspace tab

    /// A one-time code the Workspace tab's web view redeems at `/signin/device` for a web session
    /// as this device's member. Asked for with the device's own signed request; good for a minute.
    func webSignInCode() async throws -> (tenant: String, code: String) {
        let device = try requirePaired()
        let data = try await signedRequest(method: "POST", path: "/v1/tenants/\(encodedPathSegment(device.tenantId))/identity/devices/web-handoff", body: Data("{}".utf8))
        struct Handoff: Decodable { let code: String }
        return (device.tenantId, try decode(Handoff.self, from: data).code)
    }

    // MARK: recurring payments proposed from confirmed payment messages (cash forecast)

    func recurringProposals() async throws -> RecurringProposalList {
        let path = try recurringPath()
        let data = try await signedRequest(method: "GET", path: path, body: nil)
        return try decode(RecurringProposalList.self, from: data)
    }

    func acceptRecurringProposal(id: String, owner: String?, until: String?) async throws {
        var body: [String: Any] = [:]
        if let owner { body["owner"] = owner }
        if let until { body["until"] = until }
        let base = try recurringPath(), data = try JSONSerialization.data(withJSONObject: body)
        try await recurringDecision(path: "\(base)/\(encodedPathSegment(id))/accept", body: data)
    }

    func dismissRecurringProposal(id: String, reason: String) async throws {
        let base = try recurringPath(), data = try JSONSerialization.data(withJSONObject: ["reason": reason])
        try await recurringDecision(path: "\(base)/\(encodedPathSegment(id))/dismiss", body: data)
    }

    private func recurringDecision(path: String, body: Data) async throws {
        do { _ = try await signedRequest(method: "POST", path: path, body: body) }
        catch APIError.server(let status, let message) where [400, 401, 403, 422].contains(status) { throw RecurringDecisionRefused(message: message) }
        catch APIError.server(let status, let message) where [404, 409].contains(status) { throw RecurringDecisionStale(message: message) }
    }

    private func recurringPath() throws -> String {
        let device = try requirePaired()
        return "/v1/tenants/\(encodedPathSegment(device.tenantId))/books/\(encodedPathSegment(device.bookId))/cash/forecast/recurring-proposals"
    }

    /// The speech provider the person chose for a language (voice screen: language first, then provider).
    static func chosenVoiceProvider(for language: String) -> String? {
        UserDefaults.standard.string(forKey: "voiceProvider." + language.lowercased())
    }
    static func chooseVoiceProvider(_ provider: String?, for language: String) {
        UserDefaults.standard.set(provider, forKey: "voiceProvider." + language.lowercased())
    }

    /// The providers that support `language`, with whether this workspace's approval covers each and a key is set.
    func voiceProviders(language: String) async throws -> VoiceProvidersResponse {
        let query = language.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? language
        let data = try await signedRequest(method: "GET", path: voicePath() + "/providers?language=" + query, body: nil)
        return try decode(VoiceProvidersResponse.self, from: data)
    }

    func transcribeVoice(audioBase64: String, contentType: String, filename: String, language: String) async throws -> VoiceTranscriptResponse {
        var body: [String: Any] = [
            "audioBase64": audioBase64,
            "contentType": contentType,
            "filename": filename,
            "language": language,
            "consent": ["granted": true, "retention": "none"],
        ]
        if let provider = Self.chosenVoiceProvider(for: language) { body["provider"] = provider }
        let encoded = try JSONSerialization.data(withJSONObject: body)
        let data = try await signedRequest(method: "POST", path: voicePath() + "/transcribe", body: encoded)
        return try decode(VoiceTranscriptResponse.self, from: data)
    }

    func submitVoice(_ request: VoiceTaskRequest) async throws -> AgentTask {
        let data: Data
        do {
            data = try await signedRequest(method: "POST", path: voicePath() + "/submit", body: JSONEncoder().encode(request))
        } catch APIError.server(let status, let message) where [400, 401, 403, 404, 405, 413, 415, 422, 429].contains(status) {
            throw TaskSubmissionRejected(message: message)
        }
        return try decode(AgentTask.self, from: data)
    }

    func voiceTask(id: String) async throws -> AgentTask {
        let data = try await signedRequest(method: "GET", path: taskPath() + "/" + encodedPathSegment(id), body: nil)
        return try decode(AgentTask.self, from: data)
    }

    func speakVoiceTask(id: String, language: String) async throws -> VoiceSpeechResponse {
        var body: [String: Any] = [
            "language": language,
            "consent": ["granted": true, "retention": "none"],
        ]
        if let provider = Self.chosenVoiceProvider(for: language) { body["provider"] = provider }
        let encoded = try JSONSerialization.data(withJSONObject: body)
        let data = try await signedRequest(method: "POST", path: voicePath() + "/tasks/" + encodedPathSegment(id) + "/speech", body: encoded)
        return try decode(VoiceSpeechResponse.self, from: data)
    }

    private func voicePath() throws -> String {
        let device = try requirePaired()
        return "/v1/tenants/\(encodedPathSegment(device.tenantId))/books/\(encodedPathSegment(device.bookId))/voice"
    }

    func documentDrafts() async throws -> [DocumentDraft] {
        let device = try requirePaired()
        let data = try await signedRequest(method: "GET", path: "/v1/tenants/\(encodedPathSegment(device.tenantId))/document-drafts", body: nil)
        return try decode([DocumentDraft].self, from: data)
    }

    func approveDraft(id: String, partyByLine: [Int: String]) async throws {
        let device = try requirePaired()
        let byLine = Dictionary(uniqueKeysWithValues: partyByLine.map { (String($0.key), $0.value) })
        let body = try JSONSerialization.data(withJSONObject: ["partyByLine": byLine])
        _ = try await signedRequest(method: "POST", path: "/v1/tenants/\(encodedPathSegment(device.tenantId))/document-drafts/\(encodedPathSegment(id))/approve", body: body)
    }

    func rejectDraft(id: String, reason: String) async throws {
        let device = try requirePaired()
        let body = try JSONSerialization.data(withJSONObject: ["reason": reason])
        _ = try await signedRequest(method: "POST", path: "/v1/tenants/\(encodedPathSegment(device.tenantId))/document-drafts/\(encodedPathSegment(id))/reject", body: body)
    }

    func accounts(bookId: String) async throws -> [ReviewAccount] {
        let device = try requirePaired()
        let path = "/v1/tenants/\(encodedPathSegment(device.tenantId))/books/\(encodedPathSegment(bookId))/accounts"
        let data = try await signedRequest(method: "GET", path: path, body: nil)
        return try decode([ReviewAccount].self, from: data)
    }

    func parties() async throws -> [PartyOption] {
        let device = try requirePaired()
        let data = try await signedRequest(method: "GET", path: "/v1/tenants/\(encodedPathSegment(device.tenantId))/parties", body: nil)
        return try decode([PartyOption].self, from: data)
    }

    // MARK: durable background work (the server continues when the app leaves the foreground)

    var pendingTaskKey: String {
        let scope = [baseURL.absoluteString, paired?.deviceId ?? "", paired?.tenantId ?? "", paired?.principal ?? "", paired?.bookId ?? ""]
        let hash = SHA256.hash(data: Data(scope.joined(separator: "|").utf8)).map { String(format: "%02x", $0) }.joined()
        return "pending-task-" + hash
    }

    func taskBoard() async throws -> AgentTaskBoard {
        let data = try await signedRequest(method: "GET", path: taskPath(), body: nil)
        return try decode(AgentTaskBoard.self, from: data)
    }

    func createTask(_ request: NewAgentTask) async throws -> AgentTask {
        let body = try JSONEncoder().encode(request)
        let data: Data
        do { data = try await signedRequest(method: "POST", path: taskPath(), body: body) }
        catch APIError.server(let status, let message) where [400, 401, 403, 404, 405, 413, 415, 422, 429].contains(status) {
            throw TaskSubmissionRejected(message: message)
        }
        return try decode(AgentTask.self, from: data)
    }

    func decideTask(id: String, action: AgentTaskAction) async throws {
        let body = try JSONSerialization.data(withJSONObject: ["action": action.rawValue])
        _ = try await signedRequest(method: "POST", path: taskPath() + "/" + encodedPathSegment(id), body: body)
    }

    func taskThread(id: String) async throws -> TaskThreadView {
        let data = try await signedRequest(method: "GET", path: taskPath() + "/" + encodedPathSegment(id) + "/thread", body: nil)
        return try decode(TaskThreadView.self, from: data)
    }

    /// Write on a task's thread. Returns true when the server took it as the answer to a waiting task.
    func postTaskMessage(id: String, text: String) async throws -> Bool {
        let body = try JSONSerialization.data(withJSONObject: ["text": text])
        let data = try await signedRequest(method: "POST", path: taskPath() + "/" + encodedPathSegment(id) + "/thread", body: body)
        return try decode(TaskThreadPosted.self, from: data).answered
    }

    func answerTask(id: String, answer: String) async throws {
        let body = try JSONSerialization.data(withJSONObject: ["action": "answer", "answer": answer])
        _ = try await signedRequest(method: "POST", path: taskPath() + "/" + encodedPathSegment(id), body: body)
    }

    // MARK: inbox, hand-offs, memory and scheduled work (AGT-19, AGT-12, AGT-20)

    func inbox() async throws -> AgentInbox {
        let data = try await signedRequest(method: "GET", path: bookPath() + "/inbox", body: nil)
        return try decode(AgentInbox.self, from: data)
    }

    func notifications(limit: Int = 30) async throws -> AgentNotifications {
        let data = try await signedRequest(method: "GET", path: bookPath() + "/notifications?limit=\(limit)", body: nil)
        return try decode(AgentNotifications.self, from: data)
    }

    /// Mark one notification read, or every one with id "all".
    func markNotificationRead(id: String) async throws {
        let body = try JSONSerialization.data(withJSONObject: ["id": id])
        _ = try await signedRequest(method: "POST", path: bookPath() + "/notifications/read", body: body)
    }

    /// Install requests this person may decide; the core answers 403 to anyone else (shown as none).
    func capabilityInstalls() async throws -> [CapabilityInstall] {
        let device = try requirePaired()
        let data = try await signedRequest(method: "GET", path: "/v1/tenants/\(encodedPathSegment(device.tenantId))/capability-installs", body: nil)
        return try decode([CapabilityInstall].self, from: data)
    }

    func decideCapabilityInstall(id: String, action: CapabilityDecision, mode: String? = nil) async throws {
        let device = try requirePaired()
        var payload: [String: Any] = ["action": action.rawValue]
        if let mode { payload["mode"] = mode }
        let body = try JSONSerialization.data(withJSONObject: payload)
        _ = try await signedRequest(method: "POST", path: "/v1/tenants/\(encodedPathSegment(device.tenantId))/capability-installs/" + encodedPathSegment(id), body: body)
    }

    func decideHandOff(id: String, status: HandOffDecision, note: String) async throws {
        let body = try JSONSerialization.data(withJSONObject: ["status": status.rawValue, "note": note])
        _ = try await signedRequest(method: "POST", path: bookPath() + "/handoffs/" + encodedPathSegment(id), body: body)
    }

    func memoryAction(id: String, action: MemoryAction) async throws {
        let body = try JSONSerialization.data(withJSONObject: ["action": action.rawValue])
        _ = try await signedRequest(method: "POST", path: bookPath() + "/agent-memory/" + encodedPathSegment(id), body: body)
    }

    func schedules() async throws -> [AgentSchedule] {
        let data = try await signedRequest(method: "GET", path: bookPath() + "/orchestrator-schedules", body: nil)
        return try decode([AgentSchedule].self, from: data)
    }

    func decideSchedule(id: String, action: ScheduleAction) async throws {
        let body = try JSONSerialization.data(withJSONObject: ["action": action.rawValue])
        _ = try await signedRequest(method: "POST", path: bookPath() + "/orchestrator-schedules/" + encodedPathSegment(id), body: body)
    }

    private func bookPath() throws -> String {
        let device = try requirePaired()
        return "/v1/tenants/\(encodedPathSegment(device.tenantId))/books/\(encodedPathSegment(device.bookId))"
    }

    private func taskPath() throws -> String {
        let device = try requirePaired()
        return "/v1/tenants/\(encodedPathSegment(device.tenantId))/books/\(encodedPathSegment(device.bookId))/orchestrator"
    }

    // MARK: logical combined reporting (read-only)

    func reportingGroups() async throws -> [ReportingGroup] {
        let device = try requirePaired()
        let data = try await signedRequest(method: "GET", path: "/v1/tenants/\(encodedPathSegment(device.tenantId))/groups", body: nil)
        return try decode([ReportingGroup].self, from: data)
    }

    func reportingSteps(groupId: String, periodEnd: String? = nil) async throws -> [ReportingStepRecord] {
        let device = try requirePaired()
        var path = "/v1/tenants/\(encodedPathSegment(device.tenantId))/groups/\(encodedPathSegment(groupId))/reporting-steps"
        if let periodEnd {
            path += "?periodEnd=\(RequestTarget.encodeSegment(periodEnd))"
        }
        let data = try await signedRequest(method: "GET", path: path, body: nil)
        return try decode([ReportingStepRecord].self, from: data)
    }

    func reportingStep(groupId: String, stepId: String) async throws -> ReportingStepDetail {
        let device = try requirePaired()
        let path = "/v1/tenants/\(encodedPathSegment(device.tenantId))/groups/\(encodedPathSegment(groupId))/reporting-steps/\(encodedPathSegment(stepId))"
        let data = try await signedRequest(method: "GET", path: path, body: nil)
        return try decode(ReportingStepDetail.self, from: data)
    }

    private func encodedPathSegment(_ value: String) -> String {
        RequestTarget.encodeSegment(value)
    }

    // MARK: plumbing

    private func requirePaired() throws -> PairedDevice {
        guard let paired else { throw APIError.notPaired }
        return paired
    }

    private func signedRequest(method: String, path: String, body: Data?) async throws -> Data {
        let device = try requirePaired()
        let target = try RequestTarget(baseURL: baseURL, path: path)
        var req = URLRequest(url: target.url)
        req.httpMethod = method
        if let body { req.httpBody = body; req.setValue("application/json", forHTTPHeaderField: "content-type") }
        let header = try DeviceSigning.sign(deviceId: device.deviceId, tenant: device.tenantId, principal: device.principal, method: method, path: target.path, body: body)
        req.setValue(header, forHTTPHeaderField: "x-kuber-device")
        return try await perform(req)
    }

    private func perform(_ req: URLRequest) async throws -> Data {
        let (data, response): (Data, URLResponse)
        do { (data, response) = try await session.data(for: req) }
        catch {
            let ns = error as NSError
            print("KUBER-DEBUG perform failed: \(ns.domain) code=\(ns.code) desc=\(ns.localizedDescription) userInfo=\(ns.userInfo)")
            if let underlying = ns.userInfo[NSUnderlyingErrorKey] as? NSError {
                print("KUBER-DEBUG underlying: \(underlying.domain) code=\(underlying.code) desc=\(underlying.localizedDescription) userInfo=\(underlying.userInfo)")
            }
            let host = req.url.flatMap { u in u.port.map { "\(u.host ?? ""):\($0)" } ?? u.host } ?? "the core"
            throw APIError.transport("Can't reach Q-Kuber at \(host): \(error.localizedDescription)")
        }
        guard let http = response as? HTTPURLResponse else { throw APIError.transport("no response") }
        guard (200...299).contains(http.statusCode) else {
            let message = (try? JSONDecoder().decode([String: String].self, from: data))?["message"] ?? "Request failed (\(http.statusCode))"
            throw APIError.server(http.statusCode, message)
        }
        return data
    }

    private func decode<T: Decodable>(_ type: T.Type, from data: Data) throws -> T {
        do { return try JSONDecoder().decode(T.self, from: data) } catch { throw APIError.decoding }
    }
}

/// The dev core (`./scripts/dev.sh` / `./kuber up`) serves HTTPS from Q-Kuber's own local
/// development CA (`~/.kuber/certs/ca.crt`, generated by `scripts/secure-setup.sh`) — there is no
/// public CA to validate it against. Rather than trusting by hostname, this pins the connection to
/// that specific CA (public cert only; its private key is not embedded): only a certificate this
/// CA actually issued is accepted — for whatever host the pairing screen is pointed at — and the
/// usual hostname/SAN and expiry checks still run (`SecTrustEvaluateWithError`), just against this
/// anchor instead of the system root store. A real deployment's certificate, signed by a real CA,
/// is untouched by this and goes through ordinary system trust evaluation.
private enum DevCA {
    static let der = Data(base64Encoded:
        "MIIBeTCCAR+gAwIBAgIUM4+Xkh7nDTf2jkpQbykZVrXR4pgwCgYIKoZIzj0EAwIwGTEXMBUGA1UEAwwOS3ViZXIgbG9jYWwgQ0EwHhcNMjYwOTIzMTMzODQ4WhcNMzEwOTIyMTMzODQ4WjAZMRcwFQYDVQQDDA5LdWJlciBsb2NhbCBDQTBZMBMGByqGSM49AgEGCCqGSM49AwEHA0IABMGp1N3ufwrTS73y+rbg2DNCa7qS05MKaT/zvpgmqnYT8Ny6L9xpKE+h6M2ys6BjxzPHUIPy1FCDCYTku5ctVqWjRTBDMBIGA1UdEwEB/wQIMAYBAf8CAQAwDgYDVR0PAQH/BAQDAgEGMB0GA1UdDgQWBBTrskLKdfuoNeCDoae2Kvv1C2HQ3zAKBggqhkjOPQQDAgNIADBFAiEA3/Qb3enQ9MlyYCQrELe0VgmwJBsbukMNGa/Ud8XQnzkCIBiPaz2q7Zyc0xjJl50+qg+CtJGO+wtwIq1zsuEu0oUv")!
}

/// The same pinning, for the Workspace tab's web view: system trust first, then Q-Kuber's local CA.
enum DevTrust {
    static func accepts(_ trust: SecTrust) -> Bool {
        if SecTrustEvaluateWithError(trust, nil) { return true }
        guard let ca = SecCertificateCreateWithData(nil, DevCA.der as CFData) else { return false }
        SecTrustSetAnchorCertificates(trust, [ca] as CFArray)
        SecTrustSetAnchorCertificatesOnly(trust, true)
        return SecTrustEvaluateWithError(trust, nil)
    }
}

private final class LocalDevTrustDelegate: NSObject, URLSessionDelegate {
    func urlSession(_ session: URLSession, didReceive challenge: URLAuthenticationChallenge,
                     completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
        let space = challenge.protectionSpace
        print("KUBER-DEBUG auth challenge: method=\(space.authenticationMethod) host=\(space.host) port=\(space.port) proto=\(space.protocol ?? "?")")
        guard space.authenticationMethod == NSURLAuthenticationMethodServerTrust else {
            print("KUBER-DEBUG not a server-trust challenge, using default handling")
            completionHandler(.performDefaultHandling, nil)
            return
        }
        guard let trust = space.serverTrust else {
            print("KUBER-DEBUG server-trust challenge has no SecTrust object")
            completionHandler(.performDefaultHandling, nil)
            return
        }
        if SecTrustEvaluateWithError(trust, nil) {
            completionHandler(.useCredential, URLCredential(trust: trust))
            return
        }
        guard let ca = SecCertificateCreateWithData(nil, DevCA.der as CFData) else {
            print("KUBER-DEBUG could not parse embedded DevCA DER bytes (\(DevCA.der.count) bytes)")
            completionHandler(.performDefaultHandling, nil)
            return
        }
        let setAnchorsStatus = SecTrustSetAnchorCertificates(trust, [ca] as CFArray)
        let setAnchorsOnlyStatus = SecTrustSetAnchorCertificatesOnly(trust, true)
        print("KUBER-DEBUG anchors set: setAnchors=\(setAnchorsStatus) setAnchorsOnly=\(setAnchorsOnlyStatus)")
        var evalError: CFError?
        let ok = SecTrustEvaluateWithError(trust, &evalError)
        if let evalError {
            print("KUBER-DEBUG SecTrustEvaluateWithError failed: \(evalError)")
        }
        if let chain = SecTrustCopyCertificateChain(trust) as? [SecCertificate] {
            print("KUBER-DEBUG presented chain has \(chain.count) certificate(s): \(chain.map { SecCertificateCopySubjectSummary($0) as String? ?? "?" })")
        }
        if ok {
            print("KUBER-DEBUG trust evaluation SUCCEEDED — using credential")
            completionHandler(.useCredential, URLCredential(trust: trust))
        } else {
            print("KUBER-DEBUG trust evaluation FAILED — cancelling")
            completionHandler(.cancelAuthenticationChallenge, nil)
        }
    }
}

/// Signs a request the way a paired device does (`@kuber/auth/device`'s KD1 scheme): the same
/// claims shape as the BFF's HMAC scheme (`@kuber/auth`), signed with the Secure Enclave key
/// instead of a shared secret. `path` must be the exact request target the server sees ("/v1/…").
@MainActor
enum DeviceSigning {
    private struct Claims: Encodable {
        let v = 1
        let iss = "kuber-device"
        let aud = "kuber-core"
        let tenant: String
        let principal: String
        let sid: String? = nil
        let method: String
        let path: String
        let bh: String
        let iat: Int64
        let exp: Int64
        let nonce: String
    }

    static func sign(deviceId: String, tenant: String, principal: String, method: String, path: String, body: Data?) throws -> String {
        let now = Int64((Date().timeIntervalSince1970 * 1000).rounded())
        let claims = Claims(tenant: tenant, principal: principal, method: method.uppercased(), path: path,
                             bh: bodyHash(body), iat: now, exp: now + 60_000, nonce: UUID().uuidString.replacingOccurrences(of: "-", with: ""))
        let claimsData = try JSONEncoder().encode(claims)
        let payload = base64url(claimsData)
        // swiftlint:disable:next force_unwrapping — a base64url alphabet string is always valid UTF-8
        let signature = try KeyManager.shared.sign(payload.data(using: .utf8)!)
        return "KD1 \(deviceId).\(payload).\(base64url(signature))"
    }

    private static func bodyHash(_ body: Data?) -> String {
        SHA256.hash(data: body ?? Data()).map { String(format: "%02x", $0) }.joined()
    }

    private static func base64url(_ data: Data) -> String {
        data.base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    }
}
