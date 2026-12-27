import Foundation

/// A dedicated directory lets the next launch remove clips abandoned by process termination.
struct VoiceRecordingFiles {
    let directory: URL

    init(directory: URL = FileManager.default.temporaryDirectory.appendingPathComponent("kuber-voice-recordings", isDirectory: true)) {
        self.directory = directory
    }

    func removeAbandoned() throws {
        guard FileManager.default.fileExists(atPath: directory.path) else { return }
        try FileManager.default.removeItem(at: directory)
    }

    func newRecordingURL() throws -> URL {
        var attributes: [FileAttributeKey: Any] = [.posixPermissions: 0o700]
        #if os(iOS)
        attributes[.protectionKey] = FileProtectionType.complete
        #endif
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true, attributes: attributes)
        return directory.appendingPathComponent(UUID().uuidString).appendingPathExtension("m4a")
    }
}
