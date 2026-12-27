import Foundation

/// The hand-off between the Share Sheet extension and the app. The extension only saves what the
/// user explicitly shared into the App Group container; it holds no signing key and makes no network
/// request. The app shows each saved message on the Capture tab and sends it only when the user taps
/// Send, so every capture stays an explicit, signed user action. Q-Kuber never reads Messages itself.
///
/// One JSON file per item, written atomically with complete file protection. The queue is bounded
/// (count, text length, age) so a misbehaving share cannot fill the device.
struct SharedMessage: Codable, Equatable, Identifiable, Sendable {
    let id: String
    let channel: String
    let text: String
    /// The device-local calendar date the message was shared (yyyy-MM-dd). Sent as `on`, so a retry
    /// after a lost response is the same signal on the server and is reported as a duplicate.
    let sharedOn: String
    let sharedAt: Date
}

enum SharedInboxError: Error, LocalizedError, Equatable {
    case unavailable, empty, tooLong, full
    var errorDescription: String? {
        switch self {
        case .unavailable: return "Q-Kuber's shared storage isn't available. Copy the message and paste it on Q-Kuber's Capture tab instead."
        case .empty: return "There is no text to save."
        case .tooLong: return "That text is longer than Q-Kuber accepts for one payment message (10,000 characters)."
        case .full: return "Q-Kuber already has \(SharedInbox.maxItems) shared messages waiting. Open Q-Kuber and send or discard some first."
        }
    }
}

struct SharedInbox: Sendable {
    static let appGroup = "group.com.kuber.app"
    static let channels: [(id: String, label: String)] = [("sms", "SMS"), ("notification", "App notification"), ("email", "Email")]
    static let maxItems = 50
    static let maxCharacters = 10_000
    static let maxAge: TimeInterval = 30 * 24 * 3600

    let directory: URL

    /// The App Group inbox, or nil when the container is unavailable (for example an unsigned build).
    static func shared(fileManager: FileManager = .default) -> SharedInbox? {
        guard let root = fileManager.containerURL(forSecurityApplicationGroupIdentifier: appGroup) else { return nil }
        return SharedInbox(directory: root.appendingPathComponent("SharedMessages", isDirectory: true))
    }

    /// Trim, drop invisible padding and normalise line endings; nil when nothing is left.
    static func clean(_ raw: String) -> String? {
        let text = raw.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\u{200B}", with: "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        return text.isEmpty ? nil : text
    }

    static func localDate(_ date: Date, calendar: Calendar = .current) -> String {
        let c = calendar.dateComponents([.year, .month, .day], from: date)
        return String(format: "%04d-%02d-%02d", c.year ?? 0, c.month ?? 0, c.day ?? 0)
    }

    @discardableResult
    func add(text raw: String, channel: String, now: Date = Date(), calendar: Calendar = .current) throws -> SharedMessage {
        guard let text = SharedInbox.clean(raw) else { throw SharedInboxError.empty }
        guard text.count <= SharedInbox.maxCharacters else { throw SharedInboxError.tooLong }
        let ch = SharedInbox.channels.contains { $0.id == channel } ? channel : "sms"
        let current = try list(now: now)
        // Sharing the same text again the same day is the same message: keep one.
        if let same = current.first(where: { $0.text == text && $0.channel == ch && $0.sharedOn == SharedInbox.localDate(now, calendar: calendar) }) { return same }
        guard current.count < SharedInbox.maxItems else { throw SharedInboxError.full }
        let item = SharedMessage(id: UUID().uuidString, channel: ch, text: text, sharedOn: SharedInbox.localDate(now, calendar: calendar), sharedAt: now)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let encoder = JSONEncoder(); encoder.dateEncodingStrategy = .iso8601
        #if os(iOS)
        try encoder.encode(item).write(to: url(item.id), options: [.atomic, .completeFileProtection])
        #else
        try encoder.encode(item).write(to: url(item.id), options: [.atomic])
        #endif
        return item
    }

    /// Waiting messages, oldest first. Unreadable files and messages older than 30 days are removed.
    func list(now: Date = Date()) throws -> [SharedMessage] {
        let fm = FileManager.default
        guard fm.fileExists(atPath: directory.path) else { return [] }
        let decoder = JSONDecoder(); decoder.dateDecodingStrategy = .iso8601
        var out: [SharedMessage] = []
        for file in try fm.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil) where file.pathExtension == "json" {
            guard let data = try? Data(contentsOf: file), let item = try? decoder.decode(SharedMessage.self, from: data),
                  file.deletingPathExtension().lastPathComponent == item.id else { try? fm.removeItem(at: file); continue }
            if now.timeIntervalSince(item.sharedAt) > SharedInbox.maxAge { try? fm.removeItem(at: file); continue }
            out.append(item)
        }
        return out.sorted { $0.sharedAt == $1.sharedAt ? $0.id < $1.id : $0.sharedAt < $1.sharedAt }
    }

    func remove(id: String) {
        guard UUID(uuidString: id) != nil else { return }        // never a path outside the inbox
        try? FileManager.default.removeItem(at: url(id))
    }

    private func url(_ id: String) -> URL { directory.appendingPathComponent("\(id).json") }
}
