import CryptoKit
import Foundation

/// The runner's protocol v1 request envelope, byte-compatible with `ictrl_rpc.py` and the server's
/// `SecureEnvelope`:
///
///     tok        = first 4 bytes of SHA256(K), hex
///     K_enc_req  = HMAC(K, "ictrl-v1|enc-req"  || nonce)
///     K_enc_resp = HMAC(K, "ictrl-v1|enc-resp" || nonce)
///     K_mac      = HMAC(K, "ictrl-v1|mac"      || nonce)
///     keystream  = HMAC(Kx, nonce || be32(0)) || HMAC(Kx, nonce || be32(1)) || ...
///     ct         = body XOR keystream(K_enc_req)
///     tag        = HMAC(K_mac, "v1" || tok bytes || be64(ts) || nonce || ct)
///
/// The reply is sealed under the same nonce: its tag is HMAC(K_mac, "resp" || nonce || ct) and its
/// body is decrypted with K_enc_resp. The server rejects a timestamp more than 120 seconds from its
/// clock and a nonce it has already seen within that window, so every request needs a fresh nonce.
enum Envelope {
    /// The JSON object posted to `/rpc`.
    struct Sealed: Encodable {
        var v = 1
        var tok: String
        var ts: Int
        var nonce: String
        var ct: String
        var tag: String
    }

    /// The JSON object the runner answers a successful `/rpc` with.
    struct Reply: Decodable {
        var ct: String
        var tag: String
    }

    /// The token id the runner looks a key up by: the first 4 bytes of SHA256(key), as hex.
    static func tokenID(for key: Data) -> String {
        tokenBytes(for: key).hexString
    }

    private static func tokenBytes(for key: Data) -> Data {
        Data(SHA256.hash(data: key).prefix(4))
    }

    /// A fresh 16-byte nonce from the system's cryptographically secure generator.
    static func makeNonce() -> Data {
        var generator = SystemRandomNumberGenerator()
        return Data((0..<16).map { _ in UInt8.random(in: .min ... .max, using: &generator) })
    }

    static func seal(_ body: Data, key: Data, nonce: Data, timestamp: Int) -> Sealed {
        let token = tokenBytes(for: key)
        let ciphertext = keystreamXOR(key: hmac(key, label("ictrl-v1|enc-req") + nonce), nonce: nonce, data: body)
        let signed = label("v1") + token + bigEndian(UInt64(timestamp)) + nonce + ciphertext
        let tag = hmac(macKey(key, nonce), signed)
        return Sealed(tok: token.hexString, ts: timestamp, nonce: nonce.hexString,
                      ct: ciphertext.base64EncodedString(), tag: tag.hexString)
    }

    /// Verifies the reply's tag and returns the decrypted JSON-RPC response body.
    static func open(_ reply: Reply, key: Data, nonce: Data) throws -> Data {
        guard let ciphertext = Data(base64Encoded: reply.ct), let tag = Data(hexString: reply.tag) else {
            throw RunnerError.invalidResponse("the reply envelope's ct or tag is not valid base64/hex")
        }
        let authentic = HMAC<SHA256>.isValidAuthenticationCode(
            tag, authenticating: label("resp") + nonce + ciphertext, using: SymmetricKey(data: macKey(key, nonce)))
        guard authentic else {
            throw RunnerError.invalidResponse("the reply's MAC does not match; it was discarded")
        }
        return keystreamXOR(key: hmac(key, label("ictrl-v1|enc-resp") + nonce), nonce: nonce, data: ciphertext)
    }

    /// PRF-CTR: XORs `data` with HMAC(key, nonce || be32(0)) || HMAC(key, nonce || be32(1)) || ...
    static func keystreamXOR(key: Data, nonce: Data, data: Data) -> Data {
        // HMAC is a value type: absorbing the key once and copying that state per block spares
        // re-deriving the pads for each of the thousands of blocks in a screenshot reply.
        let keyed = HMAC<SHA256>(key: SymmetricKey(data: key))
        var output = [UInt8](data)
        var block = [UInt8](nonce) + [0, 0, 0, 0]
        var counter: UInt32 = 0
        var offset = 0
        while offset < output.count {
            withUnsafeBytes(of: counter.bigEndian) { block.replaceSubrange(nonce.count..., with: $0) }
            var mac = keyed
            mac.update(data: block)
            let end = min(offset + 32, output.count)
            Data(mac.finalize()).withUnsafeBytes { stream in
                for i in offset..<end { output[i] ^= stream[i - offset] }
            }
            offset = end
            counter += 1
        }
        return Data(output)
    }

    private static func macKey(_ key: Data, _ nonce: Data) -> Data {
        hmac(key, label("ictrl-v1|mac") + nonce)
    }

    private static func hmac(_ key: Data, _ message: Data) -> Data {
        Data(HMAC<SHA256>.authenticationCode(for: message, using: SymmetricKey(data: key)))
    }

    private static func label(_ text: String) -> Data { Data(text.utf8) }

    private static func bigEndian(_ value: UInt64) -> Data {
        withUnsafeBytes(of: value.bigEndian) { Data($0) }
    }
}

extension Data {
    /// Decodes an even-length hex string; nil when it holds anything else.
    init?(hexString hex: String) {
        func nibble(_ c: UInt8) -> UInt8? {
            switch c {
            case UInt8(ascii: "0")...UInt8(ascii: "9"): c - UInt8(ascii: "0")
            case UInt8(ascii: "a")...UInt8(ascii: "f"): c - UInt8(ascii: "a") + 10
            case UInt8(ascii: "A")...UInt8(ascii: "F"): c - UInt8(ascii: "A") + 10
            default: nil
            }
        }
        let digits = Array(hex.utf8)
        guard digits.count % 2 == 0 else { return nil }
        var bytes = [UInt8]()
        bytes.reserveCapacity(digits.count / 2)
        for i in stride(from: 0, to: digits.count, by: 2) {
            guard let high = nibble(digits[i]), let low = nibble(digits[i + 1]) else { return nil }
            bytes.append(high << 4 | low)
        }
        self.init(bytes)
    }

    var hexString: String {
        map { String(format: "%02x", $0) }.joined()
    }
}
