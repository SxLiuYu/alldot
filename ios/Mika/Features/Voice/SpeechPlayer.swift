import AVFoundation
import Foundation

/// 回复朗读：优先电脑 /api/voice/speech MP3，失败回退本机 AVSpeechSynthesizer(zh-CN)。
/// 默认不自动朗读；由用户触发或显式开启自动朗读。
@MainActor
final class SpeechPlayer: NSObject {
    private var audioPlayer: AVAudioPlayer?
    private let synthesizer = AVSpeechSynthesizer()
    private var interruptionObserver: NSObjectProtocol?

    override init() {
        super.init()
        interruptionObserver = NotificationCenter.default.addObserver(
            forName: AVAudioSession.interruptionNotification,
            object: nil,
            queue: .main
        ) { [weak self] note in
            guard let raw = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
                  let type = AVAudioSession.InterruptionType(rawValue: raw) else { return }
            Task { @MainActor [weak self] in
                switch type {
                case .began:
                    self?.audioPlayer?.pause()
                case .ended:
                    self?.audioPlayer?.play()
                @unknown default:
                    break
                }
            }
        }
    }

    func speak(_ text: String, api: ApiClient) async {
        stop()
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }

        do {
            let mp3 = try await api.speech(text: trimmed)
            let session = AVAudioSession.sharedInstance()
            try session.setCategory(.playback, mode: .default)
            try session.setActive(true)
            let player = try AVAudioPlayer(data: mp3)
            audioPlayer = player
            player.play()
        } catch {
            let utterance = AVSpeechUtterance(string: trimmed)
            utterance.voice = AVSpeechSynthesisVoice(language: "zh-CN")
            utterance.rate = AVSpeechUtteranceDefaultSpeechRate
            synthesizer.speak(utterance)
        }
    }

    func stop() {
        audioPlayer?.stop()
        audioPlayer = nil
        synthesizer.stopSpeaking(at: .immediate)
    }
}
