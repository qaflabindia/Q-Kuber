import Foundation

// Run from the repository root with:
// xcrun swiftc -swift-version 6 ios/Kuber/Kuber/Models.swift ios/Kuber/Tests/ReviewRulesTests.swift -o /tmp/kuber-review-tests
// /tmp/kuber-review-tests
@main
enum ReviewRulesTests {
    static func main() throws {
        let decoder = JSONDecoder()
        let accounts = try decoder.decode([ReviewAccount].self, from: Data("""
        [{"account_id":"EXPENSE","is_control":false,"name":"Expense"},
         {"account_id":"CUSTOM_PAYABLE","is_control":true,"name":"Supplier control"}]
        """.utf8))
        let controls = Set(accounts.filter(\.isControl).map(\.accountId))
        let draft = try decoder.decode(DocumentDraft.self, from: Data("""
        {"draftId":"draft-1","docId":"doc-1","bookId":"other-book","status":"queued",
         "proposal":{"txnDate":"2026-11-02","narration":"Bill","voucherType":"purchase",
           "lines":[{"accountId":"EXPENSE","amount":"10000"},
                    {"accountId":"CUSTOM_PAYABLE","amount":"-10000","partyId":"previous-party"}]},
         "extraction":{"documentType":"invoice","lines":[],"total":"10000","fieldConfidence":{}},
         "checks":[],"overallConfidence":0.9}
        """.utf8))
        let parties = [
            PartyOption(partyId: "supplier", name: "Supplier", kind: "vendor", entityId: "supplier", hold: false),
            PartyOption(partyId: "held", name: "Held supplier", kind: "vendor", entityId: "held", hold: true),
        ]
        // Ordinary expense lines need no party. Custom controls still need an explicit choice.
        precondition(draft.linesNeedingParty(controlAccounts: controls).map(\.index) == [1])
        precondition(!draft.canApprove(controlAccounts: controls, partyByLine: [:], parties: parties))
        precondition(draft.canApprove(controlAccounts: controls, partyByLine: [1: "supplier"], parties: parties))
        precondition(!draft.canApprove(controlAccounts: controls, partyByLine: [0: "supplier"], parties: parties))
        for invalid in ["", "missing", "held"] {
            precondition(!draft.canApprove(controlAccounts: controls, partyByLine: [1: invalid], parties: parties))
        }
        precondition(!draft.canApprove(controlAccounts: controls, partyByLine: [1: "supplier"], parties: []))
        precondition(draft.canApprove(controlAccounts: [], partyByLine: [:], parties: []))
        let selection = [1: "supplier"]
        for status in ["approved", "rejected"] {
            let resolved = copy(draft, status: status)
            precondition(!resolved.canApprove(controlAccounts: controls, partyByLine: selection, parties: parties))
        }
        let blocking = DocumentCheck(label: "Totals agree", ok: false, blocking: true, detail: nil)
        let blocked = copy(draft, checks: [blocking])
        precondition(!blocked.canApprove(controlAccounts: controls, partyByLine: selection, parties: parties))
        let warning = DocumentCheck(label: "GSTIN", ok: false, blocking: false, detail: nil)
        let passed = DocumentCheck(label: "Totals agree", ok: true, blocking: true, detail: nil)
        let ready = copy(draft, checks: [warning, passed])
        precondition(ready.canApprove(controlAccounts: controls, partyByLine: selection, parties: parties))
        print("Native review approval checks passed")
    }

    private static func copy(_ draft: DocumentDraft, status: String = "queued", checks: [DocumentCheck] = []) -> DocumentDraft {
        DocumentDraft(draftId: draft.draftId, docId: draft.docId, bookId: draft.bookId, status: status,
                      proposal: draft.proposal, extraction: draft.extraction, checks: checks, overallConfidence: draft.overallConfidence)
    }
}
