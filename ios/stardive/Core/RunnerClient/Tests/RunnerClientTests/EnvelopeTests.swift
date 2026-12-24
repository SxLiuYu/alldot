import XCTest
@testable import RunnerClient

/// Known-answer vectors produced by the reference client, `vendor/iCTRL/Scripts/ictrl_rpc.py`
/// (`_hmac`, `_keystream_xor` and the sealing steps of `_call_with`), for a made-up key, a fixed
/// nonce and a fixed timestamp.
final class EnvelopeTests: XCTestCase {
    let key = Data(hexString: "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f")!
    let nonce = Data(hexString: "a0a1a2a3a4a5a6a7a8a9aaabacadaeaf")!
    let timestamp = 1_765_800_000
    let body = Data(#"{"jsonrpc":"2.0","method":"tap","params":{"settle":false,"x":220,"y":702},"id":7}"#.utf8)

    func testTokenIDIsTheFirstFourBytesOfTheKeyHash() {
        XCTAssertEqual(Envelope.tokenID(for: key), "630dcd29")
    }

    func testKeystreamMatchesThePythonClientAcrossBlocks() {
        // K_enc_req = HMAC(key, "ictrl-v1|enc-req" || nonce) for the key and nonce above.
        let requestKey = Data(hexString: "6a977db1a0b742ad60d1fa6b9f828264b97afe9ce41d18cb0e3a094bf0f17930")!
        // XOR with zeros returns the raw keystream; 100 bytes span four HMAC blocks.
        let expected = "99850d681e6045f8e65bb32c83a4587723ccb726d9877b45ee3abb5681b40810"
            + "d93e9271c06f32ed68df83ee9bd5faa3685e664ffdfff39affae0f04f2e0061c"
            + "975a9ca1405afec451efade9cb9865029b2d06ffdd7fc19c1f47eb778bb06fdf"
            + "b24b0142"
        XCTAssertEqual(Envelope.keystreamXOR(key: requestKey, nonce: nonce, data: Data(count: 100)).hexString, expected)
    }

    func testSealMatchesThePythonClient() {
        let sealed = Envelope.seal(body, key: key, nonce: nonce, timestamp: timestamp)
        XCTAssertEqual(sealed.v, 1)
        XCTAssertEqual(sealed.tok, "630dcd29")
        XCTAssertEqual(sealed.ts, timestamp)
        XCTAssertEqual(sealed.nonce, "a0a1a2a3a4a5a6a7a8a9aaabacadaeaf")
        XCTAssertEqual(sealed.ct, "4qdnG3EON4iFeYkOsYpoVQ/u2kOt7xQhzACZIuDEKjz7TvMDoQJBz1KkoZ3+oY7PDXxcKZyTgP/TjHcmyNI0LLt45YN6bc72LMOPgK+6XzXm")
        XCTAssertEqual(sealed.tag, "4e1147997112ec0ed2f20087f5d36377aa89faed85ca2893dc62e18c270532c9")
    }

    func testOpenDecryptsAReplySealedByThePythonConstruction() throws {
        let reply = Envelope.Reply(
            ct: "rBZI/0QPGD6CTOMX99dIf3h2m7JxREC8ancS7nG/XsTlPLDJTbWfOq4Ci1/SBmBW8UsSW0NF+RDIimrCpnYAq/w=",
            tag: "a6e401803e890038256f483254ea226f1e4e99381c4d0b99b5ac4926bc7afb72")
        let plaintext = try Envelope.open(reply, key: key, nonce: nonce)
        XCTAssertEqual(String(decoding: plaintext, as: UTF8.self),
                       #"{"jsonrpc":"2.0","result":{"message":"Tapped (220, 702)"},"id":7}"#)
    }

    func testOpenRejectsATamperedReply() {
        let reply = Envelope.Reply(
            ct: "sBZI/0QPGD6CTOMX99dIf3h2m7JxREC8ancS7nG/XsTlPLDJTbWfOq4Ci1/SBmBW8UsSW0NF+RDIimrCpnYAq/w=",
            tag: "a6e401803e890038256f483254ea226f1e4e99381c4d0b99b5ac4926bc7afb72")
        XCTAssertThrowsError(try Envelope.open(reply, key: key, nonce: nonce)) { error in
            guard case RunnerError.invalidResponse = error else { return XCTFail("unexpected \(error)") }
        }
    }

    func testNoncesAreSixteenFreshBytes() {
        let first = Envelope.makeNonce(), second = Envelope.makeNonce()
        XCTAssertEqual(first.count, 16)
        XCTAssertNotEqual(first, second)
    }

    func testSealedEnvelopeEncodesTheFieldsTheServerParses() throws {
        let sealed = Envelope.seal(body, key: key, nonce: nonce, timestamp: timestamp)
        let object = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(sealed)) as? [String: Any])
        XCTAssertEqual(object["v"] as? Int, 1)
        XCTAssertEqual(object["ts"] as? Int, timestamp)
        XCTAssertEqual(Set(object.keys), ["v", "tok", "ts", "nonce", "ct", "tag"])
    }

    func testHexDecodingRejectsMalformedInput() {
        XCTAssertNil(Data(hexString: "abc"))
        XCTAssertNil(Data(hexString: "zz"))
        XCTAssertNil(Data(hexString: "é1a"))
        XCTAssertEqual(Data(hexString: "00Ff")?.hexString, "00ff")
    }
}
