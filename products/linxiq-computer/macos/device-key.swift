import CryptoKit
import Foundation
import Security

enum DeviceKeyError: Error {
    case invalidRequest
    case unavailable
}

/// Whole-hex input of at most `limit` bytes.
func bytes(_ hex: String, limit: Int) throws -> Data {
    guard hex.count % 2 == 0, hex.count <= limit * 2, hex.range(of: #"^[0-9a-f]*$"#, options: .regularExpression) != nil else { throw DeviceKeyError.invalidRequest }
    var data = Data(capacity: hex.count / 2)
    var index = hex.startIndex
    while index < hex.endIndex {
        let next = hex.index(index, offsetBy: 2)
        data.append(UInt8(hex[index..<next], radix: 16)!)
        index = next
    }
    return data
}
func hex(_ data: Data) -> String { data.map { String(format: "%02x", $0) }.joined() }

func accessControl() throws -> SecAccessControl {
    guard let access = SecAccessControlCreateWithFlags(nil, kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly, .privateKeyUsage, nil) else {
        throw DeviceKeyError.unavailable
    }
    return access
}

/// The key that seals a secret for this Mac only (the account vault's key, vault.js): an agreement key in the Secure
/// Enclave, made on the first seal. A sealed box is an ephemeral public key and an AES-GCM box under the key both
/// agree on; the file holds no exportable private key, so a copy of the disk does not open it.
func sealing(_ path: String, command: String, input: String) throws {
    let location = URL(fileURLWithPath: path)
    let key: SecureEnclave.P256.KeyAgreement.PrivateKey
    if FileManager.default.fileExists(atPath: path) {
        key = try SecureEnclave.P256.KeyAgreement.PrivateKey(dataRepresentation: Data(contentsOf: location))
    } else {
        guard command == "seal" || command == "kxpublic" else { throw DeviceKeyError.invalidRequest }
        key = try SecureEnclave.P256.KeyAgreement.PrivateKey(accessControl: accessControl())
        try key.dataRepresentation.write(to: location, options: .withoutOverwriting)
        try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: location.path)
    }
    let info = Data("linxiq vault local v1".utf8)
    // This Mac's public key: another of the person's computers seals a new vault key to it (vault.js, rotate).
    if command == "kxpublic" { print(hex(key.publicKey.x963Representation)); return }
    if command == "seal" {
        let plain = try bytes(input, limit: 4096)
        let ephemeral = P256.KeyAgreement.PrivateKey()
        let shared = try key.sharedSecretFromKeyAgreement(with: ephemeral.publicKey)
        let symmetric = shared.hkdfDerivedSymmetricKey(using: SHA256.self, salt: ephemeral.publicKey.x963Representation, sharedInfo: info, outputByteCount: 32)
        let sealed = try AES.GCM.seal(plain, using: symmetric)
        guard let combined = sealed.combined else { throw DeviceKeyError.unavailable }
        print(hex(ephemeral.publicKey.x963Representation + combined))
    } else {
        let box = try bytes(input, limit: 4096 + 65 + 28)
        guard box.count > 65 + 28 else { throw DeviceKeyError.invalidRequest }
        let ephemeral = try P256.KeyAgreement.PublicKey(x963Representation: box.prefix(65))
        let shared = try key.sharedSecretFromKeyAgreement(with: ephemeral)
        let symmetric = shared.hkdfDerivedSymmetricKey(using: SHA256.self, salt: ephemeral.x963Representation, sharedInfo: info, outputByteCount: 32)
        print(hex(try AES.GCM.open(AES.GCM.SealedBox(combined: box.dropFirst(65)), using: symmetric)))
    }
}

func deviceKey() throws {
    let args = CommandLine.arguments
    guard args.count >= 3 else { throw DeviceKeyError.invalidRequest }
    guard SecureEnclave.isAvailable else { throw DeviceKeyError.unavailable }
    if (args[1] == "seal" || args[1] == "open") && args.count == 4 { return try sealing(args[2], command: args[1], input: args[3]) }
    if args[1] == "kxpublic" && args.count == 3 { return try sealing(args[2], command: "kxpublic", input: "") }
    let location = URL(fileURLWithPath: args[2])
    let key: SecureEnclave.P256.Signing.PrivateKey
    if FileManager.default.fileExists(atPath: args[2]) {
        key = try SecureEnclave.P256.Signing.PrivateKey(dataRepresentation: Data(contentsOf: location))
    } else {
        guard args.count == 3 && args[1] == "public" else { throw DeviceKeyError.invalidRequest }
        key = try SecureEnclave.P256.Signing.PrivateKey(accessControl: accessControl())
        // This representation is wrapped for this Secure Enclave. It contains no exportable private key.
        try key.dataRepresentation.write(to: location, options: .withoutOverwriting)
        try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: location.path)
    }
    switch args[1] {
    case "public" where args.count == 3:
        print(key.publicKey.x963Representation.map { String(format: "%02x", $0) }.joined())
    case "sign" where args.count == 4:
        guard args[3].range(of: #"^linxiq-device-v1\.[a-zA-Z0-9_-]{43}$"#, options: .regularExpression) != nil else {
            throw DeviceKeyError.invalidRequest
        }
        let signature = try key.signature(for: Data(args[3].utf8))
        print(signature.rawRepresentation.map { String(format: "%02x", $0) }.joined())
    default:
        throw DeviceKeyError.invalidRequest
    }
}

do { try deviceKey() }
catch DeviceKeyError.unavailable { exit(3) }
catch { fputs("Secure Enclave device key is unavailable.\n", stderr); exit(1) }
