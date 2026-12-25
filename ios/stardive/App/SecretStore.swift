import Foundation
import Security

/// API keys and the runner pairing, kept in the Keychain. Nothing here is ever written to
/// disk in the clear, logged, or compiled into the app.
enum SecretStore {
    enum Name: String, CaseIterable {
        case openrouter, cerebras, gmi, soniox
        /// The JSON-encoded pairing with the on-phone runner.
        case runner
        /// The charlie bridge token (never the invite link).
        case charlieToken
    }

    /// Named after the app, so each build signed with its own bundle identifier keeps its own.
    private static let service = (Bundle.main.bundleIdentifier ?? "stardive") + ".secrets"

    static func get(_ name: Name) -> String? {
        var query = base(name)
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var item: CFTypeRef?
        guard SecItemCopyMatching(query as CFDictionary, &item) == errSecSuccess, let data = item as? Data else { return nil }
        return String(data: data, encoding: .utf8)
    }

    @discardableResult
    static func set(_ value: String, for name: Name) -> Bool {
        let data = Data(value.utf8)
        let update = SecItemUpdate(base(name) as CFDictionary, [kSecValueData as String: data] as CFDictionary)
        if update == errSecSuccess { return true }
        guard update == errSecItemNotFound else { return false }
        var item = base(name)
        item[kSecValueData as String] = data
        // The session keeps running with the phone locked in a pocket.
        item[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        return SecItemAdd(item as CFDictionary, nil) == errSecSuccess
    }

    @discardableResult
    static func remove(_ name: Name) -> Bool {
        let result = SecItemDelete(base(name) as CFDictionary)
        return result == errSecSuccess || result == errSecItemNotFound
    }

    /// Which secrets are present, for status displays. Never the values.
    static var present: [String: Bool] {
        Dictionary(uniqueKeysWithValues: Name.allCases.map { ($0.rawValue, get($0) != nil) })
    }

    private static func base(_ name: Name) -> [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: name.rawValue,
        ]
    }
}
