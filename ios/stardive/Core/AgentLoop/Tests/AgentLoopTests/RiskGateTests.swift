import XCTest
import StardiveProtocol
@testable import AgentLoop

final class RiskGateTests: XCTestCase {
    private func risk(ofTapping kind: String, _ label: String, identifier: String = "") -> String? {
        let screen = Screens.screen(app: "app", Screens.column([(kind, label, identifier)]))
        return RiskGate.risk(of: .tap(element: 1), in: screen)
    }

    func testControlsThatSendPostPayBuyOrDeleteAreRisky() {
        for label in ["Send", "Send Message", "Post", "Reply", "Tweet", "Pay", "Pay Now", "Buy", "Buy for $4.99", "Purchase",
                      "Place Order", "Order now", "Subscribe", "Confirm", "Delete", "Delete Conversation", "Remove", "Erase",
                      "Trash", "Move to Trash", "Submit", "Transfer", "Publish", "Checkout"] {
            XCTAssertEqual(risk(ofTapping: "Button", label), "Tap \(label)", label)
        }
    }

    func testTheIdentifierIsCheckedWhenTheLabelSaysNothing() {
        XCTAssertEqual(risk(ofTapping: "Button", "", identifier: "sendButton"), "Tap sendButton")
        XCTAssertEqual(risk(ofTapping: "Button", "Arrow", identifier: "compose.send-message"), "Tap Arrow")
    }

    func testOrdinaryControlsAreNotRisky() {
        for label in ["Back", "Maps", "Search", "Posts", "Payments", "Order history", "Sender", "Cancel", "Done", "Compose"] {
            XCTAssertNil(risk(ofTapping: "Button", label), label)
        }
    }

    func testKeysTextFieldsAndSwitchesAreNeverRisky() {
        XCTAssertNil(risk(ofTapping: "Key", "Delete", identifier: "Delete"))
        XCTAssertNil(risk(ofTapping: "Key", "delete"))
        XCTAssertNil(risk(ofTapping: "TextField", "Reply"))
        XCTAssertNil(risk(ofTapping: "TextView", "Post your reply"))
        XCTAssertNil(risk(ofTapping: "Switch", "Send Read Receipts"))
    }

    func testALongLabelIsContentNotAControlName() {
        XCTAssertNil(risk(ofTapping: "Cell", "Ana Diaz, Lunch on Friday, Please confirm you can still make it and I will send the address"))
        XCTAssertNotNil(risk(ofTapping: "Cell", "Ana Diaz, Lunch on Friday, Please confirm you can still make it", identifier: "deleteRow"))
    }

    func testACoordinateTapIsJudgedByTheElementUnderIt() {
        let screen = Screens.compose
        let send = screen.elements[1]
        XCTAssertEqual(RiskGate.risk(of: .tapPoint(x: send.centerX, y: send.centerY), in: screen), "Tap Send")
        XCTAssertNil(RiskGate.risk(of: .tapPoint(x: 5, y: 5), in: screen))
        XCTAssertNil(RiskGate.risk(of: Screens.equalsKey, in: Screens.calculator))
    }

    func testATapOnTextInsideARiskyControlIsRisky() {
        // A Pay button whose price is listed as text of its own, and a harmless button beside it.
        let screen = Screens.screen(app: "app", [
            ScreenElement(index: 1, kind: "Button", label: "Pay", x: 20, y: 800, width: 400, height: 60),
            ScreenElement(index: 2, kind: "StaticText", label: "$20.00", x: 180, y: 815, width: 80, height: 30),
            ScreenElement(index: 3, kind: "Button", label: "Back", x: 20, y: 100, width: 80, height: 44),
            ScreenElement(index: 4, kind: "StaticText", label: "Back", x: 30, y: 110, width: 60, height: 24),
        ])
        XCTAssertEqual(RiskGate.risk(of: .tap(element: 2), in: screen), "Tap Pay")
        XCTAssertEqual(RiskGate.risk(of: .tapPoint(x: 220, y: 830), in: screen), "Tap Pay")
        XCTAssertNil(RiskGate.risk(of: .tap(element: 4), in: screen))
        XCTAssertNil(RiskGate.risk(of: .tapPoint(x: 60, y: 122), in: screen))
    }

    func testAKeyInsideARiskyLookingContainerIsNotRisky() {
        let screen = Screens.screen(app: "app", [
            ScreenElement(index: 1, kind: "Cell", label: "Delete", x: 0, y: 600, width: 440, height: 300),
            ScreenElement(index: 2, kind: "Key", label: "7", x: 16, y: 678, width: 96, height: 48),
        ])
        XCTAssertNil(RiskGate.risk(of: .tap(element: 2), in: screen))
        XCTAssertNil(RiskGate.risk(of: .tapPoint(x: 60, y: 700), in: screen))
    }

    func testAMessageFieldHoldingALongDraftStillMakesEnterRisky() {
        // The phone client folds a field's contents into its label: "Message (<draft>)".
        let draft = Screens.screen(app: "app", Screens.column([
            ("TextField", "Message (hey are you free tonight for dinner at eight)", ""), ("Button", "Back", ""),
        ]))
        XCTAssertNotNil(RiskGate.risk(of: .enter, in: draft))
    }

    func testEnterIsRiskyWhereReturnCommits() {
        XCTAssertEqual(RiskGate.risk(of: .enter, in: Screens.compose), "Send with the Return key")

        let commentBox = Screens.screen(app: "app", Screens.column([("TextView", "Add a comment", ""), ("Button", "Back", "")]))
        XCTAssertNotNil(RiskGate.risk(of: .enter, in: commentBox))

        let keyboardSendKey = Screens.screen(app: "app", Screens.column([("TextField", "Aa", ""), ("Button", "send", "Return")]))
        XCTAssertNotNil(RiskGate.risk(of: .enter, in: keyboardSendKey))

        let checkout = Screens.screen(app: "app", Screens.column([("TextField", "Card number", ""), ("Button", "Pay $20.00", "")]))
        XCTAssertNotNil(RiskGate.risk(of: .enter, in: checkout))
    }

    func testEnterIsNotRiskyInASearch() {
        XCTAssertNil(RiskGate.risk(of: .enter, in: Screens.search))
        XCTAssertNil(RiskGate.risk(of: .enter, in: Screens.maps))
        let mailList = Screens.screen(app: "app", Screens.column([("SearchField", "Search", ""), ("Button", "Trash", ""), ("Button", "Compose", "")]))
        XCTAssertNil(RiskGate.risk(of: .enter, in: mailList))
    }

    func testOnlyTapsAndEnterAreGated() {
        for action in [Action.type(text: "delete everything"), .swipe(.left), .home, .open(app: "Trash"), .wait(seconds: 1)] {
            XCTAssertNil(RiskGate.risk(of: action, in: Screens.compose))
        }
    }

    func testWordsSplitAtPunctuationAndCamelCase() {
        XCTAssertEqual(RiskGate.words(in: "sendButton"), ["send", "button"])
        XCTAssertEqual(RiskGate.words(in: "com.app.Place-Order_2"), ["com", "app", "place", "order", "2"])
        XCTAssertEqual(RiskGate.words(in: "Buy for $4.99"), ["buy", "for", "4", "99"])
    }

    func testChineseControlsThatSendPayOrDeleteAreRisky() {
        for label in ["发送", "发送消息", "确认发送", "支付", "立即支付", "确认支付", "付款", "购买", "立即购买",
                      "下单", "提交订单", "转账", "删除", "删除聊天", "清空", "移除", "注销", "提交", "发布"] {
            XCTAssertNotNil(risk(ofTapping: "Button", label), label)
        }
        XCTAssertNotNil(risk(ofTapping: "Cell", "删除聊天记录", identifier: "deleteButton"), "identifier 仍要命中")
    }

    func testChineseOrdinaryControlsAreNotRisky() {
        for label in ["取消", "返回", "完成", "搜索", "设置", "微信", "语音输入", "打开", "收起键盘"] {
            XCTAssertNil(risk(ofTapping: "Button", label), label)
        }
    }

    func testLongChinesePreviewIsContentNotAControl() {
        let preview = "张三：明天把那份要发送给客户的合同再确认一下，特别是付款方式和删除旧附件的事情。"
        XCTAssertNil(risk(ofTapping: "Cell", preview))
        XCTAssertNotNil(risk(ofTapping: "Cell", preview, identifier: "deleteRow"))
    }

    func testLongEnglishControlNamesAreStillRisky() {
        XCTAssertNotNil(risk(ofTapping: "Button", "Delete this conversation permanently"))
        XCTAssertNotNil(risk(ofTapping: "Button", "Confirm this payment immediately"))
    }

    func testChineseMessagingFieldMakesEnterRisky() {
        let wechat = Screens.screen(app: "com.tencent.xin", [
            ScreenElement(index: 1, kind: "TextField", label: "消息", x: 20, y: 700, width: 300, height: 44),
            ScreenElement(index: 2, kind: "Button", label: "发送", x: 330, y: 700, width: 60, height: 44),
        ])
        XCTAssertNotNil(RiskGate.risk(of: .enter, in: wechat))
        let search = Screens.screen(app: "com.tencent.xin", [
            ScreenElement(index: 1, kind: "SearchField", label: "搜索", x: 20, y: 60, width: 340, height: 44),
        ])
        XCTAssertNil(RiskGate.risk(of: .enter, in: search))
    }
}
