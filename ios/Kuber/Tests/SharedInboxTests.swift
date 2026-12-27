import Foundation

// Run from the repository root:
// xcrun swiftc -module-cache-path /tmp/kuber-swift-module-cache -swift-version 6 ios/Kuber/Kuber/Models.swift ios/Kuber/Kuber/SharedInbox.swift ios/Kuber/Kuber/SharedInboxStore.swift ios/Kuber/Tests/SharedInboxTests.swift -o /tmp/kuber-shared-inbox-tests
// /tmp/kuber-shared-inbox-tests

struct Offline: Error, LocalizedError { var errorDescription: String? { "The network connection was lost." } }

@MainActor
final class FakeCapture: MessageCaptureService {
    var calls: [(String, String, String?)] = []
    var failures: [Error] = []
    var seen = Set<String>()
    func captureMessage(channel: String, text: String, on: String?) async throws -> CaptureResponse {
        calls.append((channel, text, on))
        let key = "\(on ?? "")|\(text)"
        if !failures.isEmpty {
            let e = failures.removeFirst()
            if e is Offline { seen.insert(key) }        // the server got it, the response was lost
            throw e
        }
        let duplicate = !seen.insert(key).inserted
        return CaptureResponse(signalId: "sig", duplicate: duplicate, accepted: duplicate ? 0 : 1, txnIds: duplicate ? [] : ["t"])
    }
}

@main
enum SharedInboxTests {
    @MainActor
    static func main() async throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("kuber-inbox-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        let inbox = SharedInbox(directory: dir)
        var cal = Calendar(identifier: .gregorian); cal.timeZone = TimeZone(identifier: "Asia/Kolkata")!
        let t0 = ISO8601DateFormatter().date(from: "2026-11-12T20:00:00Z")!          // 13 Nov, 01:30 in India

        // Cleaning and local dates.
        precondition(SharedInbox.clean("  \r\nPaid ₹450 to plumber\r\n via GPay \u{200B} ") == "Paid ₹450 to plumber\n via GPay")
        precondition(SharedInbox.clean(" \n\t ") == nil)
        precondition(SharedInbox.localDate(t0, calendar: cal) == "2026-11-13")

        // Save: empty and too long are refused; an unknown channel becomes SMS; the same text the same day is one item.
        let start = try inbox.list()
        precondition(start.isEmpty)
        do { try inbox.add(text: "   ", channel: "sms", now: t0, calendar: cal); preconditionFailure("empty saved") } catch let e as SharedInboxError { precondition(e == .empty) }
        do { try inbox.add(text: String(repeating: "x", count: 10_001), channel: "sms", now: t0, calendar: cal); preconditionFailure("long saved") } catch let e as SharedInboxError { precondition(e == .tooLong) }
        let a = try inbox.add(text: "Paid ₹25,000 to Sharma Estates via PhonePe", channel: "whatsapp", now: t0, calendar: cal)
        precondition(a.channel == "sms" && a.sharedOn == "2026-11-13")
        let again = try inbox.add(text: " Paid ₹25,000 to Sharma Estates via PhonePe ", channel: "sms", now: t0.addingTimeInterval(60), calendar: cal)
        let one = try inbox.list(now: t0)
        precondition(again.id == a.id && one.count == 1)
        let b = try inbox.add(text: "Received 2,500 from Acme via Paytm", channel: "notification", now: t0.addingTimeInterval(120), calendar: cal)
        let two = try inbox.list(now: t0)
        precondition(two.map(\.id) == [a.id, b.id])                       // oldest first

        // Corrupt files and files named differently from their item are dropped; old items expire after 30 days.
        try Data("not json".utf8).write(to: dir.appendingPathComponent("\(UUID().uuidString).json"))
        let foreign = try Data(contentsOf: dir.appendingPathComponent("\(a.id).json"))
        try foreign.write(to: dir.appendingPathComponent("\(UUID().uuidString).json"))
        let cleaned = try inbox.list(now: t0)
        let files = try FileManager.default.contentsOfDirectory(atPath: dir.path)
        precondition(cleaned.map(\.id) == [a.id, b.id] && files.count == 2)
        let expired = try inbox.list(now: t0.addingTimeInterval(31 * 24 * 3600))
        let after = try FileManager.default.contentsOfDirectory(atPath: dir.path)
        precondition(expired.isEmpty && after.isEmpty)

        // Remove only touches inbox ids, never another path.
        let keep = dir.deletingLastPathComponent().appendingPathComponent("kuber-keep-\(UUID().uuidString).json")
        try Data("{}".utf8).write(to: keep)
        inbox.remove(id: "../\(keep.deletingPathExtension().lastPathComponent)")
        precondition(FileManager.default.fileExists(atPath: keep.path))
        try? FileManager.default.removeItem(at: keep)

        // Bounded queue.
        for i in 0..<SharedInbox.maxItems { try inbox.add(text: "Paid \(i + 1) to shop via GPay", channel: "sms", now: t0, calendar: cal) }
        do { try inbox.add(text: "Paid 999 to shop via GPay", channel: "sms", now: t0, calendar: cal); preconditionFailure("over the limit") } catch let e as SharedInboxError { precondition(e == .full) }
        for item in try inbox.list(now: t0) { inbox.remove(id: item.id) }

        // The app's store: send uses the shared date as `on`; a lost response keeps the item; Send again is a duplicate, not a second payment.
        let service = FakeCapture()
        let store = SharedInboxStore(inbox: inbox, service: service, now: { t0 })
        precondition(store.available)
        let rent = try inbox.add(text: "Paid ₹25,000 to Sharma Estates via PhonePe", channel: "sms", now: t0, calendar: cal)
        let fees = try inbox.add(text: "Received 2,500 from Acme via Paytm", channel: "notification", now: t0.addingTimeInterval(5), calendar: cal)
        store.reload()
        precondition(store.items.map(\.id) == [rent.id, fees.id])
        service.failures = [Offline()]
        let lost = await store.send(id: rent.id)
        precondition(!lost && store.items.count == 2 && store.error?.contains("Send again is safe") == true)
        let resent = await store.send(id: rent.id)
        precondition(resent && store.notice == "Already captured; awaiting bank reconciliation." && store.error == nil)
        precondition(service.calls.count == 2 && service.calls.allSatisfy { $0.0 == "sms" && $0.2 == "2026-11-13" })
        let left = try inbox.list(now: t0)
        precondition(store.items.map(\.id) == [fees.id] && left.map(\.id) == [fees.id])
        let sent = await store.send(id: fees.id)
        precondition(sent && store.notice == "Captured provisionally; the bank statement will confirm it." && service.calls.last?.0 == "notification")
        precondition(store.items.isEmpty)
        let unknown = await store.send(id: "nope")
        precondition(!unknown)

        // Edit moves the text into the editor and out of the inbox; discard removes it; neither sends.
        let x = try inbox.add(text: "Paid 120 to tea stall via GPay", channel: "sms", now: t0, calendar: cal)
        let y = try inbox.add(text: "Paid 80 to auto via GPay", channel: "sms", now: t0, calendar: cal)
        store.reload()
        let taken = store.takeForEditing(id: x.id)
        precondition(taken?.text == "Paid 120 to tea stall via GPay" && store.items.map(\.id) == [y.id])
        store.discard(id: y.id)
        precondition(store.items.isEmpty && service.calls.count == 3)

        // Without the App Group container (an unsigned build) the store is empty and sends nothing.
        let none = SharedInboxStore(inbox: nil, service: service)
        none.reload()
        let noSend = await none.send(id: "x")
        precondition(!none.available && none.items.isEmpty && !noSend)
        print("SharedInboxTests passed")
    }
}
