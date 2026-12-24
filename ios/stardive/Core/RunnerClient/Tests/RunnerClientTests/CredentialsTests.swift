import XCTest
@testable import RunnerClient

final class CredentialsTests: XCTestCase {
    /// A made-up key, not one any runner issued.
    let keyHex = "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f"

    func testDecodesARecordShapedLikeThePythonTokenStore() throws {
        // As `_remember_address` in ictrl_rpc.py writes it under "device:<id>" in ~/.ictrl/token.json.
        let record = """
        {
          "tok": "630dcd29",
          "key": "\(keyHex)",
          "client_name": "workstation",
          "expires": 1768392000,
          "device_id": "0123456789abcdef0123456789abcdef",
          "addresses": ["@127.0.0.1:8200"]
        }
        """
        let credentials = try JSONDecoder().decode(RunnerCredentials.self, from: Data(record.utf8))
        XCTAssertEqual(credentials.key, Data(hexString: keyHex))
        XCTAssertEqual(credentials.clientName, "workstation")
        XCTAssertEqual(credentials.tokenID, "630dcd29")
    }

    func testEncodingRoundTripsAsTheSameRecord() throws {
        let original = RunnerCredentials(key: Data(hexString: keyHex)!, clientName: "Stardive")
        let encoded = try JSONEncoder().encode(original)
        let object = try XCTUnwrap(JSONSerialization.jsonObject(with: encoded) as? [String: String])
        XCTAssertEqual(object, ["tok": "630dcd29", "key": keyHex, "client_name": "Stardive"])
        XCTAssertEqual(try JSONDecoder().decode(RunnerCredentials.self, from: encoded), original)
    }

    func testRejectsAKeyOfTheWrongLength() {
        let record = #"{"tok": "630dcd29", "key": "0001020304", "client_name": "x"}"#
        XCTAssertThrowsError(try JSONDecoder().decode(RunnerCredentials.self, from: Data(record.utf8)))
    }

    func testRejectsATokenThatDoesNotBelongToTheKey() {
        let record = #"{"tok": "deadbeef", "key": "\#(keyHex)", "client_name": "x"}"#
        XCTAssertThrowsError(try JSONDecoder().decode(RunnerCredentials.self, from: Data(record.utf8)))
    }
}
