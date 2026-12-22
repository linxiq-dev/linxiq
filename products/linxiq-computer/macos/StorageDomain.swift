import Foundation
import FileProvider
import CoreServices

// The executable MUST be the main executable of the sandboxed application
// containing the extension. A bare secondary executable under the desktop
// app can fail in libsecinit before Swift main is called.
@main struct StorageDomain {
    static func status(_ state: String) {
        print(state)
        fflush(stdout)
    }

    static func main() async {
        do { try await serve() }
        catch {
            let e = error as NSError
            status(e.domain == NSFileProviderErrorDomain && e.code == -2011 ? "disabled" : "unavailable")
        }
    }

    static func serve() async throws {
        guard CommandLine.arguments.count == 2, let first = readLine(),
              let group = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: "group.com.linxiq.desktop.storage")
        else { status("unavailable"); return }
        let id = CommandLine.arguments[1]
        guard id.range(of: "^[0-9a-f]{64}$", options: .regularExpression) != nil else { return }
        let file = group.appendingPathComponent(id + ".json")
        let data = Data(first.utf8)
        try data.write(to: file, options: .atomic)
        try FileManager.default.setAttributes([.posixPermissions:0o600], ofItemAtPath:file.path)
        defer {
            if (try? Data(contentsOf:file)) == data { try? FileManager.default.removeItem(at:file) }
        }
        // Register the nested bundle without changing the user's extension setting.
        LSRegisterURL(Bundle.main.bundleURL as CFURL, false)
        let domain = NSFileProviderDomain(identifier:NSFileProviderDomainIdentifier(id),displayName:"灵栖共享存储")
        if !(try await NSFileProviderManager.domains()).contains(where: { $0.identifier == domain.identifier }) {
            try await NSFileProviderManager.add(domain)
        }
        guard let manager = NSFileProviderManager(for:domain) else { status("unavailable"); return }
        var last = ""
        while let line = await Task.detached(operation: { readLine() }).value {
            if line == "sync" {
                let enabled = try await NSFileProviderManager.domains().first(where: { $0.identifier == domain.identifier })?.userEnabled == true
                var state = "disabled"
                if enabled {
                    do {
                        try await manager.signalEnumerator(for:.workingSet)
                        try await manager.signalEnumerator(for:.rootContainer)
                        state = "ready"
                    } catch { state = "unavailable" }
                }
                if state != last { status(state); last = state }
            } else if last == "ready" && line.hasPrefix("evict\t") {
                try? await manager.evictItem(identifier:NSFileProviderItemIdentifier(String(line.dropFirst(6))))
            }
        }
    }
}
