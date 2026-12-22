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
        if CommandLine.arguments.dropFirst().first == "--check-startup" { return }
        do { try await serve() }
        catch { status("unavailable") }
    }

    static func serve() async throws {
        guard CommandLine.arguments.count == 2, let first = readLine() else { return }
        let id = CommandLine.arguments[1]
        guard id.range(of: "^[0-9a-f]{64}$", options: .regularExpression) != nil else { return }
        let data = Data(first.utf8)
        var legacy: URL?
        var channel: NSXPCConnection?
        defer {
            channel?.invalidate()
            if let file = legacy, (try? Data(contentsOf:file)) == data { try? FileManager.default.removeItem(at:file) }
        }
        if #unavailable(macOS 13) {
            guard let group = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: "group.com.linxiq.desktop.storage")
            else { status("unavailable"); return }
            let file = group.appendingPathComponent(id + ".json")
            try data.write(to:file,options:.atomic)
            try FileManager.default.setAttributes([.posixPermissions:0o600],ofItemAtPath:file.path)
            legacy = file
        }
        // Register the nested bundle without changing the user's extension setting.
        LSRegisterURL(Bundle.main.bundleURL as CFURL, false)
        let domain = NSFileProviderDomain(identifier:NSFileProviderDomainIdentifier(id),displayName:"灵栖共享存储")
        var manager: NSFileProviderManager?
        var last = ""
        while let line = await Task.detached(operation: { readLine() }).value {
            if line == "sync" {
                var state = "disabled"
                var foundProvider = false
                do {
                    // PlugInKit and File Provider may settle after the app has launched.
                    // Retry a transient failure on the next sync, in this same process.
                    var current = try await NSFileProviderManager.domains().first(where: { $0.identifier == domain.identifier })
                    if current == nil && manager == nil {
                        try await NSFileProviderManager.add(domain)
                        current = try await NSFileProviderManager.domains().first(where: { $0.identifier == domain.identifier })
                    }
                    guard let current else { throw NSFileProviderError(.serverUnreachable) }
                    if current.userEnabled {
                        if manager == nil { manager = NSFileProviderManager(for:current) }
                        guard let manager else { throw NSFileProviderError(.serverUnreachable) }
                        if #available(macOS 13, *) {
                            if channel == nil {
                                guard let service = try await manager.service(named:storageServiceName, for:.rootContainer) else { throw NSFileProviderError(.serverUnreachable) }
                                let c = try await service.fileProviderConnection()
                                c.remoteObjectInterface = NSXPCInterface(with:StorageChannel.self)
                                try requireSignedPeer(c)
                                c.resume()
                                channel = c
                            }
                            let accepted: Bool = await withCheckedContinuation { continuation in
                                guard let proxy = channel?.remoteObjectProxyWithErrorHandler({ _ in continuation.resume(returning:false) }) as? StorageChannel else {
                                    continuation.resume(returning:false); return
                                }
                                proxy.configure(id,parameters:data) { continuation.resume(returning:$0) }
                            }
                            if !accepted { throw NSFileProviderError(.serverUnreachable) }
                        }
                        foundProvider = true
                        if last != "ready" {
                            // macOS may enumerate before the signed peer supplies the
                            // connection. Clear only that offline backoff on recovery.
                            try? await manager.signalErrorResolved(NSFileProviderError(.serverUnreachable))
                        }
                        try await manager.signalEnumerator(for:.workingSet)
                        try await manager.signalEnumerator(for:.rootContainer)
                        state = "ready"
                    }
                } catch {
                    let e = error as NSError
                    if e.domain == NSFileProviderErrorDomain && e.code == -2011 { state = "disabled" }
                    else { state = foundProvider ? "unavailable" : "register" }
                }
                if state != "ready" {
                    channel?.invalidate()
                    channel = nil
                }
                if state != last || state == "register" { status(state); last = state }
            } else if let manager, last == "ready" && line.hasPrefix("evict\t") {
                try? await manager.evictItem(identifier:NSFileProviderItemIdentifier(String(line.dropFirst(6))))
            }
        }
    }
}
