import Foundation

struct AgentTask: Decodable, Identifiable {
    let id: String
    let book: String
    let project: String
    let status: String
    let goal: String
    let mode: String
    let attempts: Int
    let createdAt: String
    let updatedAt: String
    let result: AgentTaskResult?
    let progress: AgentTaskProgress?
    let progressAt: String?
    let leaseUntil: String?
    // Agent runtime (AGT-17, AGT-20): a waiting task's question, the visible plan, a requested stop,
    // and for a subtask its parent and the resources it locks. Absent from older cores.
    var question: AgentQuestion? = nil
    var plan: AgentPlan? = nil
    var stopRequested: Bool? = nil
    var parentId: String? = nil
    var resources: [String]? = nil

    var statusLabel: String {
        switch status {
        case "not_started": "Yet to begin"
        case "queued": "Queued"
        case "running": "In progress"
        case "waiting": "Waiting for your answer"
        case "blocked": "Needs attention"
        case "completed": "Completed"
        case "failed": "Failed"
        case "cancelled": "Cancelled"
        default: "Unknown status"
        }
    }

    var actions: [AgentTaskAction] {
        switch status {
        case "not_started": [.start, .cancel]
        case "queued": [.cancel]
        case "running": stopRequested == true ? [] : [.stop]
        case "waiting": [.cancel]
        case "blocked", "failed": result?.effectUncertain == true ? [.cancel] : [.retry, .cancel]
        default: []
        }
    }
}

struct AgentTaskProgress: Decodable {
    let attempt: Int
    let startedAt: String
    let finishedAt: String?
    let stepLimit: Int?
    let deadline: String?
    let step: Int
    let current: String
    let counts: Counts
    let log: [Activity]
    let error: String?
    let outcome: String?
    var plan: AgentPlan? = nil
    var check: AgentCheck? = nil

    struct Counts: Decodable {
        let tools: Int
        let failed: Int
        let plans: Int
        let writes: Int
        let files: Int
    }

    struct Activity: Decodable {
        let at: String
        let level: String
        let text: String
    }
}

struct AgentTaskResult: Decodable {
    let reply: String
    let trace: [AgentTaskTrace]
    let cards: [AgentTaskCard]
    let effectUncertain: Bool?
    var check: AgentCheck? = nil
    /// What the agent suggests asking next (absent from older cores).
    var suggestions: [String]? = nil
    var needsReview: Bool { cards.contains { $0.kind == "write" } }
}

/// A question a waiting task asks the person; the task continues where it stopped once answered.
struct AgentQuestion: Decodable, Equatable {
    let question: String
    var why: String? = nil
    var options: [String]? = nil
}

/// The task's visible plan: objective, done-checks and steps the agent keeps current.
struct AgentPlan: Decodable, Equatable {
    let objective: String
    let deliverables: [String]
    let doneChecks: [String]
    let assumptions: [String]
    let steps: [Step]

    struct Step: Decodable, Equatable {
        let title: String
        let status: String
        var symbol: String {
            switch status {
            case "done": "checkmark.circle.fill"
            case "in_progress": "circle.dotted"
            case "skipped": "arrow.uturn.right.circle"
            case "blocked": "exclamationmark.octagon"
            default: "circle"
            }
        }
    }

    enum CodingKeys: String, CodingKey { case objective, deliverables, doneChecks, assumptions, steps }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        objective = try c.decode(String.self, forKey: .objective)
        deliverables = try c.decodeIfPresent([String].self, forKey: .deliverables) ?? []
        doneChecks = try c.decodeIfPresent([String].self, forKey: .doneChecks) ?? []
        assumptions = try c.decodeIfPresent([String].self, forKey: .assumptions) ?? []
        steps = try c.decodeIfPresent([Step].self, forKey: .steps) ?? []
    }
    var done: Int { steps.filter { $0.status == "done" || $0.status == "skipped" }.count }
}

/// The independent check (AGT-18) a task passed or failed before it could complete.
struct AgentCheck: Decodable, Equatable {
    let verdict: String
    let by: String
    let findings: [String]
    var note: String? = nil
    var passed: Bool { verdict == "pass" }
}

struct AgentTaskTrace: Decodable {
    let tool: String
    let ok: Bool
}

struct AgentTaskCard: Decodable {
    let kind: String
    let title: String?
    let summary: String?
    let blocked: Bool?
}

struct AgentTaskBoard: Decodable {
    let workerEnabled: Bool
    let concurrency: Int
    let tasks: [AgentTask]
}

struct TaskSubmissionRejected: LocalizedError {
    let message: String
    var errorDescription: String? { message }
}

enum AgentTaskAction: String, CaseIterable {
    case start, retry, cancel, stop
    var label: String {
        switch self {
        case .start: "Start task"
        case .retry: "Retry task"
        case .cancel: "Cancel task"
        case .stop: "Stop after this step"
        }
    }
}

struct NewAgentTask: Codable, Equatable {
    let requestId: String
    let goal: String
    let project: String?
    let mode: String
    let start: Bool

    init(goal: String, project: String, mode: String, start: Bool) {
        requestId = UUID().uuidString
        self.goal = goal.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmed = project.trimmingCharacters(in: .whitespacesAndNewlines)
        self.project = trimmed.isEmpty ? nil : trimmed
        self.mode = mode
        self.start = start
    }

    // Match the server's UTF-16 length limit and ASCII project identifier contract.
    var isValid: Bool {
        !goal.isEmpty && goal.utf16.count <= 2000 && ["auto", "finance", "administration"].contains(mode)
            && (project == nil || project!.range(of: "^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$", options: .regularExpression) != nil)
    }
}

@MainActor
protocol AgentTaskService {
    func taskBoard() async throws -> AgentTaskBoard
    func createTask(_ request: NewAgentTask) async throws -> AgentTask
    func decideTask(id: String, action: AgentTaskAction) async throws
    /// Answer a waiting task's question; the server re-checks the person's authority and resumes it.
    func answerTask(id: String, answer: String) async throws
}

/// The shared task thread (AGT-29): people and Q-Kuber talk on a task. A person's message reaches Q-Kuber
/// at its next step or run; the owner's message on a waiting task is the answer.
struct TaskThreadView: Decodable {
    let owner: String
    let status: String
    let goal: String
    let messages: [TaskThreadMessage]
}

struct TaskThreadMessage: Decodable, Identifiable {
    let seq: Int
    let author: String
    let kind: String
    let text: String
    let at: String
    let readOnAttempt: Int?
    var id: Int { seq }
    var authorName: String { author == "agent:kuber" ? "Q-Kuber" : String(author.split(separator: ":", maxSplits: 1).last ?? Substring(author)) }
}

struct TaskThreadPosted: Decodable {
    let answered: Bool
}
