import Foundation
import Combine

@MainActor
protocol MessageCaptureService {
    func captureMessage(channel: String, text: String, on: String?) async throws -> CaptureResponse
}

/// Messages saved from the Share Sheet, waiting on the Capture tab for the user to send, edit or
/// discard. Sending reuses the signed /messages capture with the shared date as `on`, so a retry
/// after a lost response is recognised by the server as the same signal (a duplicate, not a second
/// payment). A message leaves the inbox only after the server confirmed it, or when the user discards
/// it or moves it into the editor.
@MainActor
final class SharedInboxStore: ObservableObject {
    @Published private(set) var items: [SharedMessage] = []
    @Published private(set) var sending: String?
    @Published private(set) var error: String?
    @Published private(set) var notice: String?
    let available: Bool
    private let inbox: SharedInbox?
    private let service: any MessageCaptureService
    private let now: () -> Date

    init(inbox: SharedInbox?, service: any MessageCaptureService, now: @escaping () -> Date = Date.init) {
        self.inbox = inbox; self.service = service; self.now = now
        available = inbox != nil
    }

    func reload() {
        guard let inbox else { items = []; return }
        do { items = try inbox.list(now: now()) } catch { self.error = "Shared messages could not be read. \(error.localizedDescription)" }
    }

    @discardableResult
    func send(id: String) async -> Bool {
        guard sending == nil, let inbox, let item = items.first(where: { $0.id == id }) else { return false }
        sending = id; notice = nil; error = nil
        defer { sending = nil }
        do {
            let r = try await service.captureMessage(channel: item.channel, text: item.text, on: item.sharedOn)
            inbox.remove(id: id)
            reload()
            notice = r.duplicate ? "Already captured; awaiting bank reconciliation." : "Captured provisionally; the bank statement will confirm it."
            return true
        } catch {
            self.error = "Not sent: \(error.localizedDescription) It is still waiting here; Send again is safe, because the server recognises the same message."
            return false
        }
    }

    func discard(id: String) {
        guard sending != id else { return }
        inbox?.remove(id: id)
        reload()
    }

    /// Move a shared message into the capture editor (for example to correct it); it leaves the inbox.
    func takeForEditing(id: String) -> SharedMessage? {
        guard sending != id, let item = items.first(where: { $0.id == id }) else { return nil }
        inbox?.remove(id: id)
        reload()
        return item
    }
}
