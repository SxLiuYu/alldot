import XCTest
@testable import ActionModels

final class ServerSentEventDecoderTests: XCTestCase {
    private func payloads(_ text: String) -> [String] {
        var decoder = ServerSentEventDecoder()
        return Array(text.utf8).compactMap { decoder.push($0) }
    }

    func testDataLinesAreThePayloads() {
        XCTAssertEqual(payloads("data: {\"a\":1}\n\ndata: [DONE]\n\n"), [#"{"a":1}"#, "[DONE]"])
    }

    func testLineEndingsCRLFAndCR() {
        XCTAssertEqual(payloads("data: one\r\n\r\ndata: two\r\rdata: three\n"), ["one", "two", "three"])
    }

    func testCommentsBlankLinesAndOtherFieldsAreSkipped() {
        XCTAssertEqual(payloads(": ping\n\nevent: message\nid: 4\nretry: 100\ndata: x\n\n"), ["x"])
    }

    func testOnlyOneSpaceAfterTheColonIsRemoved() {
        XCTAssertEqual(payloads("data:x\ndata:  y\n"), ["x", " y"])
    }

    func testUnterminatedLastLineIsNotAPayload() {
        XCTAssertEqual(payloads("data: one\ndata: tai"), ["one"])
    }

    func testMultiByteCharactersSplitAcrossPushesArriveWhole() {
        XCTAssertEqual(payloads("data: “7 × 8”\n"), ["“7 × 8”"])
    }
}
