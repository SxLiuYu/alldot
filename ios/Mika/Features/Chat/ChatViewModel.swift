import Combine
import Foundation

@MainActor
final class ChatViewModel: ObservableObject {
    @Published var messages: [ChatMessage] = [
        ChatMessage(role: .system, text: "连接电脑上的 charlie：输入文字、点麦克风，或让它去办事。")
    ]
    @Published var draft = ""
    @Published var isSending = false
    @Published var errorText: String?
    @Published var voiceStatusText = "语音状态未检测"

    private let player = SpeechPlayer()

    func send(text: String) async {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, !isSending else { return }
        await performSend(text: trimmed)
    }

    private func performSend(text trimmed: String) async {
        draft = ""
        errorText = nil
        messages.append(ChatMessage(role: .user, text: trimmed))
        isSending = true
        defer { isSending = false }

        do {
            let api = try ApiClient.fromStorage()
            let response = try await api.sendMessage(text: trimmed)
            let answer = response.displayText
            messages.append(ChatMessage(role: .assistant, text: answer))
            if SettingsStore.autoSpeak {
                await player.speak(answer, api: api)
            }
        } catch {
            let message = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
            errorText = message
            messages.append(ChatMessage(role: .system, text: message))
        }
    }

    /// 录音文件上传到 /api/voice/transcript，转写成功后自动发送。
    func submitRecording(fileURL: URL) async {
        guard !isSending else { return }
        errorText = nil
        isSending = true
        defer { isSending = false }
        do {
            let data = try Data(contentsOf: fileURL)
            let api = try ApiClient.fromStorage()
            let transcript = try await api.transcribe(audio: data)
            isSending = false
            await performSend(text: transcript)
        } catch {
            let message = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
            errorText = "语音转写失败：\(message)"
        }
    }

    func speak(_ text: String) async {
        guard let api = try? ApiClient.fromStorage() else { return }
        await player.speak(text, api: api)
    }

    func refreshVoiceStatus() async {
        do {
            let api = try ApiClient.fromStorage()
            let status = try await api.voiceStatus()
            voiceStatusText = (status.enabled ?? false)
                ? "电脑语音已启用（ASR: \(status.asr ?? "-")，TTS: \(status.tts ?? "-")）"
                : "电脑语音未启用：\(status.reason ?? "可在电脑上开启")"
        } catch {
            voiceStatusText = "语音状态检测失败"
        }
    }
}
