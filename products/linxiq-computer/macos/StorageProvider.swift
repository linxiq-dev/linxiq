import Foundation
import FileProvider
import UniformTypeIdentifiers

private typealias ID = NSFileProviderItemIdentifier
private let offline = NSFileProviderError(.serverUnreachable)
private let missing = NSFileProviderError(.noSuchItem)

private final class Entry: NSObject, NSFileProviderItem {
    let path: String
    let rev: Int
    let size: Int?
    init(_ path: String, _ rev: Int = 0, _ size: Int? = nil) {
        self.path = path
        self.rev = rev
        self.size = size
    }
    var itemIdentifier: ID { path.isEmpty ? .rootContainer : ID(path) }
    var parentItemIdentifier: ID {
        guard let last = path.lastIndex(of: "/") else { return .rootContainer }
        return ID(String(path[..<last]))
    }
    var filename: String { path.split(separator: "/").last.map(String.init) ?? "灵栖共享存储" }
    var capabilities: NSFileProviderItemCapabilities {
        size == nil ? [.allowsReading, .allowsContentEnumerating] : [.allowsReading, .allowsWriting, .allowsEvicting]
    }
    var contentType: UTType { size == nil ? .folder : UTType(filenameExtension: (path as NSString).pathExtension) ?? .data }
    var documentSize: NSNumber? { size.map { NSNumber(value: $0) } }
    var itemVersion: NSFileProviderItemVersion {
        let version = Data(String(rev).utf8)
        return NSFileProviderItemVersion(contentVersion: version, metadataVersion: version)
    }
}

private struct Connection: Decodable {
    let base: String
    let token: String
    func request(_ path: String) throws -> URLRequest {
        guard let url = URL(string: base), url.scheme == "http", url.host == "127.0.0.1" else { throw offline }
        var request = URLRequest(url: url.appendingPathComponent("storage").appendingPathComponent(path))
        request.setValue("Bearer " + token, forHTTPHeaderField: "Authorization")
        request.cachePolicy = .reloadIgnoringLocalCacheData
        return request
    }
}
private struct Manifest: Decodable {
    struct File: Decodable {
        let path: String
        let rev: Int
        let size: Int
        let deletedAt: Int?
    }
    let items: [File]
    let seq: Int
    var anchor: NSFileProviderSyncAnchor { NSFileProviderSyncAnchor(Data("manifest-2:\(seq)".utf8)) }
    func deletedEntries(excluding live: [ID:Entry]) -> [Entry] {
        // A folder exists only while a live item contributes that prefix.
        // Never announce a deletion for an extant item or one of its parents.
        var removed = [ID:Entry]()
        for file in items where file.deletedAt != nil {
            var e = Entry(file.path)
            while e.itemIdentifier != .rootContainer, live[e.itemIdentifier] == nil, removed[e.itemIdentifier] == nil {
                removed[e.itemIdentifier] = e
                if e.parentItemIdentifier == .rootContainer { break }
                e = Entry(e.parentItemIdentifier.rawValue)
            }
        }
        return removed.values.sorted { $0.path.count > $1.path.count }
    }
    var entries: [ID: Entry] {
        var entries: [ID: Entry] = [.rootContainer: Entry("")]
        for file in items where file.deletedAt == nil {
            var item = Entry(file.path, file.rev, file.size)
            entries[item.itemIdentifier] = item
            while entries[item.parentItemIdentifier] == nil {
                item = Entry(item.parentItemIdentifier.rawValue)
                entries[item.itemIdentifier] = item
            }
        }
        return entries
    }
}

private final class Source: NSObject, NSFileProviderServiceSource, NSXPCListenerDelegate, StorageChannel {
    let domain: NSFileProviderDomain
    let session = URLSession(configuration: .ephemeral)
    private let lock = NSLock()
    private var parameters: Connection?
    private weak var owner: NSXPCConnection?
    private let listener = NSXPCListener.anonymous()
    var serviceName: NSFileProviderServiceName { storageServiceName }
    var isRestricted: Bool { true }
    init(_ domain: NSFileProviderDomain) {
        self.domain = domain
        super.init()
        listener.delegate = self
        listener.resume()
    }
    func makeListenerEndpoint() throws -> NSXPCListenerEndpoint { listener.endpoint }
    func listener(_ listener: NSXPCListener, shouldAcceptNewConnection client: NSXPCConnection) -> Bool {
        guard #available(macOS 13, *) else { return false }
        do { try requireSignedPeer(client) } catch { return false }
        client.exportedInterface = NSXPCInterface(with:StorageChannel.self)
        client.exportedObject = self
        client.invalidationHandler = { [weak self, weak client] in
            guard let self else { return }
            self.lock.lock()
            defer { self.lock.unlock() }
            if self.owner === client { self.parameters = nil; self.owner = nil }
        }
        client.resume()
        return true
    }
    func configure(_ id: String, parameters data: Data, reply: @escaping (Bool) -> Void) {
        guard id == domain.identifier.rawValue, data.count <= 1024, let peer = NSXPCConnection.current(),
              let c = try? JSONDecoder().decode(Connection.self,from:data),
              c.base.range(of:"^http://127[.]0[.]0[.]1:[0-9]{1,5}$",options:.regularExpression) != nil,
              c.token.range(of:"^[a-zA-Z0-9_-]{43}$",options:.regularExpression) != nil else { reply(false); return }
        lock.lock()
        owner = peer
        parameters = c
        lock.unlock()
        reply(true)
    }
    func close() {
        listener.invalidate()
        session.invalidateAndCancel()
    }
    func connection() throws -> Connection {
        if #available(macOS 13, *) {
            lock.lock()
            defer { lock.unlock() }
            guard owner != nil, let parameters else { throw offline }
            return parameters
        }
        guard let dir = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: "group.com.linxiq.desktop.storage") else { throw offline }
        let file = dir.appendingPathComponent(domain.identifier.rawValue + ".json")
        return try JSONDecoder().decode(Connection.self, from: Data(contentsOf: file))
    }
    func tree() async throws -> Manifest {
        let (data, response) = try await session.data(for: connection().request("tree"))
        guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw offline }
        return try JSONDecoder().decode(Manifest.self, from: data)
    }
    func item(_ id: ID) async throws -> Entry {
        if id == .rootContainer { return Entry("") }
        guard let entry = try await tree().entries[id] else { throw missing }
        return entry
    }
}

private final class Listing: NSObject, NSFileProviderEnumerator {
    let source: Source
    let parent: ID
    init(_ source: Source, _ parent: ID) { self.source = source; self.parent = parent }
    func invalidate() {}
    func enumerateItems(for observer: NSFileProviderEnumerationObserver, startingAt page: NSFileProviderPage) {
        Task {
            do {
                let entries = try await source.tree().entries.values.filter {
                    $0.itemIdentifier != .rootContainer && (parent == .workingSet || $0.parentItemIdentifier == parent)
                }
                observer.didEnumerate(Array(entries))
                observer.finishEnumerating(upTo: nil)
            } catch { observer.finishEnumeratingWithError(error) }
        }
    }
    func currentSyncAnchor(completionHandler: @escaping (NSFileProviderSyncAnchor?) -> Void) {
        Task {
            guard let tree = try? await source.tree() else { completionHandler(nil); return }
            completionHandler(tree.anchor)
        }
    }
    func enumerateChanges(for observer: NSFileProviderChangeObserver, from anchor: NSFileProviderSyncAnchor) {
        Task {
            do {
                let tree = try await source.tree()
                if tree.anchor != anchor {
                    let live = tree.entries
                    let visible: (Entry) -> Bool = { e in
                        e.itemIdentifier != .rootContainer && (self.parent == .workingSet || e.parentItemIdentifier == self.parent)
                    }
                    let deleted = tree.deletedEntries(excluding:live).filter(visible).map { $0.itemIdentifier }
                    if !deleted.isEmpty { observer.didDeleteItems(withIdentifiers:deleted) }
                    let updates = live.values.filter(visible).sorted { $0.path.count < $1.path.count }
                    if !updates.isEmpty { observer.didUpdate(updates) }
                }
                observer.finishEnumeratingChanges(upTo:tree.anchor, moreComing:false)
            } catch { observer.finishEnumeratingWithError(error) }
        }
    }
}

@objc(StorageProvider)
final class StorageProvider: NSObject, NSFileProviderReplicatedExtension, NSFileProviderServicing {
    private let source: Source
    required init(domain: NSFileProviderDomain) { source = Source(domain) }
    func invalidate() { source.close() }
    func supportedServiceSources(for itemIdentifier: NSFileProviderItemIdentifier,
        completionHandler: @escaping ([NSFileProviderServiceSource]?, Error?) -> Void) -> Progress {
        if #available(macOS 13, *), itemIdentifier == .rootContainer { completionHandler([source],nil) }
        else { completionHandler([],nil) }
        return Progress(totalUnitCount:0)
    }
    func enumerator(for containerItemIdentifier: NSFileProviderItemIdentifier, request: NSFileProviderRequest) throws -> NSFileProviderEnumerator {
        Listing(source, containerItemIdentifier)
    }
    private func run(_ work: @escaping () async -> Void) -> Progress {
        let progress = Progress(totalUnitCount: 1)
        let task = Task { await work(); progress.completedUnitCount = 1 }
        progress.cancellationHandler = { task.cancel() }
        return progress
    }
    func item(for identifier: NSFileProviderItemIdentifier, request: NSFileProviderRequest,
              completionHandler: @escaping (NSFileProviderItem?, Error?) -> Void) -> Progress {
        run { [source] in
            do { completionHandler(try await source.item(identifier), nil) }
            catch { completionHandler(nil, error) }
        }
    }
    func fetchContents(for itemIdentifier: NSFileProviderItemIdentifier, version: NSFileProviderItemVersion?,
                       request: NSFileProviderRequest, completionHandler: @escaping (URL?, NSFileProviderItem?, Error?) -> Void) -> Progress {
        run { [source] in
            do {
                let item = try await source.item(itemIdentifier)
                guard item.size != nil, version == nil || version == item.itemVersion else { throw missing }
                var request = try source.connection().request("file/" + item.path)
                request.setValue(String(item.rev), forHTTPHeaderField: "If-Match")
                let (file, response) = try await source.session.download(for: request)
                guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw offline }
                completionHandler(file, item, nil)
            } catch { completionHandler(nil, nil, error) }
        }
    }
    func modifyItem(_ item: NSFileProviderItem, baseVersion: NSFileProviderItemVersion, changedFields: NSFileProviderItemFields,
                    contents newContents: URL?, options: NSFileProviderModifyItemOptions, request: NSFileProviderRequest,
                    completionHandler: @escaping (NSFileProviderItem?, NSFileProviderItemFields, Bool, Error?) -> Void) -> Progress {
        run { [source] in
            do {
                guard let file = newContents, changedFields.contains(.contents),
                      let rev = String(data: baseVersion.contentVersion, encoding: .utf8) else { throw CocoaError(.fileWriteNoPermission) }
                var put = try source.connection().request("file/" + item.itemIdentifier.rawValue)
                put.httpMethod = "PUT"
                put.setValue(rev, forHTTPHeaderField: "X-Base-Rev")
                let (data, response) = try await source.session.upload(for: put, fromFile: file)
                guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw offline }
                let saved = try JSONDecoder().decode(Manifest.File.self, from: data)
                completionHandler(Entry(saved.path, saved.rev, saved.size), changedFields.subtracting(.contents), false, nil)
            } catch { completionHandler(nil, changedFields, false, error) }
        }
    }
    func createItem(basedOn itemTemplate: NSFileProviderItem, fields: NSFileProviderItemFields, contents url: URL?,
                    options: NSFileProviderCreateItemOptions, request: NSFileProviderRequest,
                    completionHandler: @escaping (NSFileProviderItem?, NSFileProviderItemFields, Bool, Error?) -> Void) -> Progress {
        completionHandler(nil, fields, false, CocoaError(.fileWriteNoPermission))
        return Progress(totalUnitCount: 0)
    }
    func deleteItem(identifier: NSFileProviderItemIdentifier, baseVersion: NSFileProviderItemVersion, options: NSFileProviderDeleteItemOptions,
                    request: NSFileProviderRequest, completionHandler: @escaping (Error?) -> Void) -> Progress {
        completionHandler(CocoaError(.fileWriteNoPermission))
        return Progress(totalUnitCount: 0)
    }
}
