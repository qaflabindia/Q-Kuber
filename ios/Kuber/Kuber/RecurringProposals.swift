import Foundation
import Combine

/// A recurring receipt or payment the core found in repeated payment messages that a bank statement
/// has since confirmed (same payee, same amount, steady day). Accepting it adds a recurring forecast
/// assumption on the server: projected cash only, never a posted journal.
struct RecurringProposal: Codable, Identifiable, Equatable {
    struct Evidence: Codable, Equatable { let journalId: String; let txnDate: String; let channel: String }
    enum Day: Codable, Equatable {
        case day(Int), last
        init(from decoder: Decoder) throws {
            let c = try decoder.singleValueContainer()
            if let n = try? c.decode(Int.self) { self = .day(n); return }
            let s = try c.decode(String.self)
            guard s == "last" else { throw DecodingError.dataCorruptedError(in: c, debugDescription: "unknown day \(s)") }
            self = .last
        }
        func encode(to encoder: Encoder) throws {
            var c = encoder.singleValueContainer()
            switch self { case .day(let n): try c.encode(n); case .last: try c.encode("last") }
        }
    }

    let proposalId: String
    let recurrence: String
    let direction: String
    let amount: String
    let cashAccount: String
    let counterAccount: String
    let partyId: String?
    let payee: String
    let nextDate: String
    let day: Day?
    let occurrences: Int
    let firstDate: String
    let lastDate: String
    let confidence: String
    let evidence: [Evidence]
    let description: String

    var id: String { proposalId }
    var isReceipt: Bool { direction == "in" }
    var rhythm: String { recurrence == "weekly" ? "Every week" : "Every month" }
    var defaultOwner: String { isReceipt ? "Collections" : "Payables" }
    var amountText: String { RecurringProposal.rupees(paise: amount) }

    /// ₹ with Indian digit grouping (12,34,567.50), independent of the device locale.
    static func rupees(paise: String) -> String {
        guard let value = Int64(paise), value >= 0 else { return "₹—" }
        let whole = String(value / 100), fraction = value % 100
        var grouped = ""
        if whole.count <= 3 { grouped = whole } else {
            let head = whole.dropLast(3), tail = whole.suffix(3)
            var pairs: [Substring] = []
            var rest = Substring(head)
            while rest.count > 2 { pairs.insert(rest.suffix(2), at: 0); rest = rest.dropLast(2) }
            if !rest.isEmpty { pairs.insert(rest, at: 0) }
            grouped = pairs.joined(separator: ",") + "," + tail
        }
        return "₹" + grouped + (fraction == 0 ? "" : String(format: ".%02lld", fraction))
    }
}

struct RecurringProposalList: Codable { let asOf: String; let proposals: [RecurringProposal] }

/// The server refused the decision outright (permission or input); nothing changed.
struct RecurringDecisionRefused: Error, LocalizedError { let message: String; var errorDescription: String? { message } }
/// The proposal was already decided elsewhere or is no longer evidenced; refresh to see what the server holds.
struct RecurringDecisionStale: Error, LocalizedError { let message: String; var errorDescription: String? { message } }

@MainActor
protocol RecurringProposalService {
    func recurringProposals() async throws -> RecurringProposalList
    func acceptRecurringProposal(id: String, owner: String?, until: String?) async throws
    func dismissRecurringProposal(id: String, reason: String) async throws
}

/// Native presentation state only. The core finds the patterns, checks permission (cash.manage) and
/// records each decision; a decided proposal is never offered again.
@MainActor
final class RecurringProposalStore: ObservableObject {
    @Published private(set) var proposals: [RecurringProposal] = []
    @Published private(set) var loaded = false
    @Published private(set) var loading = false
    @Published private(set) var deciding: String?
    @Published private(set) var error: String?
    @Published private(set) var notice: String?
    /// False after an unconfirmed decision until a refresh shows what the server holds.
    @Published private(set) var decisionsReady = false
    private let service: any RecurringProposalService
    private var revision = 0

    init(service: any RecurringProposalService) { self.service = service }

    func refresh() async {
        guard deciding == nil else { return }
        revision += 1
        let current = revision
        loading = true
        defer { if revision == current { loading = false } }
        do {
            let list = try await service.recurringProposals()
            guard revision == current, !Task.isCancelled else { return }
            proposals = list.proposals; loaded = true; error = nil; decisionsReady = true
        } catch {
            guard revision == current, !Task.isCancelled else { return }
            self.error = error.localizedDescription
        }
    }

    static func validUntil(_ until: String?, after proposal: RecurringProposal) -> Bool {
        guard let until, !until.isEmpty else { return true }
        return until.count == 10 && until >= proposal.nextDate
    }
    static func validReason(_ reason: String) -> Bool { reason.trimmingCharacters(in: .whitespacesAndNewlines).count >= 3 }

    @discardableResult
    func accept(id: String, owner: String?, until: String?) async -> Bool {
        guard let p = ready(id), RecurringProposalStore.validUntil(until, after: p) else { return false }
        let name = owner?.trimmingCharacters(in: .whitespacesAndNewlines)
        return await decide(id) {
            try await service.acceptRecurringProposal(id: id, owner: (name?.count ?? 0) >= 2 ? name : nil, until: (until?.isEmpty ?? true) ? nil : until)
        } success: { "Added to the forecast: \(p.rhythm.lowercased()) from \(p.nextDate). Nothing was posted; each payment still needs its bank statement line." }
    }

    @discardableResult
    func dismiss(id: String, reason: String) async -> Bool {
        guard ready(id) != nil, RecurringProposalStore.validReason(reason) else { return false }
        let why = reason.trimmingCharacters(in: .whitespacesAndNewlines)
        return await decide(id) { try await service.dismissRecurringProposal(id: id, reason: why) } success: { "Dismissed. This pattern will not be proposed again." }
    }

    private func ready(_ id: String) -> RecurringProposal? {
        guard deciding == nil, decisionsReady else { return nil }
        return proposals.first { $0.id == id }
    }

    private func decide(_ id: String, _ call: () async throws -> Void, success: () -> String) async -> Bool {
        revision += 1 // Ignore reads that began before this decision.
        loading = false
        deciding = id
        notice = nil
        let failure: String
        do {
            try await call()
            proposals.removeAll { $0.id == id }
            notice = success(); error = nil
            deciding = nil
            return true
        } catch let refused as RecurringDecisionRefused {
            deciding = nil  // Nothing changed on the server.
            error = refused.message
            return false
        } catch let stale as RecurringDecisionStale {
            failure = stale.message
        } catch {
            decisionsReady = false
            failure = "The decision was not confirmed. Refresh before trying again. \(error.localizedDescription)"
        }
        deciding = nil
        await refresh()
        error = failure
        return false
    }
}
