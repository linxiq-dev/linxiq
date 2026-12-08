// linxiq's approval key on a Mac (conventions.js): a Secure Enclave P-256 key that signs only after the person
// confirms with Touch ID or their login password. The text to sign comes on stdin and is what the system dialog shows:
// what the person approves is what gets signed (an Agent cannot have one thing shown and another signed).
//
//   linxiq-approval-key public <keyfile>   prints the public key (X9.63, hex); creates the key the first time
//   linxiq-approval-key sign <keyfile>     stdin: the approval text (conventions.js approvalText); prints the signature
//                                          (P-256, IEEE P1363, hex). Exit 4: the person cancelled or was not verified.
import CryptoKit
import Foundation
import LocalAuthentication
import Security

enum ApprovalKeyError: Error {
    case invalidRequest
    case unavailable
    case notVerified
}

let scopeNames = ["general": "通用偏好", "task": "任务去哪"]

/// What the dialog says: the change, from the very text that is signed.
func reason(for text: Data) throws -> String {
    guard let value = try JSONSerialization.jsonObject(with: text) as? [String: Any] else { throw ApprovalKeyError.invalidRequest }
    if value["purpose"] as? String == "linxiq.remote.approval" {
        guard value["version"] as? Int == 1, let action = value["action"] as? [String: Any],
              let kind = action["type"] as? String else { throw ApprovalKeyError.invalidRequest }
        func label(_ field: String) throws -> String {
            guard let name = action[field] as? String, !name.isEmpty, name.count <= 120 else { throw ApprovalKeyError.invalidRequest }
            return name.unicodeScalars.map { CharacterSet.controlCharacters.contains($0) ? "�" : String($0) }.joined()
        }
        switch kind {
        case "account.change":
            guard let details = action["details"] as? [String], details.count <= 10 else { throw ApprovalKeyError.invalidRequest }
            let clean = details.map { line in
                line.prefix(150).unicodeScalars.map { CharacterSet.controlCharacters.contains($0) ? "�" : String($0) }.joined()
            }.joined(separator: " · ")
            return "灵栖：\(try label("title"))\n\(clean)"
        case "key.enroll":
            return "灵栖：允许「\(try label("deviceName"))」确认敏感操作"
        case "service.organization.share":
            guard action["audience"] as? String == "current-and-future-members",
                  let count = action["memberCount"] as? Int else { throw ApprovalKeyError.invalidRequest }
            return "灵栖：把「\(try label("serviceName"))」共享给「\(try label("organizationName"))」的当前 \(count) 位及未来成员"
        default:
            throw ApprovalKeyError.invalidRequest
        }
    }
    guard let scope = value["scope"] as? String, let body = value["text"] as? String else { throw ApprovalKeyError.invalidRequest }
    let place: String
    if let name = scopeNames[scope] { place = name }
    else if scope.hasPrefix("computer:") { place = "电脑 " + scope.dropFirst("computer:".count) }
    else if scope.hasPrefix("browser:") { place = "浏览器 " + scope.dropFirst("browser:".count) }
    else { throw ApprovalKeyError.invalidRequest }
    let action = (value["deleted"] as? Bool) == true ? "删除" : "保存"
    return "灵栖：\(action)这条使用约定（\(place)）——“\(body)”"
}

func approvalKey() throws {
    let args = CommandLine.arguments
    guard args.count == 3, ["public", "sign"].contains(args[1]) else { throw ApprovalKeyError.invalidRequest }
    guard SecureEnclave.isAvailable else { throw ApprovalKeyError.unavailable }
    let location = URL(fileURLWithPath: args[2])
    if !FileManager.default.fileExists(atPath: location.path) {
        guard args[1] == "public" else { throw ApprovalKeyError.invalidRequest }
        // Every signature needs the person: Touch ID, or their login password.
        guard let access = SecAccessControlCreateWithFlags(nil, kSecAttrAccessibleWhenUnlockedThisDeviceOnly, [.privateKeyUsage, .userPresence], nil) else {
            throw ApprovalKeyError.unavailable
        }
        let created = try SecureEnclave.P256.Signing.PrivateKey(accessControl: access)
        try FileManager.default.createDirectory(at: location.deletingLastPathComponent(), withIntermediateDirectories: true)
        // Wrapped for this Secure Enclave: no exportable private key.
        try created.dataRepresentation.write(to: location, options: .withoutOverwriting)
        try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: location.path)
    }
    let wrapped = try Data(contentsOf: location)
    switch args[1] {
    case "public":
        let key = try SecureEnclave.P256.Signing.PrivateKey(dataRepresentation: wrapped)
        print(key.publicKey.x963Representation.map { String(format: "%02x", $0) }.joined())
    default:
        let text = FileHandle.standardInput.readDataToEndOfFile()
        guard !text.isEmpty, text.count <= 4096 else { throw ApprovalKeyError.invalidRequest }
        let context = LAContext()
        context.localizedReason = try reason(for: text)
        context.localizedCancelTitle = "不确认"
        let key = try SecureEnclave.P256.Signing.PrivateKey(dataRepresentation: wrapped, authenticationContext: context)
        do {
            let signature = try key.signature(for: text)
            print(signature.rawRepresentation.map { String(format: "%02x", $0) }.joined())
        } catch {
            throw ApprovalKeyError.notVerified
        }
    }
}

do { try approvalKey() }
catch ApprovalKeyError.unavailable { exit(3) }
catch ApprovalKeyError.notVerified { fputs("The person did not confirm.\n", stderr); exit(4) }
catch { fputs("The approval key is unavailable: \(error)\n", stderr); exit(1) }
