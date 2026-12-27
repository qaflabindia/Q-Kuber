import Foundation

/// What `POST /device/pair` returns, and what this app keeps in the Keychain afterward.
/// `bookId` is not server data — this slice is single-book (G0 scope, like the rest of Q-Kuber), so
/// it defaults to "main" exactly as the web app does.
/// The pairing, kept in the Keychain. The Keychain survives deleting and reinstalling the app while
/// UserDefaults does not, so the core (and web) address the device was paired against is kept here
/// too: a reinstalled app must keep talking to the core that knows its key.
struct PairedDevice: Codable {
    let deviceId: String
    let tenantId: String
    let principal: String
    var role: String
    var books: [String]?
    /// The core this device was paired with (absent in pairings saved by older builds).
    var coreURL: String?
    var webURL: String?
    /// The workspace's books, read after pairing when the membership covers every book (`books` nil).
    var workspaceBooks: [String]?
    var bookId: String { books?.first ?? workspaceBooks?.first ?? "main" }
}

/// `GET /v1/tenants/:tenant/me` for the paired device's member: who this phone acts as.
struct DeviceProfile: Decodable, Equatable {
    let tenant: String
    let principal: String
    let role: String
    let books: [String]?
    let displayName: String
    let status: String
    let permissions: [String]?
}

/// Whether the paired device can reach its core and the core still recognises it.
enum DeviceLinkState: Equatable {
    case checking
    case linked
    case unreachable(String)
}

struct ExtractedLine: Codable {
    let description: String
    let quantity: String?
    let rate: String?
    let amount: String
    let taxRate: Double?
}

struct ExtractedVendor: Codable { let name: String; let gstin: String? }

struct ExtractedDocument: Codable {
    let documentType: String
    let vendor: ExtractedVendor?
    let docNumber: String?
    let docDate: String?
    let direction: String?
    let instrumentAccount: String?
    let paymentMethod: String?
    let reference: String?
    let challanNumber: String?
    let chequeNumber: String?
    let lines: [ExtractedLine]
    let taxableValue: String?
    let cgst: String?
    let sgst: String?
    let igst: String?
    let total: String
    let fieldConfidence: [String: Double]
}

struct DocumentCheck: Codable { let label: String; let ok: Bool; let blocking: Bool; let detail: String? }

struct DraftLine: Codable {
    let accountId: String
    let amount: String
    let partyId: String?
    let dimensions: [String: String]?
}

struct DraftProposal: Codable {
    let txnDate: String
    let narration: String
    let voucherType: String
    let lines: [DraftLine]
    let reference: String?
}

struct DocumentDraft: Codable, Identifiable {
    let draftId: String
    let docId: String
    let bookId: String
    let status: String
    let proposal: DraftProposal
    let extraction: ExtractedDocument
    let checks: [DocumentCheck]
    let overallConfidence: Double
    var id: String { draftId }

    /// Control accounts come from this draft's book, including custom account identifiers.
    func linesNeedingParty(controlAccounts: Set<String>) -> [(index: Int, line: DraftLine)] {
        proposal.lines.enumerated().compactMap { i, line in
            controlAccounts.contains(line.accountId) ? (i, line) : nil
        }
    }

    func canApprove(controlAccounts: Set<String>, partyByLine: [Int: String], parties: [PartyOption]) -> Bool {
        guard status == "queued", !checks.contains(where: { !$0.ok && $0.blocking }) else { return false }
        let availableParties = Set(parties.filter { !$0.hold }.map(\.partyId))
        return linesNeedingParty(controlAccounts: controlAccounts).allSatisfy { entry in
            guard let partyID = partyByLine[entry.index] else { return false }
            return availableParties.contains(partyID)
        }
    }
}

struct PartyOption: Codable, Identifiable {
    let partyId: String
    let name: String
    let kind: String
    let entityId: String
    let hold: Bool
    var id: String { partyId }
}

struct SubmitDocumentResponse: Codable { let docId: String; let duplicate: Bool }
struct CaptureResponse: Codable { let signalId: String; let duplicate: Bool; let accepted: Int; let txnIds: [String] }

struct VoiceHistoryItem: Codable { let role: String; let text: String }
struct VoiceTranscriptResponse: Decodable {
    let transcript: String
    let language: String
    let inputProvider: String
    let confidence: Double?
}
struct VoiceTaskRequest: Encodable {
    let requestId = UUID().uuidString
    let text: String
    let history: [VoiceHistoryItem]
}
struct VoiceProvidersResponse: Decodable {
    struct Option: Decodable, Identifiable, Equatable {
        let id: String
        let name: String
        let location: String
        let approved: Bool
        let configured: Bool
        var usable: Bool { approved && configured }
    }
    let language: String
    let providers: [Option]
}

struct VoiceSpeechResponse: Decodable {
    let outputProvider: String
    let audioBase64: String
}

struct ReportingGroup: Codable, Identifiable {
    let groupId: String
    let bookId: String
    let name: String

    var id: String { groupId }
}

struct ReportingStepRecord: Codable, Identifiable {
    let stepId: String
    let groupId: String
    let parentGroupId: String?
    let periodEnd: String
    let version: Int
    let contentHash: String
    let previousStepId: String?
    let status: String
    let createdBy: String
    let createdAt: String

    var id: String { stepId }
}

struct ReportingStepBalance: Codable, Identifiable {
    let accountId: String
    let amountPaise: String

    var id: String { accountId }
}

struct ReportingStepInput: Codable, Identifiable {
    let kind: String
    let sourceId: String
    let snapshotId: String
    let snapshotHash: String
    let periodEnd: String
    let balances: [ReportingStepBalance]

    var id: String { "\(kind)-\(sourceId)-\(snapshotId)" }
}

struct ReportingStepAdjustment: Codable, Identifiable {
    let adjustmentId: String
    let kind: String
    let accountId: String
    let amountPaise: String
    let reason: String
    let preparedBy: String
    let supersedesAdjustmentId: String?

    var id: String { adjustmentId }
}

struct ReportingStep: Codable {
    let stepId: String
    let groupId: String
    let parentGroupId: String?
    let periodEnd: String
    let inputs: [ReportingStepInput]
    let adjustments: [ReportingStepAdjustment]
    let output: [ReportingStepBalance]
    let postingPolicy: String
    let sourceOwnershipPreserved: Bool
    let contentHash: String
}

struct ReportingStepDetail: Codable {
    let record: ReportingStepRecord
    let step: ReportingStep
    let verified: Bool
}

/// Account metadata from the shared book chart endpoint.
struct ReviewAccount: Decodable {
    let accountId: String
    let isControl: Bool

    enum CodingKeys: String, CodingKey {
        case accountId = "account_id"
        case isControl = "is_control"
    }
}
