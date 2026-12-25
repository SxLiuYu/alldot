import AppIntents
import Foundation

/// Siri/快捷指令：派一件要动手的事给电脑，立即返回任务号（不等待执行完）。
struct DispatchTaskIntent: AppIntent {
    static var title: LocalizedStringResource = "给电脑派活"
    static var description = IntentDescription("把一件要动手的事交给电脑上的 charlie，立即返回任务号。")
    static var openAppWhenRun: Bool = false

    @Parameter(title: "任务内容", description: "要电脑去做的事，一句话说清")
    var text: String

    func perform() async throws -> some IntentResult & ProvidesDialog {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            return .result(dialog: IntentDialog(stringLiteral: "没有听到任务内容"))
        }
        do {
            let api = try ApiClient.fromStorage()
            let response = try await api.sendMessage(text: trimmed, channel: "ios-shortcut")
            if let taskID = response.taskId, !taskID.isEmpty {
                return .result(dialog: IntentDialog(stringLiteral: "收到，办完告诉你（任务号 \(taskID)）"))
            }
            return .result(dialog: IntentDialog(stringLiteral: response.displayText))
        } catch {
            let message = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
            return .result(dialog: IntentDialog(stringLiteral: "没派出去：\(message)"))
        }
    }
}
