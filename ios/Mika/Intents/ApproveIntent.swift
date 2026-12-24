import AppIntents
import Foundation

enum ApprovalAnswer: String, AppEnum {
    case agree
    case reject

    static var typeDisplayRepresentation: TypeDisplayRepresentation = "审批答复"
    static var caseDisplayRepresentations: [ApprovalAnswer: DisplayRepresentation] = [
        .agree: "同意",
        .reject: "拒绝"
    ]
}

/// 答复一张待批卡。刻意不放进 AppShortcutsProvider 的 Siri 短语，
/// 避免语音误触发高风险操作；只在快捷指令里显式选用，答复值必须明确给出。
struct ApproveIntent: AppIntent {
    static var title: LocalizedStringResource = "答复审批"
    static var description = IntentDescription("对一张待批卡给出同意或拒绝。建议先在 App 内核对内容。")
    static var openAppWhenRun: Bool = false

    @Parameter(title: "批单号", description: "审批卡上的 id（apv_…）")
    var approvalId: String

    @Parameter(title: "答复")
    var answer: ApprovalAnswer

    func perform() async throws -> some IntentResult & ProvidesDialog {
        let id = approvalId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !id.isEmpty else {
            return .result(dialog: IntentDialog(stringLiteral: "缺少批单号"))
        }
        do {
            let api = try ApiClient.fromStorage()
            let ok = try await api.answerApproval(id: id, answer: answer.rawValue)
            return .result(dialog: IntentDialog(stringLiteral: ok ? "已提交：\(answer.rawValue)" : "提交失败，请到 App 内重试"))
        } catch {
            let message = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
            return .result(dialog: IntentDialog(stringLiteral: "没提交成功：\(message)"))
        }
    }
}
