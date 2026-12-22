import Foundation
import FileProvider
import Security

let storageServiceName = NSFileProviderServiceName("com.linxiq.desktop.storagehost.session")

// Restricted File Provider service, accessed only via the domain manager.
// Credentials stay in memory and are bound to one domain and one signed peer.
@objc(LinxiqStorageChannel)
protocol StorageChannel {
    func configure(_ domain: String, parameters: Data, reply: @escaping (Bool) -> Void)
}

@available(macOS 13, *)
func requireSignedPeer(_ connection: NSXPCConnection) throws {
    let host = "com.linxiq.desktop.storagehost", provider = host + ".provider"
    var running: SecCode?
    var code: SecStaticCode?
    var requirement: SecRequirement?
    var text: CFString?
    let flags = SecCSFlags(rawValue: 0)
    // The extension's sandbox does not grant access to the enclosing
    // executable. Require the same designated signer and the exact sibling ID.
    guard let own = Bundle.main.bundleIdentifier, own == host || own == provider,
          SecCodeCopySelf(flags,&running) == errSecSuccess, let running,
          SecCodeCopyStaticCode(running,flags,&code) == errSecSuccess, let code,
          SecCodeCopyDesignatedRequirement(code,flags,&requirement) == errSecSuccess,
          let requirement, SecRequirementCopyString(requirement,flags,&text) == errSecSuccess,
          let text else { throw NSFileProviderError(.serverUnreachable) }
    let rule = text as String, expected = own == host ? provider : host
    let prefix = "identifier \"\(own)\" and "
    guard rule.hasPrefix(prefix) else { throw NSFileProviderError(.serverUnreachable) }
    connection.setCodeSigningRequirement("identifier \"\(expected)\" and " + rule.dropFirst(prefix.count))
}
