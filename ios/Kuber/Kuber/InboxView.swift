import SwiftUI

/// Native approval inbox (AGT-19, AGT-12, AGT-20): plans waiting for this person, hand-offs to their
/// role, what waits for others, what Q-Kuber remembers, and scheduled work. Plans are approved in the
/// Workspace tab, where the passkey and separation-of-duties checks run; everything here the core
/// authorizes again on each request.
struct InboxView: View {
    @Environment(\.scenePhase) private var scenePhase
    @State private var inbox: AgentInbox?
    @State private var schedules: [AgentSchedule] = []
    @State private var notifications: AgentNotifications?
    @State private var installs: [CapabilityInstall] = []
    @State private var loading = false
    @State private var busy = false
    @State private var error: String?
    @State private var notes: [String: String] = [:]
    private let api = APIClient.shared

    var body: some View {
        NavigationStack {
            List {
                Group {
                if let error { Section { Text(error).foregroundStyle(.red) } }
                if let notifications, !notifications.items.isEmpty {
                    Section {
                        ForEach(notifications.items) { n in
                            HStack(alignment: .top, spacing: 10) {
                                Image(systemName: n.symbol).foregroundStyle(n.read ? Color.secondary : KuberPalette.brass)
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(n.title).font(.subheadline.weight(n.read ? .regular : .semibold))
                                    if !n.detail.isEmpty { Text(n.detail).font(.caption).foregroundStyle(.secondary) }
                                }
                            }
                            .swipeActions {
                                if !n.read { Button("Read") { act { try await api.markNotificationRead(id: n.id) } }.disabled(busy) }
                            }
                            .accessibilityElement(children: .combine)
                            .accessibilityHint(n.read ? "" : "Swipe to mark read")
                        }
                        if notifications.unread > 1 {
                            Button("Mark all read") { act { try await api.markNotificationRead(id: "all") } }.disabled(busy)
                        }
                    } header: { Text("Notifications · \(notifications.unread) unread") }
                }
                let pendingInstalls = installs.filter { $0.status == "requested" }
                if !pendingInstalls.isEmpty {
                    Section("Install requests · \(pendingInstalls.count)") {
                        ForEach(pendingInstalls) { ins in
                            VStack(alignment: .leading, spacing: 6) {
                                Text(ins.name).font(.subheadline.weight(.semibold))
                                Text("\(ins.pinnedLabel). Asked for \(ins.requestedBy.split(separator: ":").last.map(String.init) ?? ins.requestedBy). Installing applies this exact version; Q-Kuber can use it from the next task.")
                                    .font(.caption).foregroundStyle(.secondary)
                                HStack {
                                    Button("Install") { act { try await api.decideCapabilityInstall(id: ins.id, action: .install, mode: ins.kind == "skill" ? "auto" : nil) } }
                                    Button("Decline", role: .destructive) { act { try await api.decideCapabilityInstall(id: ins.id, action: .decline) } }
                                }
                                .buttonStyle(KuberSecondaryButtonStyle(compact: true)).disabled(busy)
                            }
                        }
                    }
                }
                if let inbox {
                    if inbox.tasksWaiting > 0 {
                        Section {
                            Label("\(inbox.tasksWaiting) agent task\(inbox.tasksWaiting == 1 ? "" : "s") waiting for your answer in Tasks", systemImage: "questionmark.bubble")
                        }
                    }
                    Section("For you to approve · \(inbox.forYou.count)") {
                        if inbox.forYou.isEmpty { Text("Nothing waits for your approval.").foregroundStyle(.secondary) }
                        ForEach(inbox.forYou) { plan in
                            VStack(alignment: .leading, spacing: 4) {
                                Text(plan.title).font(.headline)
                                Text(plan.summary).font(.footnote)
                                Text("Prepared \(plan.preparedByAgent ? "by Q-Kuber for" : "by") \(principalName(plan.preparedBy))").font(.caption).foregroundStyle(.secondary)
                            }.accessibilityElement(children: .combine)
                        }
                        if !inbox.forYou.isEmpty {
                            Label("Approve in the Workspace tab, where your passkey confirms it.", systemImage: "checkmark.shield").font(.footnote)
                        }
                    }
                    Section("Handed to your role · \(inbox.handOffs.toMe.count)") {
                        if inbox.handOffs.toMe.isEmpty { Text("No open hand-offs.").foregroundStyle(.secondary) }
                        ForEach(inbox.handOffs.toMe) { h in
                            VStack(alignment: .leading, spacing: 6) {
                                Text(h.isCapabilityRequest ? "Capability request" : "Hand-off").font(.caption).foregroundStyle(.secondary)
                                Text(h.title).font(.headline)
                                if !h.detail.isEmpty { Text(h.detail).font(.footnote).textSelection(.enabled) }
                                Text("From \(principalName(h.from)) via Q-Kuber").font(.caption).foregroundStyle(.secondary)
                                TextField("Note (optional)", text: Binding(get: { notes[h.id] ?? "" }, set: { notes[h.id] = String($0.prefix(500)) }))
                                HStack {
                                    Button("Mark done") { act { try await api.decideHandOff(id: h.id, status: .done, note: notes[h.id] ?? "") } }
                                        .buttonStyle(KuberPrimaryButtonStyle(compact: true))
                                    Button("Decline") { act { try await api.decideHandOff(id: h.id, status: .declined, note: notes[h.id] ?? "") } }
                                        .buttonStyle(KuberSecondaryButtonStyle(compact: true))
                                }.disabled(busy)
                            }.padding(.vertical, 4)
                        }
                    }
                    let waitingFromMe = inbox.handOffs.fromMe.filter { $0.status == "open" }
                    Section("Waiting for someone else · \(inbox.yours.count + waitingFromMe.count)") {
                        if inbox.yours.isEmpty && waitingFromMe.isEmpty { Text("Nothing you prepared is waiting.").foregroundStyle(.secondary) }
                        ForEach(inbox.yours) { plan in
                            Text("\(plan.title) · another person approves it").font(.footnote)
                        }
                        ForEach(waitingFromMe) { h in
                            HStack {
                                Text("\(h.title) · handed to \(h.toRole.replacingOccurrences(of: "_", with: " "))").font(.footnote)
                                Spacer()
                                Button("Withdraw") { act { try await api.decideHandOff(id: h.id, status: .declined, note: "") } }.disabled(busy)
                            }
                        }
                        if !inbox.notYours.isEmpty {
                            DisclosureGroup("Other plans you may not approve (\(inbox.notYours.count))") {
                                ForEach(inbox.notYours) { plan in Text("\(plan.title) · \(plan.reason ?? "")").font(.footnote) }
                            }
                        }
                    }
                    Section {
                        if inbox.memory.isEmpty { Text("Nothing remembered yet. Tell Q-Kuber a lasting preference and it will offer to keep it.").foregroundStyle(.secondary) }
                        ForEach(inbox.memory) { m in
                            VStack(alignment: .leading, spacing: 4) {
                                Text(m.tag).font(.caption).foregroundStyle(m.status == "proposed" ? Color.orange : Color.secondary)
                                Text(m.text)
                                HStack {
                                    if m.status == "proposed" && inbox.mayConfirmMemory {
                                        Button("Confirm") { act { try await api.memoryAction(id: m.id, action: .confirm) } }
                                    }
                                    if m.mayForget(confirmer: inbox.mayConfirmMemory) {
                                        Button("Forget", role: .destructive) { act { try await api.memoryAction(id: m.id, action: .forget) } }
                                    }
                                }.buttonStyle(.borderless).disabled(busy)
                            }
                        }
                    } header: { Text("What Q-Kuber remembers · \(inbox.memory.count)") }
                      footer: { Text("Yours are private to you. Book memory applies to everyone in the book once someone who approves plans confirms it.") }
                    Section {
                        if schedules.isEmpty { Text("Nothing scheduled. Ask Q-Kuber, for example \u{201C}prepare the GST working papers every month, 3 days before the 20th\u{201D}.").foregroundStyle(.secondary) }
                        ForEach(schedules) { sc in
                            VStack(alignment: .leading, spacing: 4) {
                                Text(sc.goal).lineLimit(3)
                                Text(sc.cadenceLabel).font(.caption).foregroundStyle(.secondary)
                                Text(sc.status == "active" ? "Next run \(sc.nextRun) (due \(sc.nextDue))" : sc.status.capitalized).font(.caption).foregroundStyle(.secondary)
                                if let lastError = sc.lastError { Text("Paused: \(lastError)").font(.caption).foregroundStyle(.red) }
                                HStack {
                                    ForEach(sc.actions, id: \.rawValue) { action in
                                        Button(action.label, role: action == .end ? .destructive : nil) { act { try await api.decideSchedule(id: sc.id, action: action) } }
                                    }
                                }.buttonStyle(.borderless).disabled(busy)
                            }
                        }
                    } header: { Text("Scheduled work") }
                      footer: { Text("Each run is a new task in Tasks, checked against your access at that time.") }
                } else if loading {
                    ProgressView("Loading your inbox…")
                }
                }
                .kuberRows()
            }
            .kuberScreen()
            .navigationTitle("Inbox")
            .refreshable { await refresh() }
        }
        .task(id: scenePhase) {
            guard scenePhase == .active else { return }
            while !Task.isCancelled {
                await refresh()
                do { try await Task.sleep(for: .seconds(15)) } catch { return }
            }
        }
    }

    private func refresh() async {
        guard !busy else { return }
        loading = true
        defer { loading = false }
        do {
            async let box = api.inbox()
            async let plan = api.schedules()
            async let noteList = api.notifications()
            async let installList = api.capabilityInstalls()
            inbox = try await box
            schedules = (try? await plan) ?? []
            notifications = try? await noteList
            installs = (try? await installList) ?? []
            error = nil
        } catch {
            self.error = error.localizedDescription
        }
    }

    /// One server action, then a fresh read: the server's state is the only truth shown.
    private func act(_ work: @escaping () async throws -> Void) {
        guard !busy else { return }
        busy = true
        Task {
            do { try await work(); error = nil }
            catch { self.error = "The action was not confirmed. Refresh before trying again. \(error.localizedDescription)" }
            busy = false
            await refresh()
        }
    }
}
