import SwiftUI

/// Recurring payments seen in the payment messages this user shared, once the bank has confirmed
/// each one. Accepting adds a recurring assumption to the cash forecast; nothing is posted.
struct RecurringProposalsCard: View {
    @Environment(\.scenePhase) private var scenePhase
    @StateObject private var store: RecurringProposalStore
    @State private var accepting: RecurringProposal?
    @State private var dismissing: RecurringProposal?

    init() {
        _store = StateObject(wrappedValue: RecurringProposalStore(service: APIClient.shared))
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack {
                Label("Recurring payments", systemImage: "repeat.circle")
                    .font(.headline)
                Spacer()
                Button { Task { await store.refresh() } } label: {
                    if store.loading { ProgressView() } else { Image(systemName: "arrow.clockwise") }
                }
                .accessibilityLabel("Refresh recurring payments")
                .disabled(store.loading || store.deciding != nil)
            }
            Text("When the same payment appears in your shared messages on a steady day and the bank has confirmed each one, Q-Kuber suggests it for the cash forecast. Adding it projects the payment; nothing is posted.")
                .font(.subheadline)
                .foregroundStyle(.secondary)

            if let notice = store.notice { Label(notice, systemImage: "checkmark.circle").foregroundStyle(.green).font(.footnote) }
            if let error = store.error { Label(error, systemImage: "exclamationmark.triangle").foregroundStyle(.red).font(.footnote) }

            if store.loaded && store.proposals.isEmpty {
                Text("No recurring pattern yet. Three confirmed payments of the same amount to the same payee are needed.")
                    .font(.footnote).foregroundStyle(.secondary)
            }
            ForEach(store.proposals) { p in
                VStack(alignment: .leading, spacing: 8) {
                    HStack(alignment: .firstTextBaseline) {
                        Text(p.payee.capitalized).font(.body.weight(.semibold))
                        Spacer()
                        Text((p.isReceipt ? "+" : "−") + p.amountText).font(.body.monospacedDigit())
                    }
                    Text("\(p.rhythm) · next \(p.nextDate) · seen \(p.occurrences)× (\(p.firstDate) to \(p.lastDate)) · \(p.confidence) confidence")
                        .font(.caption).foregroundStyle(.secondary)
                    Text("\(p.isReceipt ? "Into" : "From") \(p.cashAccount) · against \(p.counterAccount)")
                        .font(.caption).foregroundStyle(.secondary)
                    HStack {
                        Button("Add to forecast") { accepting = p }
                            .buttonStyle(KuberPrimaryButtonStyle(compact: true))
                        Button("Not recurring") { dismissing = p }
                            .buttonStyle(KuberSecondaryButtonStyle(compact: true))
                        if store.deciding == p.id { ProgressView() }
                    }
                    .disabled(store.deciding != nil || !store.decisionsReady)
                }
                .padding(12)
                .kuberInset()
                .accessibilityElement(children: .contain)
            }
        }
        .padding(20)
        .kuberGlassCard()
        .padding(.horizontal)
        .task { await store.refresh() }
        .onChange(of: scenePhase) { _, phase in if phase == .active { Task { await store.refresh() } } }
        .sheet(item: $accepting) { p in AcceptRecurringSheet(proposal: p, store: store) }
        .sheet(item: $dismissing) { p in DismissRecurringSheet(proposal: p, store: store) }
    }
}

private struct AcceptRecurringSheet: View {
    let proposal: RecurringProposal
    @ObservedObject var store: RecurringProposalStore
    @Environment(\.dismiss) private var close
    @State private var owner = ""
    @State private var hasEnd = false
    @State private var until = Date()

    private static let iso: DateFormatter = {
        let f = DateFormatter()
        f.calendar = Calendar(identifier: .gregorian); f.locale = Locale(identifier: "en_US_POSIX")
        f.timeZone = TimeZone(identifier: "UTC"); f.dateFormat = "yyyy-MM-dd"
        return f
    }()
    private var untilText: String? { hasEnd ? Self.iso.string(from: until) : nil }

    var body: some View {
        NavigationStack {
            Form {
                Group {
                Section {
                    Text(proposal.description)
                    LabeledContent("Starts", value: proposal.nextDate)
                    LabeledContent("Repeats", value: proposal.rhythm)
                } footer: { Text("Projected cash only. Each payment still needs its bank statement line.") }
                Section("Owner") { TextField(proposal.defaultOwner, text: $owner).textInputAutocapitalization(.words) }
                Section {
                    Toggle("Ends on a date", isOn: $hasEnd)
                    if hasEnd { DatePicker("Until", selection: $until, in: (Self.iso.date(from: proposal.nextDate) ?? Date())..., displayedComponents: .date) }
                }
                }
                .kuberRows()
            }
            .kuberScreen()
            .navigationTitle("Add to forecast")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { close() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Add") { Task { _ = await store.accept(id: proposal.id, owner: owner, until: untilText); close() } }
                        .disabled(store.deciding != nil || !RecurringProposalStore.validUntil(untilText, after: proposal))
                }
            }
        }
        .presentationDetents([.medium, .large])
    }
}

private struct DismissRecurringSheet: View {
    let proposal: RecurringProposal
    @ObservedObject var store: RecurringProposalStore
    @Environment(\.dismiss) private var close
    @State private var reason = ""

    var body: some View {
        NavigationStack {
            Form {
                Group {
                Section { Text(proposal.description) }
                Section {
                    TextField("For example: a one-off plan, now cancelled", text: $reason, axis: .vertical)
                } header: { Text("Why is this not recurring?") } footer: { Text("Q-Kuber will not suggest this pattern again.") }
                }
                .kuberRows()
            }
            .kuberScreen()
            .navigationTitle("Not recurring")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { close() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Dismiss") { Task { _ = await store.dismiss(id: proposal.id, reason: reason); close() } }
                        .disabled(store.deciding != nil || !RecurringProposalStore.validReason(reason))
                }
            }
        }
        .presentationDetents([.medium])
    }
}
