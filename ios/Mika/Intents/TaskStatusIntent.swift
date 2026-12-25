import AppIntents
import Foundation

/// Siri/快捷指令：读电脑当前任务与待批状态（纯文本，适合直接朗读）。
struct TaskStatusIntent: AppIntent {
    static var title: LocalizedStringResource = "电脑在干嘛"
    static var description = IntentDescription("读取电脑上 charlie 的任务与待批状态。")
    static var openAppWhenRun: Bool = false

    func perform() async throws -> some IntentResult & ProvidesDialog {
        do {
            let api = try ApiClient.fromStorage()
            let text = try await api.statusText()
            return .result(dialog: IntentDialog(stringLiteral: text))
        } catch {
            let message = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
            return .result(dialog: IntentDialog(stringLiteral: "查不到进度：\(message)"))
        }
    }
}
