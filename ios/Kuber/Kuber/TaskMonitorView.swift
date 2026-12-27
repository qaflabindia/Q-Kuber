import SwiftUI

struct TaskMonitorView: View {
    @Environment(\.scenePhase) private var scenePhase
    @StateObject private var monitor: TaskMonitor
    @State private var showingComposer = false
    private let states = ["waiting", "running", "queued", "not_started", "blocked", "failed", "completed", "cancelled"]

    init() {
        let api = APIClient.shared
        let key = api.pendingTaskKey
        let pending = KeychainStore.get(key).flatMap { try? JSONDecoder().decode(NewAgentTask.self, from: $0) }
        _monitor = StateObject(wrappedValue: TaskMonitor(service: api, pending: pending) { request in
            if let request {
                guard KeychainStore.set(try JSONEncoder().encode(request), key: key) else {
                    throw APIError.transport("Unlock your device so Q-Kuber can save the submission before sending it.")
                }
            } else { KeychainStore.remove(key) }
        })
    }

    var body: some View {
        NavigationStack {
            List {
                Group {
                Section {
                    if let board = monitor.board, monitor.refreshedAt != nil {
                        Label(board.workerEnabled ? "Background worker is active" : "Background worker is unavailable",
                              systemImage: board.workerEnabled ? "checkmark.circle" : "exclamationmark.triangle")
                            .foregroundStyle(board.workerEnabled ? .primary : .secondary)
                        Text("Work continues when you close Q-Kuber. Pull to refresh; this screen also updates automatically.")
                            .font(.footnote).foregroundStyle(.secondary)
                        if let date = monitor.refreshedAt {
                            Text("Updated \(date.formatted(date: .omitted, time: .standard))")
                                .font(.caption).foregroundStyle(.secondary)
                        }
                    } else if monitor.loading {
                        ProgressView("Loading tasks…")
                    } else if monitor.board != nil {
                        Text("Task accepted. Refresh to check background progress.")
                    }
                    if let error = monitor.error {
                        Text(error).font(.footnote).foregroundStyle(.red)
                        Button("Refresh tasks") { Task { await monitor.refresh() } }
                            .disabled(monitor.loading || monitor.mutating)
                    }
                    if monitor.pendingRequest != nil {
                        Button("Check unconfirmed submission") { showingComposer = true }
                    }
                }

                if let board = monitor.board, board.tasks.isEmpty {
                    ContentUnavailableView("No tasks yet", systemImage: "checklist",
                                           description: Text("Add work to the queue or save it to begin later."))
                }
                ForEach(states, id: \.self) { status in
                    let tasks = monitor.board?.tasks.filter { $0.status == status } ?? []
                    if let first = tasks.first {
                        Section("\(first.statusLabel) · \(tasks.count)") {
                            ForEach(tasks) { task in
                                NavigationLink {
                                    AgentTaskDetail(id: task.id, monitor: monitor)
                                } label: {
                                    VStack(alignment: .leading, spacing: 6) {
                                        Text(task.goal).lineLimit(3)
                                        Text(task.project).font(.caption).foregroundStyle(.secondary)
                                        if task.status == "waiting", let question = task.question {
                                            Label(question.question, systemImage: "questionmark.bubble").font(.footnote).lineLimit(2)
                                        }
                                        if task.parentId != nil {
                                            Text("Subtask").font(.caption2).foregroundStyle(.tint)
                                        }
                                        if task.status == "running", let progress = task.progress {
                                            Text(progress.current).font(.footnote).foregroundStyle(.secondary).lineLimit(2)
                                        }
                                    }.padding(.vertical, 4)
                                }
                            }
                        }
                    }
                }
                let unknown = monitor.board?.tasks.filter { !states.contains($0.status) } ?? []
                if !unknown.isEmpty {
                    Section("Other tasks") {
                        ForEach(unknown) { task in
                            NavigationLink(task.goal) { AgentTaskDetail(id: task.id, monitor: monitor) }
                        }
                    }
                }
                }
                .kuberRows()
            }
            .kuberScreen()
            .navigationTitle("Tasks")
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button { showingComposer = true } label: { Label("New task", systemImage: "plus") }
                        .disabled(monitor.mutating)
                }
            }
            .refreshable { await monitor.refresh() }
            .sheet(isPresented: $showingComposer) { AgentTaskComposer(monitor: monitor) }
        }
        .task(id: scenePhase) {
            guard scenePhase == .active else { return }
            while !Task.isCancelled {
                await monitor.refresh()
                do { try await Task.sleep(for: .seconds(5)) } catch { return }
            }
        }
    }
}

private struct AgentTaskDetail: View {
    let id: String
    @ObservedObject var monitor: TaskMonitor
    @State private var decision: AgentTaskAction?

    var body: some View {
        List {
            Group {
            if let task = monitor.board?.tasks.first(where: { $0.id == id }) {
                Section(task.statusLabel) {
                    Text(task.goal).textSelection(.enabled)
                    LabeledContent("Project", value: task.project)
                    LabeledContent("Mode", value: task.mode.capitalized)
                    LabeledContent("Attempts", value: String(task.attempts))
                    if task.status == "running", task.progress == nil {
                        Label("Q-Kuber is working in the background", systemImage: "gearshape.2")
                    }
                    if let parentId = task.parentId {
                        let parent = monitor.board?.tasks.first(where: { $0.id == parentId })
                        LabeledContent("Subtask of", value: parent.map { String($0.goal.prefix(60)) } ?? "another task")
                    }
                    if let resources = task.resources, !resources.isEmpty {
                        LabeledContent("Locks", value: resources.joined(separator: ", "))
                    }
                    if task.stopRequested == true {
                        Label("Stopping after the current step. A tool already running is never cut off.", systemImage: "stop.circle")
                            .foregroundStyle(.secondary)
                    }
                    if task.status == "blocked", task.result == nil {
                        Text("Execution stopped without a confirmed result. Check any effects before retrying.")
                            .foregroundStyle(.secondary)
                    }
                }
                if task.status == "waiting", let question = task.question {
                    AgentQuestionSection(taskId: task.id, question: question, monitor: monitor)
                }
                if let plan = task.plan ?? task.progress?.plan {
                    AgentPlanSection(plan: plan)
                }
                if task.parentId == nil {
                    TaskThreadSection(taskId: task.id, status: task.status, monitor: monitor)
                }
                if let check = task.result?.check ?? task.progress?.check {
                    Section("Independent check") {
                        Label(check.passed ? "Passed" : "Did not pass", systemImage: check.passed ? "checkmark.seal" : "xmark.seal")
                            .foregroundStyle(check.passed ? Color.primary : Color.red)
                        Text(check.by == "rules" ? "Checked by rules" : "Checked by rules and a separate model check")
                            .font(.footnote).foregroundStyle(.secondary)
                        ForEach(check.findings, id: \.self) { Text($0).font(.footnote) }
                        if let note = check.note { Text(note).font(.footnote).foregroundStyle(.secondary) }
                    }
                }
                if let progress = task.progress {
                    AgentTaskAttempt(task: task, progress: progress)
                }
                if let result = task.result {
                    Section("Result") {
                        Text(result.reply).textSelection(.enabled)
                        if result.needsReview {
                            Label("Review proposed changes in the Workspace tab.", systemImage: "checkmark.shield")
                        }
                    }
                    if (task.progress?.log.isEmpty ?? true), !result.trace.isEmpty {
                        Section("Activity") {
                            ForEach(Array(result.trace.enumerated()), id: \.offset) { _, trace in
                                Label(trace.tool, systemImage: trace.ok ? "checkmark.circle" : "exclamationmark.triangle")
                                    .font(.footnote)
                                    .accessibilityLabel("\(trace.tool): \(trace.ok ? "succeeded" : "failed")")
                            }
                        }
                    }
                }
                if let error = monitor.error { Section { Text(error).foregroundStyle(.red) } }
                if !task.actions.isEmpty {
                    Section {
                        ForEach(task.actions, id: \.self) { action in
                            Button(action.label, role: action == .cancel ? .destructive : nil) {
                                decision = action
                            }.disabled(monitor.mutating || !monitor.decisionsReady)
                        }
                    }
                }
            } else {
                ContentUnavailableView("Task is outside the current list", systemImage: "checklist",
                                       description: Text("The server returns your latest 100 tasks. Refresh or open Workspace to find older work."))
            }
            }
            .kuberRows()
        }
        .kuberScreen()
        .navigationTitle("Task details")
        .refreshable { await monitor.refresh() }
        .confirmationDialog(decision?.label ?? "Task action", isPresented: Binding(
            get: { decision != nil }, set: { if !$0 { decision = nil } }
        ), titleVisibility: .visible) {
            if let action = decision {
                Button(action.label, role: action == .cancel ? .destructive : nil) {
                    Task { await monitor.decide(id: id, action: action) }
                    decision = nil
                }
            }
            Button("Keep task unchanged", role: .cancel) { decision = nil }
        } message: {
            Text(decision == .retry ? "Review the previous result and any effects before retrying. Q-Kuber will make another attempt in the same project."
                 : decision == .stop ? "Q-Kuber stops at the next step boundary. A tool already running finishes first." : "This updates the shared task queue.")
        }
    }
}

/// The question a waiting task asks: option buttons when the agent offered choices, or a typed answer.
private struct AgentQuestionSection: View {
    let taskId: String
    let question: AgentQuestion
    @ObservedObject var monitor: TaskMonitor
    @State private var answer = ""

    var body: some View {
        Section("Q-Kuber asks") {
            Text(question.question).font(.headline).textSelection(.enabled)
            if let why = question.why { Text(why).font(.footnote).foregroundStyle(.secondary) }
            ForEach(question.options ?? [], id: \.self) { option in
                Button(option) { send(option) }.disabled(monitor.mutating || !monitor.decisionsReady)
            }
            TextField("Type your answer", text: $answer, axis: .vertical).lineLimit(1...6)
            Button("Send answer") { send(answer) }
                .disabled(monitor.mutating || !monitor.decisionsReady || answer.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            Text("The task continues where it stopped, with your answer. Q-Kuber checks your access again before it resumes.")
                .font(.footnote).foregroundStyle(.secondary)
        }
    }

    private func send(_ text: String) {
        Task { if await monitor.answer(id: taskId, text: text) { answer = "" } }
    }
}

/// The shared task thread (AGT-29): Q-Kuber's questions and replies, and what people wrote on the task.
private struct TaskThreadSection: View {
    let taskId: String
    let status: String
    @ObservedObject var monitor: TaskMonitor
    @State private var thread: TaskThreadView?
    @State private var text = ""
    @State private var sending = false
    @State private var note: String?
    private let api = APIClient.shared

    var body: some View {
        Section("Thread") {
            ForEach(thread?.messages ?? []) { m in
                VStack(alignment: .leading, spacing: 2) {
                    Text(m.authorName).font(.caption.weight(.semibold)).foregroundStyle(m.kind == "agent" ? KuberPalette.brass : Color.primary)
                    Text(m.text).font(.subheadline).textSelection(.enabled)
                    if m.kind == "person" {
                        Text(m.readOnAttempt.map { "Q-Kuber read this on attempt \($0)" } ?? "Q-Kuber reads this at its next step")
                            .font(.caption2).foregroundStyle(.secondary)
                    }
                }
                .accessibilityElement(children: .combine)
            }
            TextField(status == "waiting" ? "Your message is sent as your answer" : "Write to Q-Kuber or the people on this task", text: $text, axis: .vertical).lineLimit(1...6)
            Button("Send") { send() }
                .disabled(sending || text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            if let note { Text(note).font(.footnote).foregroundStyle(.secondary) }
        }
        .task(id: status) { await load() }
    }

    private func load() async { thread = try? await api.taskThread(id: taskId) }

    private func send() {
        let body = text.trimmingCharacters(in: .whitespacesAndNewlines)
        sending = true
        Task {
            do {
                let answered = try await api.postTaskMessage(id: taskId, text: body)
                text = ""
                note = answered ? "Sent as your answer: the task continues with it." : "Sent. Q-Kuber reads it at its next step, or when the task runs again."
            } catch { note = "Not sent. \(error.localizedDescription)" }
            sending = false
            await load()
            await monitor.refresh()
        }
    }
}

/// The plan the agent keeps current: objective, steps and the checks that mean done.
private struct AgentPlanSection: View {
    let plan: AgentPlan

    var body: some View {
        Section("Plan · \(plan.done) of \(plan.steps.count) steps done") {
            Text(plan.objective).font(.subheadline.weight(.semibold))
            ForEach(Array(plan.steps.enumerated()), id: \.offset) { _, step in
                Label(step.title, systemImage: step.symbol)
                    .foregroundStyle(step.status == "blocked" ? Color.red : step.status == "done" ? Color.secondary : Color.primary)
                    .accessibilityLabel("\(step.title): \(step.status.replacingOccurrences(of: "_", with: " "))")
            }
            if !plan.doneChecks.isEmpty {
                DisclosureGroup("Done when") {
                    ForEach(plan.doneChecks, id: \.self) { Text($0).font(.footnote) }
                }
            }
        }
    }
}

private struct AgentTaskAttempt: View {
    let task: AgentTask
    let progress: AgentTaskProgress

    var body: some View {
        Section("Attempt \(progress.attempt)") {
            VStack(alignment: .leading, spacing: 4) {
                Text("Current activity").font(.caption).foregroundStyle(.secondary)
                Text(progress.current).textSelection(.enabled)
            }
            .accessibilityElement(children: .combine)
            if let limit = progress.stepLimit, limit > 0 {
                ProgressView(value: Double(min(max(progress.step, 0), limit)), total: Double(limit)) {
                    Text("Step \(progress.step) of \(limit)")
                }
            } else if progress.step > 0 {
                LabeledContent("Step", value: progress.step.formatted())
            }
            if let lastUpdate = date(task.progressAt) {
                LabeledContent("Last update", value: lastUpdate.formatted(date: .abbreviated, time: .shortened))
            }
            if let startedAt = date(progress.startedAt) {
                if task.status == "running" {
                    let deadline = date(progress.deadline)
                    let leaseUntil = date(task.leaseUntil)
                    TimelineView(.periodic(from: .now, by: 1)) { context in
                        VStack(spacing: 8) {
                            LabeledContent("Elapsed", value: duration(from: startedAt, to: context.date))
                            if let deadline {
                                LabeledContent("Time remaining", value: duration(from: context.date, to: deadline))
                            }
                            if let leaseUntil {
                                Label(leaseUntil > context.date ? "Worker lease is active" : "Worker lease expired",
                                      systemImage: leaseUntil > context.date ? "checkmark.circle" : "exclamationmark.triangle")
                                    .frame(maxWidth: .infinity, alignment: .leading)
                            }
                        }
                    }
                } else if let finishedAt = date(progress.finishedAt) {
                    LabeledContent("Elapsed", value: duration(from: startedAt, to: finishedAt))
                }
            }
            if let error = progress.error {
                Label(error, systemImage: "exclamationmark.triangle").textSelection(.enabled)
                    .accessibilityLabel("Error: \(error)")
            }
            if let outcome = progress.outcome {
                Text(outcome).textSelection(.enabled)
            }
        }
        Section("Work counts") {
            LabeledContent("Tool calls", value: progress.counts.tools.formatted())
            LabeledContent("Tool failures", value: progress.counts.failed.formatted())
            LabeledContent("Plans prepared", value: progress.counts.plans.formatted())
            LabeledContent("Plans for approval", value: progress.counts.writes.formatted())
            LabeledContent("File changes", value: progress.counts.files.formatted())
        }
        if !progress.log.isEmpty {
            Section("Recent activity") {
                ForEach(Array(progress.log.enumerated().reversed()), id: \.offset) { _, entry in
                    let symbol = switch entry.level {
                    case "error": "exclamationmark.triangle"
                    case "ok": "checkmark.circle"
                    default: "info.circle"
                    }
                    VStack(alignment: .leading, spacing: 4) {
                        Label(entry.text, systemImage: symbol)
                            .accessibilityLabel(entry.level == "error" ? "Error: \(entry.text)" : entry.text)
                        if let timestamp = date(entry.at) {
                            Text(timestamp, style: .time).font(.caption).foregroundStyle(.secondary)
                        }
                    }
                    .accessibilityElement(children: .combine)
                }
            }
        }
    }

    private func date(_ timestamp: String?) -> Date? {
        guard let timestamp else { return nil }
        return (try? Date.ISO8601FormatStyle(includingFractionalSeconds: true).parse(timestamp))
            ?? (try? Date.ISO8601FormatStyle().parse(timestamp))
    }

    private func duration(from start: Date, to end: Date) -> String {
        Duration.seconds(max(0, Int(end.timeIntervalSince(start))))
            .formatted(.units(allowed: [.hours, .minutes, .seconds], width: .abbreviated))
    }
}

private struct AgentTaskComposer: View {
    @Environment(\.dismiss) private var dismiss
    @ObservedObject var monitor: TaskMonitor
    @State private var goal = ""
    @State private var project = ""
    @State private var mode = "auto"
    @State private var start = true

    private var request: NewAgentTask { NewAgentTask(goal: goal, project: project, mode: mode, start: start) }

    var body: some View {
        NavigationStack {
            Form {
                Group {
                Section("What should Q-Kuber do?") {
                    TextField("Describe the outcome you need", text: $goal, axis: .vertical).lineLimit(4...12)
                    Text("\(goal.utf16.count) / 2000").font(.caption).foregroundStyle(.secondary)
                }.disabled(monitor.pendingRequest != nil || monitor.mutating)
                Section {
                    TextField("Project (optional)", text: $project)
                        .textInputAutocapitalization(.never).autocorrectionDisabled()
                    Text("Use letters, numbers, dots, underscores or hyphens, up to 80 characters. Leave blank for a separate project.")
                        .font(.footnote).foregroundStyle(.secondary)
                    Picker("Mode", selection: $mode) {
                        Text("Auto").tag("auto")
                        Text("Finance").tag("finance")
                        Text("Development").tag("administration")
                    }
                    Toggle("Queue immediately", isOn: $start)
                }.disabled(monitor.pendingRequest != nil || monitor.mutating)
                if let error = monitor.submissionError {
                    Section { Text(error).foregroundStyle(.red) }
                }
                Section {
                    Button(monitor.pendingRequest != nil ? "Retry same submission" : (start ? "Queue task" : "Save for later")) {
                        let submitted = monitor.pendingRequest ?? request
                        Task {
                            if await monitor.submit(submitted) { dismiss() }
                        }
                    }.disabled(monitor.mutating || !request.isValid)
                    if monitor.mutating { ProgressView("Submitting task…") }
                }
                }
                .kuberRows()
            }
            .kuberScreen()
            .navigationTitle("New task")
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Close") { dismiss() }.disabled(monitor.mutating) } }
            .interactiveDismissDisabled(monitor.mutating)
            .onAppear {
                if let pending = monitor.pendingRequest {
                    goal = pending.goal; project = pending.project ?? ""; mode = pending.mode; start = pending.start
                }
            }
            .disabled(monitor.mutating)
        }
    }
}
