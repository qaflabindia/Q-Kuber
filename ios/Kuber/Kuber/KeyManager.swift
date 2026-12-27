import Foundation
import Security

/// The device's own signing key (Phase 3: native pairing). Generated once in the Secure Enclave —
/// the private key never leaves it, is never exported, never even reaches this process as bytes.
/// The Simulator has no Secure Enclave, so the same code path falls back to an ordinary Keychain
/// EC key there (still never exported) so pairing and signing are fully testable without a device.
enum KeyManagerError: Error, LocalizedError {
    case keyGenerationFailed(String)
    case publicKeyExportFailed
    case signingFailed(String)
    case noKey

    var errorDescription: String? {
        switch self {
        case .keyGenerationFailed(let m): return "Could not create the device key: \(m)"
        case .publicKeyExportFailed: return "Could not read the device's public key"
        case .signingFailed(let m): return "Could not sign the request: \(m)"
        case .noKey: return "This device has no signing key yet"
        }
    }
}

@MainActor
final class KeyManager {
    static let shared = KeyManager()
    /// Keychain tag identifying this app's device key; stable across launches, one per install.
    private let tag = "com.kuber.device-key".data(using: .utf8)!
    private var cached: SecKey?

    private init() {}

    /// The device's private key: loaded from the Keychain if this app already made one, generated
    /// (in the Secure Enclave on a real device) the first time it is needed otherwise.
    private func privateKey() throws -> SecKey {
        if let cached { return cached }
        if let existing = loadKey() { cached = existing; return existing }
        let key = try generateKey()
        cached = key
        return key
    }

    private func loadKey() -> SecKey? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassKey,
            kSecAttrApplicationTag as String: tag,
            kSecAttrKeyType as String: kSecAttrKeyTypeECSECPrimeRandom,
            kSecReturnRef as String: true,
        ]
        var item: CFTypeRef?
        guard SecItemCopyMatching(query as CFDictionary, &item) == errSecSuccess else { return nil }
        // swiftlint:disable:next force_cast
        return (item as! SecKey)
    }

    private func generateKey() throws -> SecKey {
        var error: Unmanaged<CFError>?
        guard let access = SecAccessControlCreateWithFlags(nil, kSecAttrAccessibleWhenUnlockedThisDeviceOnly, [], &error) else {
            throw KeyManagerError.keyGenerationFailed("access control: \(error!.takeRetainedValue())")
        }
        #if targetEnvironment(simulator)
        let inSecureEnclave = false
        #else
        let inSecureEnclave = true
        #endif
        var attributes: [String: Any] = [
            kSecAttrKeyType as String: kSecAttrKeyTypeECSECPrimeRandom,
            kSecAttrKeySizeInBits as String: 256,
            kSecPrivateKeyAttrs as String: [
                kSecAttrIsPermanent as String: true,
                kSecAttrApplicationTag as String: tag,
                kSecAttrAccessControl as String: access,
            ],
        ]
        if inSecureEnclave { attributes[kSecAttrTokenID as String] = kSecAttrTokenIDSecureEnclave }
        guard let key = SecKeyCreateRandomKey(attributes as CFDictionary, &error) else {
            throw KeyManagerError.keyGenerationFailed(error?.takeRetainedValue().localizedDescription ?? "unknown error")
        }
        return key
    }

    /// The device's public key as a raw uncompressed P-256 point (0x04 ‖ X ‖ Y, 65 bytes) — the
    /// exact shape `identity.devices.public_key` and `@kuber/auth/device` expect, base64-encoded
    /// in the pairing request. `SecKeyCopyExternalRepresentation` already exports an EC public key
    /// in this format, so no conversion is needed.
    func publicKeyRaw() throws -> Data {
        let priv = try privateKey()
        guard let pub = SecKeyCopyPublicKey(priv) else { throw KeyManagerError.publicKeyExportFailed }
        var error: Unmanaged<CFError>?
        guard let data = SecKeyCopyExternalRepresentation(pub, &error) as Data? else {
            throw KeyManagerError.publicKeyExportFailed
        }
        return data
    }

    /// A DER-encoded ECDSA-P256-SHA256 signature over `payload` (ANSI X9.62 — the format
    /// `.ecdsaSignatureMessageX962SHA256` produces, despite the "X962" name: not raw r‖s. Matches
    /// Node's `dsaEncoding: "der"` on the server, which `@kuber/auth/device` uses to verify it.)
    func sign(_ payload: Data) throws -> Data {
        let key = try privateKey()
        var error: Unmanaged<CFError>?
        guard let signature = SecKeyCreateSignature(key, .ecdsaSignatureMessageX962SHA256, payload as CFData, &error) as Data? else {
            throw KeyManagerError.signingFailed(error?.takeRetainedValue().localizedDescription ?? "unknown error")
        }
        return signature
    }
}
