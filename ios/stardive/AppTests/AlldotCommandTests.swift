import XCTest
@testable import Stardive

final class AlldotCommandTests: XCTestCase {
    func testChineseTriggers() {
        XCTAssertEqual(AlldotCommand.parse("问言出 今天天气怎么样"), "今天天气怎么样")
        XCTAssertEqual(AlldotCommand.parse("让言出：帮我记一下 明天开会"), "帮我记一下 明天开会")
        XCTAssertEqual(AlldotCommand.parse("叫言出，订明天的会议室"), "订明天的会议室")
        XCTAssertEqual(AlldotCommand.parse("找言出  查一下快递"), "查一下快递")
        XCTAssertEqual(AlldotCommand.parse("跟言出说 我到家了"), "我到家了")
        XCTAssertEqual(AlldotCommand.parse("对言出说: 提醒我吃药"), "提醒我吃药")
        XCTAssertEqual(AlldotCommand.parse("言出，现在几点"), "现在几点")
        XCTAssertEqual(AlldotCommand.parse("  问言出  \n 你好  "), "你好")
    }

    func testEnglishTriggerIsCaseInsensitive() {
        XCTAssertEqual(AlldotCommand.parse("alldot what's the weather"), "what's the weather")
        XCTAssertEqual(AlldotCommand.parse("Alldot: summarize today"), "summarize today")
        XCTAssertEqual(AlldotCommand.parse("ALLDOT, ping"), "ping")
    }

    func testHomophoneTriggers() {
        XCTAssertEqual(AlldotCommand.parse("问演出 今天天气怎么样"), "今天天气怎么样")
        XCTAssertEqual(AlldotCommand.parse("演出，现在几点"), "现在几点")
        XCTAssertEqual(AlldotCommand.parse("让言初：记一下"), "记一下")
        XCTAssertEqual(AlldotCommand.parse("问言初 今天天气怎么样"), "今天天气怎么样")
    }

    func testIsAddressedIgnoresRemainder() {
        XCTAssertTrue(AlldotCommand.isAddressed("问言出"))
        XCTAssertTrue(AlldotCommand.isAddressed("问演出"))
        XCTAssertTrue(AlldotCommand.isAddressed("  ALLDOT"))
        XCTAssertFalse(AlldotCommand.isAddressed("打开微信"))
        XCTAssertFalse(AlldotCommand.isAddressed("帮我问一下明天天气"))
        XCTAssertFalse(AlldotCommand.isAddressed(""))
    }

    func testEmptyRemainderIsNotACommand() {
        XCTAssertNil(AlldotCommand.parse("言出"))
        XCTAssertNil(AlldotCommand.parse("问言出  "))
        XCTAssertNil(AlldotCommand.parse("问言出："))
        XCTAssertNil(AlldotCommand.parse("alldot"))
        XCTAssertNil(AlldotCommand.parse("alldot："))
    }

    func testOtherSpeechIsLeftAlone() {
        XCTAssertNil(AlldotCommand.parse(""))
        XCTAssertNil(AlldotCommand.parse("   "))
        XCTAssertNil(AlldotCommand.parse("打开微信"))
        XCTAssertNil(AlldotCommand.parse("帮我问一下明天天气"))
        XCTAssertNil(AlldotCommand.parse("跟言出说"))
    }

    func testTokenInputParsing() {
        XCTAssertEqual(try AlldotSettings.parseTokenInput("  abc123  "), "abc123")
        XCTAssertEqual(try AlldotSettings.parseTokenInput("https://relay.sxliuyu.bond/dot?token=abc123"), "abc123")
        XCTAssertEqual(try AlldotSettings.parseTokenInput("http://host/dot/invite?foo=1&token=xyz"), "xyz")
        XCTAssertThrowsError(try AlldotSettings.parseTokenInput("https://relay.sxliuyu.bond/dot"))
        XCTAssertThrowsError(try AlldotSettings.parseTokenInput("https://relay.sxliuyu.bond/dot?token="))
        XCTAssertThrowsError(try AlldotSettings.parseTokenInput("   "))
    }

    func testNormalizedBaseURL() {
        XCTAssertEqual(AlldotSettings.normalizedBaseURL(" https://relay.sxliuyu.bond/dot/ "), "https://relay.sxliuyu.bond/dot")
        XCTAssertEqual(AlldotSettings.normalizedBaseURL("http://192.168.1.2:8787/dot"), "http://192.168.1.2:8787/dot")
        XCTAssertNil(AlldotSettings.normalizedBaseURL(""))
        XCTAssertNil(AlldotSettings.normalizedBaseURL("relay.sxliuyu.bond/dot"))
        XCTAssertNil(AlldotSettings.normalizedBaseURL("ftp://relay.sxliuyu.bond/dot"))
    }
}
