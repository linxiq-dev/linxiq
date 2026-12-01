import CryptoKit
import Foundation
import Security

enum DeviceKeyError: Error {
    case invalidRequest
    case unavailable
}

func deviceKey() throws {
    let args = CommandLine.arguments
    guard args.count >= 3 else { throw DeviceKeyError.invalidRequest }
    guard SecureEnclave.isAvailable else { throw DeviceKeyError.unavailable }
    let location = URL(fileURLWithPath: args[2])
    let key: SecureEnclave.P256.Signing.PrivateKey
    if FileManager.default.fileExists(atPath: args[2]) {
        key = try SecureEnclave.P256.Signing.PrivateKey(dataRepresentation: Data(contentsOf: location))
    } else {
        guard args.count == 3 && args[1] == "public" else { throw DeviceKeyError.invalidRequest }
        guard let access = SecAccessControlCreateWithFlags(nil, kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly, .privateKeyUsage, nil) else {
            throw DeviceKeyError.unavailable
        }
        key = try SecureEnclave.P256.Signing.PrivateKey(accessControl: access)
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
