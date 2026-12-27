import Foundation

// Run from the repository root:
// xcrun swiftc -module-cache-path /tmp/kuber-swift-module-cache -swift-version 6 ios/Kuber/Kuber/TaskModels.swift ios/Kuber/Kuber/TaskMonitor.swift ios/Kuber/Tests/TaskMonitorTests.swift -o /tmp/kuber-task-tests
// /tmp/kuber-task-tests
@main
enum TaskMonitorTests {
    @MainActor
    static func main() async throws {
        let board = try JSONDecoder().decode(AgentTaskBoard.self, from: Data("""
        {"workerEnabled":true,"concurrency":4,"transport":"NATS JetStream","storage":"PostgreSQL","tasks":[
          {"id":"task-1","book":"main","project":"ios","status":"blocked","goal":"Prepare a budget","mode":"auto",
           "attempts":1,"createdAt":"2026-11-03T00:00:00.000Z","updatedAt":"2026-11-03T00:01:00.000Z",
           "result":{"reply":"Review this proposal","cards":[{"kind":"write","id":"plan-1"}],
             "trace":[{"tool":"budget","ok":true},{"tool":"check","ok":false}],"outcome":"answered"}}
        ]}
        """.utf8))
        precondition(board.tasks[0].result?.needsReview == true)
        precondition(board.tasks[0].result?.trace.last?.ok == false)
        precondition(board.tasks[0].progress == nil && board.tasks[0].progressAt == nil && board.tasks[0].leaseUntil == nil)

        let running = try JSONDecoder().decode(AgentTask.self, from: Data("""
        {"id":"task-1","book":"main","project":"ios","status":"running","goal":"Verify a build","mode":"auto",
         "attempts":2,"createdAt":"2026-11-03T00:00:00.000Z","updatedAt":"2026-11-03T00:01:00.000Z","result":null,
         "progressAt":"2026-11-03T00:01:06.000Z","leaseUntil":"2026-11-03T00:02:30.000Z",
         "progress":{"attempt":2,"startedAt":"2026-11-03T00:01:00.000Z","stepLimit":32,"step":4,
           "deadline":"2026-11-03T00:16:00.000Z","current":"Running bash: cargo test",
           "counts":{"tools":3,"succeeded":2,"failed":1,"plans":2,"writes":1,"files":1},
           "log":[{"at":"2026-11-03T00:01:05.000Z","level":"ok","text":"Read build instructions"},
                  {"at":"2026-11-03T00:01:06.000Z","level":"error","text":"A tool call failed"}]}}
        """.utf8))
        guard let progress = running.progress else { preconditionFailure("Running task progress was not decoded") }
        precondition(progress.attempt == 2 && progress.step == 4 && progress.stepLimit == 32)
        precondition(progress.current == "Running bash: cargo test" && progress.deadline == "2026-11-03T00:16:00.000Z")
        precondition(progress.counts.tools == 3 && progress.counts.failed == 1 && progress.counts.plans == 2
                     && progress.counts.writes == 1 && progress.counts.files == 1)
        precondition(progress.log.map(\.level) == ["ok", "error"] && progress.log.last?.text == "A tool call failed")
        precondition(running.progressAt == "2026-11-03T00:01:06.000Z" && running.leaseUntil == "2026-11-03T00:02:30.000Z")

        let stopped = try JSONDecoder().decode(AgentTask.self, from: Data("""
        {"id":"stopped-1","book":"main","project":"ios","status":"blocked","goal":"Verify a build","mode":"auto",
         "attempts":1,"createdAt":"2026-11-03T00:00:00.000Z","updatedAt":"2026-11-03T00:01:00.000Z","result":null,
         "progressAt":"2026-11-03T00:01:00.000Z","leaseUntil":null,
         "progress":{"attempt":1,"startedAt":"2026-11-03T00:00:00.000Z","finishedAt":"2026-11-03T00:01:00.000Z",
           "step":0,"current":"Stopped with an error","error":"Runtime unavailable","outcome":"Needs review before retry",
           "counts":{"tools":0,"failed":0,"plans":0,"writes":0,"files":0},"log":[]}}
        """.utf8))
        precondition(stopped.progress?.error == "Runtime unavailable" && stopped.progress?.outcome == "Needs review before retry")
        precondition(stopped.progress?.finishedAt == "2026-11-03T00:01:00.000Z" && stopped.progress?.stepLimit == nil && stopped.leaseUntil == nil)

        let actions: [String: [AgentTaskAction]] = [
            "not_started": [.start, .cancel], "queued": [.cancel], "running": [.stop], "waiting": [.cancel], "blocked": [.retry, .cancel],
            "failed": [.retry, .cancel], "completed": [], "cancelled": [], "future_status": [],
        ]
        for (state, expected) in actions {
            precondition(task(state).actions == expected)
        }
        let request = NewAgentTask(goal: "  Build an iOS view  ", project: " ios.app-1 ", mode: "auto", start: true)
        precondition(request.isValid && request.goal == "Build an iOS view" && request.project == "ios.app-1")
        precondition(UUID(uuidString: request.requestId) != nil)
        let blank = NewAgentTask(goal: "x", project: "  ", mode: "finance", start: false)
        let encoded = try JSONSerialization.jsonObject(with: JSONEncoder().encode(blank)) as! [String: Any]
        precondition(encoded["project"] == nil && encoded["start"] as? Bool == false)
        for project in ["../escape", "a/b", "_leading", String(repeating: "a", count: 81), "தமிழ்"] {
            precondition(!NewAgentTask(goal: "x", project: project, mode: "auto", start: true).isValid)
        }
        precondition(!NewAgentTask(goal: " \n ", project: "", mode: "auto", start: true).isValid)
        precondition(!NewAgentTask(goal: String(repeating: "😀", count: 1001), project: "", mode: "auto", start: true).isValid)
        precondition(!NewAgentTask(goal: "x", project: "", mode: "unknown", start: true).isValid)

        let service = FakeTaskService()
        var journal: NewAgentTask?
        let monitor = TaskMonitor(service: service) { journal = $0 }
        // Two overlapping refreshes finish in reverse order. The older response must not win.
        let first = Task { await monitor.refresh() }
        await eventually { service.reads.count == 1 }
        let second = Task { await monitor.refresh() }
        await eventually { service.reads.count == 2 }
        service.reads[1].resume(returning: board)
        await second.value
        service.reads[0].resume(returning: AgentTaskBoard(workerEnabled: false, concurrency: 0, tasks: []))
        await first.value
        precondition(monitor.board?.tasks.count == 1 && !monitor.loading)

        // The first POST reached the server but its response was lost. An exact retry is required.
        let submit = Task { await monitor.submit(request) }
        await eventually { service.creates.count == 1 }
        precondition(journal == request)
        let duplicate = await monitor.submit(request)
        precondition(!duplicate && service.creates.count == 1)
        service.creates[0].resume(throwing: FixtureError.offline)
        let submitted = await submit.value
        precondition(!submitted && monitor.pendingRequest == request)
        let changed = await monitor.submit(blank)
        precondition(!changed && service.creates.count == 1)
        // Simulate app relaunch: restore the same secured request, including its requestId.
        let restored = try JSONDecoder().decode(NewAgentTask.self, from: JSONEncoder().encode(journal!))
        let reopened = TaskMonitor(service: service, pending: restored) { journal = $0 }
        let retry = Task { await reopened.submit(restored) }
        await eventually { service.creates.count == 2 }
        precondition(service.requests[0] == service.requests[1])
        service.creates[1].resume(returning: task("queued"))
        let retried = await retry.value
        precondition(retried && reopened.pendingRequest == nil && journal == nil)

        // A known rejection permits correcting the form; it is not an uncertain execution.
        let denied = Task { await reopened.submit(blank) }
        await eventually { service.creates.count == 3 }
        service.creates[2].resume(throwing: TaskSubmissionRejected(message: "Queue full"))
        let accepted = await denied.value
        precondition(!accepted && reopened.pendingRequest == nil && journal == nil)
        precondition(reopened.submissionError == "Queue full")

        let baseline = Task { await monitor.refresh() }
        await eventually { service.reads.count == 3 }
        service.reads[2].resume(returning: board)
        await baseline.value
        // A pre-action read cannot overwrite the result of the action's reconciliation refresh.
        let stale = Task { await monitor.refresh() }
        await eventually { service.reads.count == 4 }
        let action = Task { await monitor.decide(id: "task-1", action: .retry) }
        await eventually { service.decisions.count == 1 }
        service.decisions[0].resume()
        await eventually { service.reads.count == 5 }
        service.reads[4].resume(returning: AgentTaskBoard(workerEnabled: true, concurrency: 4, tasks: [running]))
        await action.value
        service.reads[3].resume(returning: board)
        await stale.value
        precondition(monitor.board?.tasks[0].status == "running")
        precondition(monitor.board?.tasks[0].progress?.current == "Running bash: cargo test")
        await monitor.decide(id: "task-1", action: .cancel)
        precondition(service.decisions.count == 1) // Running work has no cancel endpoint action.

        // Retain rows on an offline refresh and leave uncertain action buttons disabled.
        let load = Task { await monitor.refresh() }
        await eventually { service.reads.count == 6 }
        service.reads[5].resume(returning: board)
        await load.value
        let uncertain = Task { await monitor.decide(id: "task-1", action: .retry) }
        await eventually { service.decisions.count == 2 }
        service.decisions[1].resume(throwing: FixtureError.offline)
        await eventually { service.reads.count == 7 }
        service.reads[6].resume(throwing: FixtureError.offline)
        await uncertain.value
        precondition(monitor.board?.tasks.count == 1 && monitor.error != nil && !monitor.decisionsReady)
        await monitor.decide(id: "task-1", action: .retry)
        precondition(service.decisions.count == 2)

        // Never send if the private request journal cannot be saved first.
        let locked = TaskMonitor(service: service) { _ in throw FixtureError.offline }
        let sent = await locked.submit(request)
        precondition(!sent && service.creates.count == 3)
        // A waiting task carries its question, plan and check; the person answers and the task resumes.
        let waiting = try JSONDecoder().decode(AgentTask.self, from: Data("""
        {"id":"wait-1","book":"main","project":"ar","status":"waiting","goal":"Customer follow-ups","mode":"finance",
         "attempts":1,"createdAt":"2026-11-03T00:00:00.000Z","updatedAt":"2026-11-03T00:01:00.000Z","progressAt":null,"leaseUntil":null,
         "result":{"reply":"","trace":[],"cards":[],"check":{"verdict":"pass","by":"rules","findings":[]}},"progress":null,
         "question":{"question":"English or Tamil?","options":["English","Tamil"]},"stopRequested":false,"parentId":null,"resources":["account:BANK"],
         "plan":{"objective":"Follow-ups ready","steps":[{"title":"Find receipts","status":"done"},{"title":"Ask the language","status":"in_progress"}]}}
        """.utf8))
        precondition(waiting.statusLabel == "Waiting for your answer" && waiting.actions == [.cancel])
        precondition(waiting.question?.options == ["English", "Tamil"] && waiting.plan?.done == 1 && waiting.plan?.deliverables == [])
        precondition(waiting.plan?.steps.first?.symbol == "checkmark.circle.fill" && waiting.result?.check?.passed == true && waiting.resources == ["account:BANK"])
        let stopping = AgentTask(id: "s", book: "main", project: "p", status: "running", goal: "g", mode: "auto", attempts: 1, createdAt: "", updatedAt: "",
                                 result: nil, progress: nil, progressAt: nil, leaseUntil: nil, stopRequested: true)
        precondition(stopping.actions.isEmpty)   // a stop already requested is not offered again
        let asker = TaskMonitor(service: service)
        let loadWaiting = Task { await asker.refresh() }
        await eventually { service.reads.count == 8 }
        service.reads[7].resume(returning: AgentTaskBoard(workerEnabled: true, concurrency: 4, tasks: [waiting]))
        await loadWaiting.value
        let blankAnswer = await asker.answer(id: "wait-1", text: "  ")
        precondition(!blankAnswer && service.answers.isEmpty)
        let answering = Task { await asker.answer(id: "wait-1", text: " English ") }
        await eventually { service.reads.count == 9 }
        precondition(service.answers.count == 1 && service.answers[0] == ("wait-1", "English"))
        service.reads[8].resume(returning: AgentTaskBoard(workerEnabled: true, concurrency: 4, tasks: [task("queued")]))
        let answered = await answering.value
        precondition(answered && asker.error == nil)
        let notWaiting = await asker.answer(id: "task-1", text: "English")
        precondition(!notWaiting && service.answers.count == 1)
        print("Native task contracts, progress, idempotent retries, restored submissions and refresh/action races passed")
    }

    @MainActor
    static func eventually(_ condition: () -> Bool) async {
        for _ in 0..<1000 {
            if condition() { return }
            await Task.yield()
        }
        preconditionFailure("Async fixture did not reach its expected state")
    }

    static func task(_ status: String) -> AgentTask {
        AgentTask(id: "task-1", book: "main", project: "ios", status: status, goal: "Build iOS", mode: "auto",
                  attempts: 1, createdAt: "2026-11-03T00:00:00Z", updatedAt: "2026-11-03T00:00:00Z", result: nil,
                  progress: nil, progressAt: nil, leaseUntil: nil)
    }
}

enum FixtureError: Error { case offline }

@MainActor
final class FakeTaskService: AgentTaskService {
    var reads: [CheckedContinuation<AgentTaskBoard, Error>] = []
    var creates: [CheckedContinuation<AgentTask, Error>] = []
    var requests: [NewAgentTask] = []
    var decisions: [CheckedContinuation<Void, Error>] = []

    func taskBoard() async throws -> AgentTaskBoard {
        try await withCheckedThrowingContinuation { reads.append($0) }
    }
    func createTask(_ request: NewAgentTask) async throws -> AgentTask {
        requests.append(request)
        return try await withCheckedThrowingContinuation { creates.append($0) }
    }
    func decideTask(id: String, action: AgentTaskAction) async throws {
        try await withCheckedThrowingContinuation { decisions.append($0) }
    }
    var answers: [(String, String)] = []
    func answerTask(id: String, answer: String) async throws { answers.append((id, answer)) }
}
