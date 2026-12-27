import SwiftUI

/// The document-draft review queue (`GET document-drafts`), same rules the web `/review` page
/// enforces: a control-account line with no party blocks approval until one is chosen from the
/// real party master (`GET parties`) — never guessed.
struct ReviewView: View {
    @EnvironmentObject private var api: APIClient
    @State private var drafts: [DocumentDraft] = []
    @State private var isLoading = false
    @State private var loadID = UUID()
    @State private var error: String?

    var body: some View {
        NavigationStack {
            Group {
                if isLoading && drafts.isEmpty {
                    ProgressView()
                } else if let error, drafts.isEmpty {
                    VStack {
                        ContentUnavailableView("Could not load drafts", systemImage: "exclamationmark.triangle", description: Text(error))
                        Button("Retry") { Task { await load() } }
                            .buttonStyle(KuberPrimaryButtonStyle())
                    }
                } else if drafts.isEmpty {
                    ContentUnavailableView("Nothing to review", systemImage: "checkmark.circle", description: Text("Scanned documents land here after extraction and validation."))
                } else {
                    List(drafts) { draft in
                        NavigationLink(value: draft) {
                            DraftRow(draft: draft)
                        }
                        .listRowBackground(Color.clear)
                        .listRowSeparator(.hidden)
                    }
                    .listStyle(.plain)
                    .scrollContentBackground(.hidden)
                }
            }
            .safeAreaInset(edge: .top) {
                if let error, !drafts.isEmpty {
                    VStack {
                        Text(error).foregroundStyle(.red)
                        Button("Retry") { Task { await load() } }
                            .disabled(isLoading)
                    }
                    .padding()
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background { KuberBackground() }
            .navigationTitle("Review")
            .navigationDestination(for: DocumentDraft.self) { draft in
                DraftDetailView(draft: draft, onResolved: { await load() })
            }
            .refreshable { await load() }
            .task { await load() }
        }
    }

    private func load() async {
        let requestID = UUID()
        loadID = requestID
        isLoading = true
        error = nil
        defer { if loadID == requestID { isLoading = false } }
        do {
            let loaded = try await api.documentDrafts().filter { $0.status == "queued" }
            try Task.checkCancellation()
            guard loadID == requestID else { return }
            drafts = loaded
        } catch {
            guard loadID == requestID, !Task.isCancelled else { return }
            self.error = error.localizedDescription
        }
    }
}

private struct DraftRow: View {
    let draft: DocumentDraft
    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(draft.extraction.vendor?.name ?? draft.extraction.documentType.replacingOccurrences(of: "_", with: " ").capitalized)
                .font(.headline)
            HStack {
                Text(draft.proposal.narration).font(.subheadline).foregroundStyle(.secondary).lineLimit(1)
                Spacer()
                Text(rupees(draft.proposal.lines.map(\.amount).first ?? draft.extraction.total)).font(.subheadline.monospacedDigit())
            }
            Text("Record channel: \(draft.proposal.voucherType.capitalized)")
                .font(.caption).foregroundStyle(.secondary)
            if draft.checks.contains(where: { !$0.ok && $0.blocking }) {
                Label("Needs attention", systemImage: "exclamationmark.circle").font(.caption).foregroundStyle(.orange)
            }
        }
        .padding(16)
        .kuberGlassCard(cornerRadius: 18)
        .padding(.vertical, 5)
    }
}

extension DocumentDraft: Hashable {
    static func == (lhs: DocumentDraft, rhs: DocumentDraft) -> Bool { lhs.draftId == rhs.draftId }
    func hash(into hasher: inout Hasher) { hasher.combine(draftId) }
}

/// Paise (a decimal-string minor amount, as the core sends it) formatted as rupees for display only.
func rupees(_ minor: String) -> String {
    guard let paise = Int64(minor) else { return minor }
    let rupees = Double(paise) / 100
    return (NumberFormatter.inr.string(from: NSNumber(value: rupees)) ?? String(format: "%.2f", rupees))
}
private extension NumberFormatter {
    static let inr: NumberFormatter = {
        let f = NumberFormatter()
        f.numberStyle = .currency
        f.currencySymbol = "\u{20b9}"
        f.maximumFractionDigits = 2
        return f
    }()
}

private struct DraftDetailView: View {
    let draft: DocumentDraft
    let onResolved: () async -> Void
    @EnvironmentObject private var api: APIClient
    @Environment(\.dismiss) private var dismiss
    @State private var parties: [PartyOption] = []
    @State private var controlAccounts: Set<String> = []
    @State private var isLoadingOptions = false
    @State private var optionsLoaded = false
    @State private var optionsError: String?
    @State private var partyByLine: [Int: String] = [:]
    @State private var isBusy = false
    @State private var error: String?
    @State private var showRejectReason = false
    @State private var rejectReason = ""

    private var needsParty: [(index: Int, line: DraftLine)] { draft.linesNeedingParty(controlAccounts: controlAccounts) }
    private var canApprove: Bool {
        optionsLoaded && !isLoadingOptions && !isBusy && draft.canApprove(controlAccounts: controlAccounts, partyByLine: partyByLine, parties: parties)
    }

    var body: some View {
        List {
            Group {
            Section("Extracted") {
                LabeledContent("Document", value: draft.extraction.documentType.replacingOccurrences(of: "_", with: " ").capitalized)
                if let vendor = draft.extraction.vendor { LabeledContent("Vendor", value: vendor.name) }
                if let docNumber = draft.extraction.docNumber { LabeledContent("Number", value: docNumber) }
                if let docDate = draft.extraction.docDate { LabeledContent("Date", value: docDate) }
                if let reference = draft.extraction.reference ?? draft.extraction.challanNumber ?? draft.extraction.chequeNumber { LabeledContent("Reference", value: reference) }
                if let direction = draft.extraction.direction { LabeledContent("Direction", value: direction == "in" ? "Money in" : "Money out") }
                if let method = draft.extraction.paymentMethod { LabeledContent("Method", value: method) }
                LabeledContent("Record channel", value: draft.proposal.voucherType.capitalized)
                LabeledContent("Total", value: rupees(draft.extraction.total))
                LabeledContent("Confidence", value: "\(Int(draft.overallConfidence * 100))%")
            }
            Section("Lines") {
                ForEach(draft.extraction.lines.indices, id: \.self) { i in
                    let line = draft.extraction.lines[i]
                    VStack(alignment: .leading) {
                        Text(line.description)
                        Text(rupees(line.amount)).font(.caption).foregroundStyle(.secondary)
                    }
                }
            }
            if !needsParty.isEmpty {
                Section("Assign a party") {
                    ForEach(needsParty, id: \.index) { entry in
                        Picker(entry.line.accountId, selection: Binding(
                            get: { partyByLine[entry.index] ?? "" },
                            set: { partyByLine[entry.index] = $0.isEmpty ? nil : $0 })) {
                            Text("Choose\u{2026}").tag("")
                            ForEach(parties) { p in
                                Text(p.hold ? "\(p.name) (on hold)" : p.name)
                                    .tag(p.partyId)
                                    .disabled(p.hold)
                            }
                        }
                        .disabled(isBusy || isLoadingOptions)
                    }
                    if !parties.contains(where: { !$0.hold }) {
                        Text("No available parties. Add or release a party in Workspace, then refresh this review.")
                            .foregroundStyle(.secondary)
                    }
                }
            }
            Section {
                if isLoadingOptions {
                    ProgressView("Loading accounts and parties…")
                } else if let optionsError {
                    Text(optionsError).foregroundStyle(.red)
                    Button("Retry accounts and parties") { Task { await loadOptions() } }
                } else {
                    Button("Refresh accounts and parties") { Task { await loadOptions() } }
                }
            }
            .disabled(isBusy)
            Section("Checks") {
                ForEach(draft.checks, id: \.label) { check in
                    Label(check.label, systemImage: check.ok ? "checkmark.circle" : (check.blocking ? "xmark.octagon" : "exclamationmark.triangle"))
                        .foregroundStyle(check.ok ? .green : (check.blocking ? .red : .orange))
                    if let detail = check.detail { Text(detail).font(.caption).foregroundStyle(.secondary) }
                }
            }
            if let error { Section { Text(error).foregroundStyle(.red) } }
            Section {
                Button {
                    Task { await approve() }
                } label: {
                    if isBusy { ProgressView() } else { Text("Approve") }
                }
                .disabled(!canApprove)
                Button("Reject", role: .destructive) { showRejectReason = true }
                    .disabled(isBusy)
            }
            }
            .kuberRows()
        }
        .kuberScreen()
        .navigationTitle("Bill")
        .task { await loadOptions() }
        .refreshable { await loadOptions() }
        .alert("Reject this draft", isPresented: $showRejectReason) {
            TextField("Reason", text: $rejectReason)
            Button("Cancel", role: .cancel) {}
            Button("Reject", role: .destructive) { Task { await reject() } }
        } message: { Text("Say why, for the audit trail.") }
    }

    private func loadOptions() async {
        guard !isLoadingOptions, !isBusy else { return }
        isLoadingOptions = true
        optionsLoaded = false
        optionsError = nil
        defer { isLoadingOptions = false }
        do {
            async let loadedAccounts = api.accounts(bookId: draft.bookId)
            async let loadedParties = api.parties()
            let (accounts, parties) = try await (loadedAccounts, loadedParties)
            try Task.checkCancellation()
            controlAccounts = Set(accounts.filter(\.isControl).map(\.accountId))
            self.parties = parties
            let requiredLines = Set(needsParty.map(\.index))
            let availableParties = Set(parties.filter { !$0.hold }.map(\.partyId))
            partyByLine = partyByLine.filter { requiredLines.contains($0.key) && availableParties.contains($0.value) }
            optionsLoaded = true
        } catch {
            if !Task.isCancelled { optionsError = error.localizedDescription }
        }
    }

    private func approve() async {
        guard canApprove else { return }
        isBusy = true
        error = nil
        defer { isBusy = false }
        do {
            try await api.approveDraft(id: draft.draftId, partyByLine: partyByLine)
            await onResolved()
            dismiss()
        } catch { self.error = error.localizedDescription }
    }

    private func reject() async {
        guard !isBusy else { return }
        isBusy = true
        error = nil
        defer { isBusy = false }
        do {
            try await api.rejectDraft(id: draft.draftId, reason: rejectReason.isEmpty ? "Rejected from iOS" : rejectReason)
            await onResolved()
            dismiss()
        } catch { self.error = error.localizedDescription }
    }
}
