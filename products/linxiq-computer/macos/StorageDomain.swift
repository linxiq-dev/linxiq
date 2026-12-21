import Foundation
import FileProvider

// Run in the signed-in desktop session. An opaque per-account domain never reuses
// another account's provider cache. The bearer travels over stdin, not argv.
@main struct StorageDomain {
    static func main() async throws {
        guard CommandLine.arguments.count == 2, let first = readLine(),
              let group = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: "group.com.linxiq.desktop.storage") else { return }
        let id = CommandLine.arguments[1]
        guard id.range(of: "^[0-9a-f]{64}$", options: .regularExpression) != nil else { return }
        let file = group.appendingPathComponent(id + ".json")
        try Data(first.utf8).write(to: file, options: .atomic)
        try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: file.path)
        defer { try? FileManager.default.removeItem(at: file) }
        let domain = NSFileProviderDomain(identifier: NSFileProviderDomainIdentifier(id), displayName: "灵栖共享存储")
        if !(try await NSFileProviderManager.domains()).contains(where: { $0.identifier == domain.identifier }) {
            try await NSFileProviderManager.add(domain)
        }
        guard let manager = NSFileProviderManager(for: domain) else { return }
        while let line = readLine() {
            if line == "sync" {
                try? await manager.signalEnumerator(for: .workingSet)
                try? await manager.signalEnumerator(for: .rootContainer)
            } else if line.hasPrefix("evict\t") {
                try? await manager.evictItem(identifier: NSFileProviderItemIdentifier(String(line.dropFirst(6))))
            }
        }
    }
}
