import Foundation

// xcrun swiftc -module-cache-path /tmp/kuber-swift-module-cache -swift-version 6 ios/Kuber/Kuber/VoiceRecordingFiles.swift ios/Kuber/Tests/VoiceRecordingFilesTests.swift -o /tmp/kuber-voice-file-tests
// /tmp/kuber-voice-file-tests
@main
enum VoiceRecordingFilesTests {
    static func main() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        defer { try? FileManager.default.removeItem(at: root) }
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        let sentinel = root.appendingPathComponent("unrelated.txt")
        try Data("keep".utf8).write(to: sentinel)
        let files = VoiceRecordingFiles(directory: root.appendingPathComponent("voice", isDirectory: true))
        try files.removeAbandoned() // No folder yet is a valid fresh-launch state.
        let first = try files.newRecordingURL(), second = try files.newRecordingURL()
        precondition(first != second && first.pathExtension == "m4a")
        try Data([1]).write(to: first)
        try Data([2]).write(to: second)
        try files.removeAbandoned()
        precondition(!FileManager.default.fileExists(atPath: first.path))
        precondition(!FileManager.default.fileExists(atPath: second.path))
        let preserved = try Data(contentsOf: sentinel)
        precondition(preserved == Data("keep".utf8))
        let next = try files.newRecordingURL()
        precondition(next != first && FileManager.default.fileExists(atPath: files.directory.path))
        print("Unique voice recording paths and scoped abandoned-file cleanup checks passed")
    }
}
