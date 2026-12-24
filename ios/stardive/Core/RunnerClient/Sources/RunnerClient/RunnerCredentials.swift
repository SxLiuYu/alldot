import Foundation

/// The key a runner granted this client at pairing. Every call is sealed with it.
///
/// Codable as the record the Python client keeps per device in `~/.ictrl/token.json`:
/// `{"tok": "<8 hex>", "key": "<64 hex>", "client_name": "…", …}`. Decoding reads `key` and
/// `client_name`, checks `tok` against the key when present, and ignores the record's other fields
/// (`expires`, `device_id`, `addresses`). Encoding writes `tok`, `key` and `client_name`, so the
/// stored form is that same record. The encoded form holds the secret key: keep it in the Keychain.
public struct RunnerCredentials: Codable, Sendable, Equatable {
    /// The 32-byte key.
    public let key: Data
    /// The name this client paired under, as shown in the runner's client list.
    public let clientName: String

    /// The key's lookup id, sent in the clear with every request: the first 4 bytes of SHA256(key), hex.
    public var tokenID: String { Envelope.tokenID(for: key) }

    init(key: Data, clientName: String) {
        self.key = key
        self.clientName = clientName
    }

    private enum CodingKeys: String, CodingKey {
        case tok, key
        case clientName = "client_name"
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let hex = try container.decode(String.self, forKey: .key)
        guard let key = Data(hexString: hex), key.count == 32 else {
            throw DecodingError.dataCorruptedError(forKey: .key, in: container,
                                                   debugDescription: "key must be 64 hex characters (32 bytes)")
        }
        if let tok = try container.decodeIfPresent(String.self, forKey: .tok),
           tok.lowercased() != Envelope.tokenID(for: key) {
            throw DecodingError.dataCorruptedError(forKey: .tok, in: container,
                                                   debugDescription: "tok does not belong to this key; the record is corrupt")
        }
        self.key = key
        self.clientName = try container.decodeIfPresent(String.self, forKey: .clientName) ?? ""
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(tokenID, forKey: .tok)
        try container.encode(key.hexString, forKey: .key)
        try container.encode(clientName, forKey: .clientName)
    }
}
