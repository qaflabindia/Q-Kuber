import Foundation

/// The approval inbox (AGT-19): plans for this person to approve, hand-offs to their role, what waits
/// for others, and what Q-Kuber remembers (AGT-12). The core decides every permission; this is display.
struct AgentInbox: Decodable {
    let forYou: [InboxPlan]
    let notYours: [InboxPlan]
    let yours: [InboxPlan]
    let handOffs: HandOffs
    let memory: [MemoryItem]
    let mayConfirmMemory: Bool
    let tasksWaiting: Int

    struct HandOffs: Decodable {
        let toMe: [HandOff]
        let fromMe: [HandOff]
    }
}

struct InboxPlan: Decodable, Identifiable {
    let planId: String
    let op: String
    let title: String
    let summary: String
    let createdAt: String
    let preparedBy: String
    let preparedByAgent: Bool
    var reason: String? = nil
    var id: String { planId }
}

struct HandOff: Decodable, Identifiable {
    var kind: String? = nil
    let id: String
    let from: String
    let toRole: String
    let taskId: String?
    let planIds: [String]
    let title: String
    let detail: String
    let status: String
    let decidedBy: String?
    let decision: String?
    let createdAt: String
    var isCapabilityRequest: Bool { kind == "capability" }
}

enum HandOffDecision: String { case done, declined }

struct MemoryItem: Decodable, Identifiable {
    let id: String
    let scope: String
    let status: String
    let text: String
    let confirmedBy: String?
    let createdAt: String
    var tag: String { scope == "book" ? (status == "proposed" ? "Book · awaiting confirmation" : "Book") : "Yours" }
    /// The same rule as the web inbox: your own memory, or book memory you may confirm, or a proposal.
    func mayForget(confirmer: Bool) -> Bool { scope == "person" || confirmer || status == "proposed" }
}

enum MemoryAction: String { case confirm, forget }

/// Scheduled agent work (AGT-20): work Q-Kuber starts on its own before each due date.
struct AgentSchedule: Decodable, Identifiable {
    let id: String
    let goal: String
    let mode: String
    let cadence: String
    let day: Int?
    let nextDue: String
    let nextRun: String
    let leadDays: Int
    let status: String
    let lastRun: String?
    let lastError: String?

    var cadenceLabel: String {
        let weekdays = ["", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"]
        let base: String
        switch cadence {
        case "once": base = "Once, due \(nextDue)"
        case "weekly": base = "Weekly on \(weekdays[min(max(day ?? 0, 0), 7)])"
        default: base = day == 31 ? "Monthly on the last day" : "Monthly on day \(day ?? 0)"
        }
        return leadDays > 0 ? "\(base), \(leadDays) day\(leadDays == 1 ? "" : "s") early" : base
    }
    var actions: [ScheduleAction] {
        switch status {
        case "active": [.pause, .end]
        case "paused": [.resume, .end]
        default: []
        }
    }
}

enum ScheduleAction: String {
    case pause, resume, end
    var label: String {
        switch self {
        case .pause: "Pause"
        case .resume: "Resume"
        case .end: "End"
        }
    }
}

/// The short name of a principal ("controller:asha" → "asha"), as the web inbox shows it.
func principalName(_ principal: String) -> String {
    guard let i = principal.firstIndex(of: ":") else { return principal }
    let rest = principal[principal.index(after: i)...]
    return rest.isEmpty ? principal : String(rest)
}

/// Notifications (AGT-28): what Q-Kuber tells this person because they must act: a task asking its owner,
/// plans waiting for another approver, work handed to their role. Sealed on the server; read here.
struct AgentNotifications: Decodable {
    let unread: Int
    let items: [AgentNotification]
}

struct AgentNotification: Decodable, Identifiable {
    let id: String
    let book: String
    let kind: String
    let title: String
    let detail: String
    let href: String
    let read: Bool
    let createdAt: String
    var symbol: String {
        switch kind {
        case "task_waiting": return "questionmark.bubble"
        case "task_blocked", "plans_for_you": return "checkmark.seal"
        case "task_failed": return "exclamationmark.triangle"
        case "task_completed": return "checkmark.circle"
        case "handoff", "handoff_closed": return "arrow.right.circle"
        case "task_message": return "text.bubble"
        case "zte_alert": return "exclamationmark.shield"
        default: return "bell"
        }
    }
}

/// A request to install a skill or a connector tool (AGT-31), pinned to the version the agent found.
/// An Admin decides skills and a System Owner connector tools; the core refuses a version that changed.
struct CapabilityInstall: Decodable, Identifiable {
    let id: String
    let kind: String
    let ref: String
    let name: String
    let tool: String?
    let version: String
    let endpoint: String?
    let requestedBy: String
    let handOffId: String
    let status: String
    let mode: String?
    let createdAt: String
    var pinnedLabel: String { kind == "skill" ? "Skill content \(version.prefix(12))" : "Connector \(ref), credential version \(version)" }
}

enum CapabilityDecision: String { case install, decline }
