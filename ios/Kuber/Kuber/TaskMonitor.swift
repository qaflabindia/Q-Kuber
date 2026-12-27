import Foundation
import Combine

/// Native presentation state only. The server owns execution, permissions and task transitions.
@MainActor
final class TaskMonitor: ObservableObject {
    @Published private(set) var board: AgentTaskBoard?
    @Published private(set) var loading = false
    @Published private(set) var mutating = false
    @Published private(set) var error: String?
    @Published private(set) var submissionError: String?
    @Published private(set) var pendingRequest: NewAgentTask?
    @Published private(set) var refreshedAt: Date?
    @Published private(set) var decisionsReady = false
    private let service: any AgentTaskService
    private let persistPending: (NewAgentTask?) throws -> Void
    private var revision = 0

    init(service: any AgentTaskService, pending: NewAgentTask? = nil,
         persistPending: @escaping (NewAgentTask?) throws -> Void = { _ in }) {
        self.service = service
        self.pendingRequest = pending
        self.persistPending = persistPending
    }

    func refresh() async {
        guard !mutating else { return }
        revision += 1
        let current = revision
        loading = true
        defer { if revision == current { loading = false } }
        do {
            let next = try await service.taskBoard()
            guard revision == current, !Task.isCancelled else { return }
            board = next; refreshedAt = Date(); error = nil; decisionsReady = true
        } catch {
            guard revision == current, !Task.isCancelled else { return }
            self.error = error.localizedDescription
        }
    }

    /// Keep the exact payload after an uncertain response; retries must use the same request ID.
    func submit(_ request: NewAgentTask) async -> Bool {
        guard !mutating, request.isValid, pendingRequest == nil || pendingRequest == request else { return false }
        pendingRequest = request
        beginMutation()
        defer { mutating = false }
        do {
            try persistPending(request)
            let task = try await service.createTask(request)
            let existing = board?.tasks.filter { $0.id != task.id } ?? []
            board = AgentTaskBoard(workerEnabled: board?.workerEnabled ?? false,
                                   concurrency: board?.concurrency ?? 0, tasks: [task] + existing)
            pendingRequest = nil; submissionError = nil; error = nil
            try? persistPending(nil)
            return true
        } catch let rejection as TaskSubmissionRejected {
            pendingRequest = nil
            try? persistPending(nil)
            submissionError = rejection.localizedDescription
            return false
        } catch {
            submissionError = "Submission was not confirmed. Retry to check the same request safely. \(error.localizedDescription)"
            return false
        }
    }

    func decide(id: String, action: AgentTaskAction) async {
        guard !mutating, decisionsReady, board?.tasks.first(where: { $0.id == id })?.actions.contains(action) == true else { return }
        beginMutation()
        do {
            try await service.decideTask(id: id, action: action)
            error = nil
        } catch {
            self.error = "The action was not confirmed. Refresh the task before trying again. \(error.localizedDescription)"
        }
        let actionError = error
        mutating = false
        await refresh()
        if let actionError { error = actionError }
    }

    /// Answer the question a waiting task asked. Only a waiting task with a question accepts an answer.
    func answer(id: String, text: String) async -> Bool {
        let answer = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !mutating, decisionsReady, !answer.isEmpty, answer.utf16.count <= 2000,
              let task = board?.tasks.first(where: { $0.id == id }), task.status == "waiting", task.question != nil else { return false }
        beginMutation()
        var sent = false
        do {
            try await service.answerTask(id: id, answer: answer)
            error = nil; sent = true
        } catch {
            self.error = "The answer was not confirmed. Refresh the task before trying again. \(error.localizedDescription)"
        }
        let actionError = error
        mutating = false
        await refresh()
        if let actionError { error = actionError }
        return sent
    }

    private func beginMutation() {
        revision += 1 // Ignore reads that began before this mutation.
        loading = false
        mutating = true
        decisionsReady = false
    }
}
