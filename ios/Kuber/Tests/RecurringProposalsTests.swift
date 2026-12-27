import Foundation

// Run from the repository root:
// xcrun swiftc -module-cache-path /tmp/kuber-swift-module-cache -swift-version 6 ios/Kuber/Kuber/RecurringProposals.swift ios/Kuber/Tests/RecurringProposalsTests.swift -o /tmp/kuber-recurring-tests
// /tmp/kuber-recurring-tests

private let json = """
{"asOf":"2026-10-12","proposals":[
 {"proposalId":"p-rent","bookId":"main","recurrence":"monthly","direction":"out","amount":"2500000","cashAccount":"BANK","counterAccount":"RENT",
  "partyId":null,"payee":"sharma estates","nextDate":"2026-11-05","day":5,"occurrences":3,"firstDate":"2026-07-05","lastDate":"2026-09-05",
  "confidence":"high","evidence":[{"journalId":"j1","txnDate":"2026-07-05","channel":"sms"},{"journalId":"j2","txnDate":"2026-08-05","channel":"notification"},
  {"journalId":"j3","txnDate":"2026-09-05","channel":"email"}],"description":"Pay ₹25,000 to sharma estates every month (seen 3 times in confirmed payment messages)"},
 {"proposalId":"p-lease","bookId":"main","recurrence":"weekly","direction":"in","amount":"123456750","cashAccount":"BANK","counterAccount":"FEES",
  "partyId":"C-1","payee":"C-1","nextDate":"2026-10-14","day":null,"occurrences":4,"firstDate":"2026-09-16","lastDate":"2026-10-07",
  "confidence":"high","evidence":[{"journalId":"k1","txnDate":"2026-09-16","channel":"sms"}],"description":"Receive every week"},
 {"proposalId":"p-end","bookId":"main","recurrence":"monthly","direction":"out","amount":"100","cashAccount":"BANK","counterAccount":"EMI",
  "partyId":null,"payee":"bank","nextDate":"2026-10-31","day":"last","occurrences":3,"firstDate":"2026-07-31","lastDate":"2026-09-30",
  "confidence":"high","evidence":[{"journalId":"e1","txnDate":"2026-07-31","channel":"sms"}],"description":"Pay every month"}
]}
"""

@MainActor
final class FakeService: RecurringProposalService {
    var list: RecurringProposalList
    var failNextList: Error?
    var failNextDecision: Error?
    var accepted: [(String, String?, String?)] = []
    var dismissed: [(String, String)] = []
    var listCalls = 0
    var gate: CheckedContinuation<Void, Never>?
    var holdNextList = false
    init(list: RecurringProposalList) { self.list = list }

    func recurringProposals() async throws -> RecurringProposalList {
        listCalls += 1
        if holdNextList { holdNextList = false; await withCheckedContinuation { gate = $0 } }
        if let e = failNextList { failNextList = nil; throw e }
        return list
    }
    func acceptRecurringProposal(id: String, owner: String?, until: String?) async throws {
        if let e = failNextDecision { failNextDecision = nil; throw e }
        accepted.append((id, owner, until))
        list = RecurringProposalList(asOf: list.asOf, proposals: list.proposals.filter { $0.id != id })
    }
    func dismissRecurringProposal(id: String, reason: String) async throws {
        if let e = failNextDecision { failNextDecision = nil; throw e }
        dismissed.append((id, reason))
        list = RecurringProposalList(asOf: list.asOf, proposals: list.proposals.filter { $0.id != id })
    }
}

struct Lost: Error {}

@main
enum RecurringProposalsTests {
    @MainActor
    static func main() async throws {
        // Contract: the core's JSON decodes, including a numeric day, "last" and null.
        let list = try JSONDecoder().decode(RecurringProposalList.self, from: Data(json.utf8))
        precondition(list.proposals.count == 3)
        precondition(list.proposals[0].day == .day(5) && list.proposals[1].day == nil && list.proposals[2].day == .last)
        precondition(list.proposals[0].evidence.map(\.channel) == ["sms", "notification", "email"])
        precondition(list.proposals[1].isReceipt && list.proposals[1].rhythm == "Every week" && list.proposals[1].defaultOwner == "Collections")
        precondition(list.proposals[0].defaultOwner == "Payables" && list.proposals[0].rhythm == "Every month")
        let round = try JSONDecoder().decode(RecurringProposal.self, from: try JSONEncoder().encode(list.proposals[2]))
        precondition(round == list.proposals[2])

        // Amounts: ₹ with Indian grouping, independent of the device locale.
        precondition(RecurringProposal.rupees(paise: "2500000") == "₹25,000")
        precondition(RecurringProposal.rupees(paise: "123456750") == "₹12,34,567.50")
        precondition(RecurringProposal.rupees(paise: "100") == "₹1")
        precondition(RecurringProposal.rupees(paise: "5") == "₹0.05")
        precondition(RecurringProposal.rupees(paise: "99999999900") == "₹99,99,99,999")
        precondition(RecurringProposal.rupees(paise: "-1") == "₹—" && RecurringProposal.rupees(paise: "x") == "₹—")

        // Validation mirrors the server: an end date on or after the first date; a reason of 3+ characters.
        let rent = list.proposals[0]
        precondition(RecurringProposalStore.validUntil(nil, after: rent) && RecurringProposalStore.validUntil("", after: rent))
        precondition(RecurringProposalStore.validUntil("2026-11-05", after: rent) && !RecurringProposalStore.validUntil("2026-11-04", after: rent))
        precondition(!RecurringProposalStore.validReason("  no ") && RecurringProposalStore.validReason("one-off"))

        // Nothing can be decided before the first successful load.
        let service = FakeService(list: list)
        let store = RecurringProposalStore(service: service)
        let r1 = await store.accept(id: "p-rent", owner: nil, until: nil)
        precondition(r1 == false && service.accepted.isEmpty)
        await store.refresh()
        precondition(store.loaded && store.decisionsReady && store.proposals.count == 3)

        // Accept: owner trimmed (too short is omitted), empty end date omitted, the proposal leaves the list.
        let r2 = await store.accept(id: "p-rent", owner: " x ", until: "")
        precondition(r2)
        precondition(service.accepted.count == 1 && service.accepted[0].0 == "p-rent" && service.accepted[0].1 == nil && service.accepted[0].2 == nil)
        precondition(store.proposals.map(\.id) == ["p-lease", "p-end"] && store.notice?.contains("Nothing was posted") == true)
        let early = await store.accept(id: "p-lease", owner: "  Treasury ", until: "2026-10-13")   // ends before it starts
        precondition(early == false)
        let r3 = await store.accept(id: "unknown", owner: nil, until: nil)
        precondition(r3 == false)
        precondition(service.accepted.count == 1)

        // Refused outright (no cash.manage): nothing changes, decisions stay available.
        service.failNextDecision = RecurringDecisionRefused(message: "treasurer role required")
        let r4 = await store.accept(id: "p-lease", owner: "Treasury", until: nil)
        precondition(r4 == false)
        precondition(store.error == "treasurer role required" && store.proposals.count == 2 && store.decisionsReady && store.deciding == nil)

        // Already decided elsewhere: refresh shows the server's list and keeps the explanation.
        service.list = RecurringProposalList(asOf: "2026-10-12", proposals: [list.proposals[2]])
        service.failNextDecision = RecurringDecisionStale(message: "proposal p-lease was already accepted")
        let r5 = await store.dismiss(id: "p-lease", reason: "duplicate")
        precondition(r5 == false)
        precondition(store.proposals.map(\.id) == ["p-end"] && store.error == "proposal p-lease was already accepted" && store.decisionsReady)

        // Lost response: decisions are disabled until a refresh succeeds, so nothing is decided twice blindly.
        service.failNextDecision = Lost()
        service.failNextList = Lost()
        let r6 = await store.dismiss(id: "p-end", reason: "one-off plan")
        precondition(r6 == false)
        precondition(!store.decisionsReady && store.error?.hasPrefix("The decision was not confirmed") == true)
        let r7 = await store.dismiss(id: "p-end", reason: "one-off plan")
        precondition(r7 == false && service.dismissed.isEmpty)
        await store.refresh()
        precondition(store.decisionsReady && store.error == nil)
        let r8 = await store.dismiss(id: "p-end", reason: "  one-off plan  ")
        precondition(r8)
        precondition(service.dismissed.count == 1 && service.dismissed[0].1 == "one-off plan" && store.proposals.isEmpty)
        precondition(store.notice == "Dismissed. This pattern will not be proposed again.")

        // A read that began before a decision cannot overwrite the result of the decision.
        service.list = list
        await store.refresh()
        service.holdNextList = true
        let slow = Task { await store.refresh() }
        while service.gate == nil { await Task.yield() }
        let staleList = service.list
        let r9 = await store.accept(id: "p-lease", owner: nil, until: nil)
        precondition(r9)
        service.list = staleList                     // the held read returns the old list
        service.gate?.resume(); service.gate = nil
        await slow.value
        precondition(!store.proposals.contains { $0.id == "p-lease" })
        print("RecurringProposalsTests passed")
    }
}
