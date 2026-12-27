import SwiftUI

/// Native read-only counterpart to the web logical consolidation report.
///
/// This view deliberately does not create or mutate a reporting step: the web/core workflow owns
/// preparation and approval. It exposes the same certified snapshots, parent adjustments, lineage
/// verification and reporting-only policy on a phone without implying that source books changed.
struct CombinedReportingView: View {
    @EnvironmentObject private var api: APIClient
    @State private var groups: [ReportingGroup] = []
    @State private var selectedGroupID = ""
    @State private var periodEnd = Self.defaultPeriodEnd
    @State private var records: [ReportingStepRecord] = []
    @State private var details: [String: ReportingStepDetail] = [:]
    @State private var isLoading = false
    @State private var isLoadingGroups = false
    @State private var loadID = UUID()
    @State private var error: String?

    private static var defaultPeriodEnd: String {
        let calendar = Calendar(identifier: .gregorian)
        let now = Date()
        let year = calendar.component(.year, from: now)
        return String(format: "%04d-03-31", year + (calendar.component(.month, from: now) >= 4 ? 1 : 0))
    }

    private var selectedGroup: ReportingGroup? { groups.first { $0.groupId == selectedGroupID } }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 18) {
                    header
                    filters
                    if let error, records.isEmpty {
                        ContentUnavailableView("Could not load report", systemImage: "exclamationmark.triangle", description: Text(error))
                        Button("Retry") {
                            Task {
                                if groups.isEmpty { await loadGroups() } else { await loadSteps() }
                            }
                        }
                        .buttonStyle(KuberPrimaryButtonStyle())
                        .disabled(isLoading || isLoadingGroups)
                    } else if (isLoading || isLoadingGroups) && records.isEmpty {
                        ProgressView("Loading combined view…")
                            .frame(maxWidth: .infinity, minHeight: 220)
                    } else if records.isEmpty {
                        emptyState
                    } else {
                        ForEach(records) { record in
                            if let detail = details[record.stepId] {
                                ReportingStepCard(detail: detail)
                            } else {
                                ProgressView().frame(maxWidth: .infinity, minHeight: 80)
                            }
                        }
                    }
                }
                .padding(.horizontal, 18)
                .padding(.vertical, 14)
            }
            .scrollIndicators(.hidden)
            .kuberScreen()
            .navigationTitle("Reports")
            .refreshable {
                if groups.isEmpty { await loadGroups() } else { await loadSteps() }
            }
            .task { await loadGroups() }
        }
    }

    private var header: some View {
        VStack(alignment: .leading, spacing: 7) {
            Text("Logical group view")
                .font(.caption.weight(.semibold))
                .textCase(.uppercase)
                .tracking(1.4)
                .foregroundStyle(KuberPalette.brass)
            Text("Combined reporting")
                .kuberHeading()
            Text("Entity and child-group snapshots combined for reporting only. Source journals remain in their original books.")
                .font(.subheadline)
                .foregroundStyle(.secondary)
        }
        .padding(20)
        .frame(maxWidth: .infinity, alignment: .leading)
        .kuberGlassCard(cornerRadius: 24)
    }

    private var filters: some View {
        VStack(alignment: .leading, spacing: 12) {
            if groups.isEmpty {
                Text("No reporting groups available")
                    .foregroundStyle(.secondary)
            } else {
                Picker("Group", selection: $selectedGroupID) {
                    ForEach(groups) { group in
                        Text(group.name).tag(group.groupId)
                    }
                }
                .pickerStyle(.menu)
                .onChange(of: selectedGroupID) { _, _ in
                    Task { await loadSteps() }
                }
            }
            HStack {
                Label("Period end", systemImage: "calendar")
                    .foregroundStyle(.secondary)
                Spacer()
                TextField("YYYY-MM-DD", text: $periodEnd)
                    .multilineTextAlignment(.trailing)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .padding(.horizontal, 10).padding(.vertical, 6)
                    .frame(width: 130)
                    .kuberField(cornerRadius: 10)
                    .onSubmit { Task { await loadSteps() } }
                    .onChange(of: periodEnd) { _, _ in clearReport() }
            }
            Button {
                Task { await loadSteps() }
            } label: {
                Label(isLoading ? "Loading…" : "Load view", systemImage: "arrow.clockwise")
                    .frame(maxWidth: .infinity)
            }
            .buttonStyle(KuberPrimaryButtonStyle())
            .disabled(selectedGroupID.isEmpty || isLoading || isLoadingGroups)
        }
        .padding(16)
        .kuberGlassCard(cornerRadius: 20)
    }

    private var emptyState: some View {
        ContentUnavailableView("No logical steps", systemImage: "rectangle.3.group", description: Text("A step combines certified snapshots and keeps parent adjustments outside the source general ledgers."))
            .frame(maxWidth: .infinity, minHeight: 220)
    }

    private func loadGroups() async {
        guard !isLoadingGroups else { return }
        isLoadingGroups = true
        error = nil
        defer { isLoadingGroups = false }
        do {
            groups = try await api.reportingGroups()
            if groups.contains(where: { $0.groupId == selectedGroupID }) {
                await loadSteps()
            } else {
                selectedGroupID = groups.first?.groupId ?? ""
            }
        } catch { self.error = error.localizedDescription }
    }

    private func clearReport() {
        loadID = UUID()
        records = []
        details = [:]
        error = nil
        isLoading = false
    }

    private func loadSteps() async {
        clearReport()
        let groupID = selectedGroupID
        let period = periodEnd
        guard !groupID.isEmpty else { return }
        let requestID = loadID
        isLoading = true
        defer { if loadID == requestID { isLoading = false } }
        do {
            let loadedRecords = try await api.reportingSteps(groupId: groupID, periodEnd: period)
            let fetched = try await withThrowingTaskGroup(of: ReportingStepDetail.self, returning: [ReportingStepDetail].self) { group in
                for record in loadedRecords {
                    group.addTask { try await api.reportingStep(groupId: groupID, stepId: record.stepId) }
                }
                var result: [ReportingStepDetail] = []
                for try await detail in group { result.append(detail) }
                return result
            }
            try Task.checkCancellation()
            guard loadID == requestID, selectedGroupID == groupID, periodEnd == period else { return }
            details = Dictionary(uniqueKeysWithValues: fetched.map { ($0.record.stepId, $0) })
            records = loadedRecords
        } catch {
            guard loadID == requestID, selectedGroupID == groupID, periodEnd == period else { return }
            if !Task.isCancelled { self.error = error.localizedDescription }
        }
    }
}

private struct ReportingStepCard: View {
    let detail: ReportingStepDetail

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            HStack(alignment: .top) {
                VStack(alignment: .leading, spacing: 4) {
                    Text(detail.record.status == "active" ? "Current view" : "Superseded view")
                        .font(.caption.weight(.semibold))
                        .textCase(.uppercase)
                        .tracking(1.1)
                        .foregroundStyle(detail.record.status == "active" ? KuberPalette.brass : .secondary)
                    Text("Step v\(detail.record.version) · \(detail.record.periodEnd)")
                        .font(.title3.weight(.semibold))
                }
                Spacer()
                Label(detail.verified ? "Verified" : "Check failed", systemImage: detail.verified ? "checkmark.seal.fill" : "exclamationmark.triangle.fill")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(detail.verified ? KuberPalette.sage : .orange)
            }

            HStack(spacing: 8) {
                MetricPill(value: "\(detail.step.inputs.count)", label: "sources")
                MetricPill(value: "\(detail.step.adjustments.count)", label: "adjustments")
                MetricPill(value: detail.step.postingPolicy, label: "policy")
            }

            DisclosureGroup("Sources") {
                VStack(alignment: .leading, spacing: 10) {
                    ForEach(detail.step.inputs) { source in
                        VStack(alignment: .leading, spacing: 3) {
                            HStack {
                                Text(source.sourceId).font(.subheadline.weight(.medium))
                                Spacer()
                                Text(source.kind).font(.caption).foregroundStyle(.secondary)
                            }
                            Text("\(source.snapshotId) · \(source.snapshotHash.prefix(12))…")
                                .font(.caption2.monospaced())
                                .foregroundStyle(.secondary)
                        }
                    }
                }
                .padding(.top, 8)
            }
            .tint(.primary)

            DisclosureGroup("Reporting adjustments") {
                if detail.step.adjustments.isEmpty {
                    Text("None").font(.subheadline).foregroundStyle(.secondary).padding(.top, 8)
                } else {
                    VStack(alignment: .leading, spacing: 10) {
                        ForEach(detail.step.adjustments) { adjustment in
                            VStack(alignment: .leading, spacing: 3) {
                                HStack {
                                    Text(rupees(adjustment.amountPaise)).font(.subheadline.weight(.semibold)).monospacedDigit()
                                    Spacer()
                                    Text(adjustment.kind).font(.caption).foregroundStyle(.secondary)
                                }
                                Text(adjustment.reason).font(.subheadline)
                                Text(adjustment.adjustmentId).font(.caption2.monospaced()).foregroundStyle(.secondary)
                            }
                        }
                    }
                    .padding(.top, 8)
                }
            }
            .tint(.primary)

            HStack(alignment: .top) {
                Text("Source ownership preserved")
                Spacer()
                Image(systemName: detail.step.sourceOwnershipPreserved ? "checkmark.circle.fill" : "xmark.circle.fill")
                    .foregroundStyle(detail.step.sourceOwnershipPreserved ? KuberPalette.sage : .red)
            }
            .font(.footnote)
            .foregroundStyle(.secondary)
            Text("Output hash \(detail.record.contentHash)")
                .font(.caption2.monospaced())
                .foregroundStyle(.secondary)
                .textSelection(.enabled)
        }
        .padding(18)
        .kuberGlassCard(cornerRadius: 22)
    }
}

private struct MetricPill: View {
    let value: String
    let label: String

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(value).font(.subheadline.weight(.semibold))
            Text(label).font(.caption2).foregroundStyle(.secondary)
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 7)
        .kuberInset(cornerRadius: 10)
    }
}
