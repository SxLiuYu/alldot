import AppIntents
import Foundation

/// Siri/快捷指令：问言出一句话，返回电脑的答复文本。
struct AskCharlieIntent: AppIntent {
    static var title: LocalizedStringResource = "问言出"
    static var description = IntentDescription("把问题发给电脑上的 charlie，返回答复文本。")
    static var openAppWhenRun: Bool = false

    @Parameter(title: "问题", description: "要问 charlie 的话")
    var text: String

    func perform() async throws -> some IntentResult & ProvidesDialog {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            return .result(dialog: IntentDialog(stringLiteral: "没有听到问题"))
        }
        do {
            let api = try ApiClient.fromStorage()
            let response = try await api.sendMessage(text: trimmed, channel: "ios-shortcut")
            return .result(dialog: IntentDialog(stringLiteral: response.displayText))
        } catch {
            let message = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
            return .result(dialog: IntentDialog(stringLiteral: "没连上电脑：\(message)"))
        }
    }
}
