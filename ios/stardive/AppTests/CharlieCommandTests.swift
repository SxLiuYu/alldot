import XCTest
@testable import Stardive

final class CharlieCommandTests: XCTestCase {
    func testChineseTriggers() {
        XCTAssertEqual(CharlieCommand.parse("问言出 今天天气怎么样"), "今天天气怎么样")
        XCTAssertEqual(CharlieCommand.parse("让言出：帮我记一下 明天开会"), "帮我记一下 明天开会")
        XCTAssertEqual(CharlieCommand.parse("叫言出，订明天的会议室"), "订明天的会议室")
        XCTAssertEqual(CharlieCommand.parse("找言出  查一下快递"), "查一下快递")
        XCTAssertEqual(CharlieCommand.parse("跟言出说 我到家了"), "我到家了")
        XCTAssertEqual(CharlieCommand.parse("对言出说: 提醒我吃药"), "提醒我吃药")
        XCTAssertEqual(CharlieCommand.parse("言出，现在几点"), "现在几点")
        XCTAssertEqual(CharlieCommand.parse("  问言出  \n 你好  "), "你好")
    }

    func testEnglishTriggerIsCaseInsensitive() {
        XCTAssertEqual(CharlieCommand.parse("charlie what's the weather"), "what's the weather")
        XCTAssertEqual(CharlieCommand.parse("Charlie: summarize today"), "summarize today")
        XCTAssertEqual(CharlieCommand.parse("CHARLIE, ping"), "ping")
    }

    func testHomophoneTriggers() {
        XCTAssertEqual(CharlieCommand.parse("问演出 今天天气怎么样"), "今天天气怎么样")
        XCTAssertEqual(CharlieCommand.parse("演出，现在几点"), "现在几点")
        XCTAssertEqual(CharlieCommand.parse("让言初：记一下"), "记一下")
        XCTAssertEqual(CharlieCommand.parse("问言初 今天天气怎么样"), "今天天气怎么样")
    }

    func testIsAddressedIgnoresRemainder() {
        XCTAssertTrue(CharlieCommand.isAddressed("问言出"))
        XCTAssertTrue(CharlieCommand.isAddressed("问演出"))
        XCTAssertTrue(CharlieCommand.isAddressed("  CHARLIE"))
        XCTAssertFalse(CharlieCommand.isAddressed("打开微信"))
        XCTAssertFalse(CharlieCommand.isAddressed("帮我问一下明天天气"))
        XCTAssertFalse(CharlieCommand.isAddressed(""))
    }

    func testEmptyRemainderIsNotACommand() {
        XCTAssertNil(CharlieCommand.parse("言出"))
        XCTAssertNil(CharlieCommand.parse("问言出  "))
        XCTAssertNil(CharlieCommand.parse("问言出："))
        XCTAssertNil(CharlieCommand.parse("charlie"))
        XCTAssertNil(CharlieCommand.parse("charlie："))
    }

    func testOtherSpeechIsLeftAlone() {
        XCTAssertNil(CharlieCommand.parse(""))
        XCTAssertNil(CharlieCommand.parse("   "))
        XCTAssertNil(CharlieCommand.parse("打开微信"))
        XCTAssertNil(CharlieCommand.parse("帮我问一下明天天气"))
        XCTAssertNil(CharlieCommand.parse("跟言出说"))
    }

    func testTokenInputParsing() {
        XCTAssertEqual(try CharlieSettings.parseTokenInput("  abc123  "), "abc123")
        XCTAssertEqual(try CharlieSettings.parseTokenInput("https://relay.sxliuyu.bond/dot?token=abc123"), "abc123")
        XCTAssertEqual(try CharlieSettings.parseTokenInput("http://host/dot/invite?foo=1&token=xyz"), "xyz")
        XCTAssertThrowsError(try CharlieSettings.parseTokenInput("https://relay.sxliuyu.bond/dot"))
        XCTAssertThrowsError(try CharlieSettings.parseTokenInput("https://relay.sxliuyu.bond/dot?token="))
        XCTAssertThrowsError(try CharlieSettings.parseTokenInput("   "))
    }

    func testNormalizedBaseURL() {
        XCTAssertEqual(CharlieSettings.normalizedBaseURL(" https://relay.sxliuyu.bond/dot/ "), "https://relay.sxliuyu.bond/dot")
        XCTAssertEqual(CharlieSettings.normalizedBaseURL("http://192.168.1.2:8787/dot"), "http://192.168.1.2:8787/dot")
        XCTAssertNil(CharlieSettings.normalizedBaseURL(""))
        XCTAssertNil(CharlieSettings.normalizedBaseURL("relay.sxliuyu.bond/dot"))
        XCTAssertNil(CharlieSettings.normalizedBaseURL("ftp://relay.sxliuyu.bond/dot"))
    }
}
