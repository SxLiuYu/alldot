import AVFoundation
import Foundation

/// Reads charlie replies aloud.
///
/// When the bridge offers MP3 speech it plays that with `AVAudioPlayer`; otherwise, or when
/// playback can’t start, it falls back to `AVSpeechSynthesizer` in Mandarin.
///
/// The audio session is owned by `MicCapture` (`.playAndRecord` with `.mixWithOthers` and
/// `.defaultToSpeaker`) and stays active while a session runs, so this type never changes
/// the category; playback rides on the existing session.
@MainActor
final class SpeechSpeaker: NSObject {
    private var player: AVAudioPlayer?
    private var synthesizer: AVSpeechSynthesizer?
    private var utterance: AVSpeechUtterance?

    /// True while audio is actually coming out of the speaker.
    private(set) var isSpeaking = false

    /// Utterances that arrive right after playback ends are the tail of our own voice.
    private var echoGuardUntil = Date.distantPast

    /// True while speaking and for a short moment after, to keep the microphone from treating
    /// our own reply as a new command.
    var isEchoWindow: Bool {
        isSpeaking || Date.now < echoGuardUntil
    }

    /// Speaks `text`, preferring the bridge’s MP3 voice and degrading to on-device Mandarin.
    /// Cancelling the calling task (or calling `stop()`) silences playback.
    func speak(_ text: String, using client: CharlieClient?) async {
        stop()
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        if let client {
            let audio = await client.speech(text: trimmed)
            guard !Task.isCancelled else { return }
            if let audio, play(audio) { return }
        }
        guard !Task.isCancelled else { return }
        say(trimmed)
    }

    /// Waits until playback stops, or until the calling task is cancelled.
    func waitUntilFinished() async {
        while isSpeaking && !Task.isCancelled {
            try? await Task.sleep(nanoseconds: 100_000_000)
        }
    }

    /// Stops whatever is playing and forgets it.
    func stop() {
        let wasSpeaking = isSpeaking
        player?.delegate = nil
        player?.stop()
        player = nil
        synthesizer?.delegate = nil
        synthesizer?.stopSpeaking(at: .immediate)
        synthesizer = nil
        utterance = nil
        isSpeaking = false
        if wasSpeaking { markEchoWindow() }
    }

    // MARK: - Playback

    private func play(_ data: Data) -> Bool {
        do {
            let player = try AVAudioPlayer(data: data)
            player.delegate = self
            player.prepareToPlay()
            guard player.play() else { return false }
            self.player = player
            isSpeaking = true
            return true
        } catch {
            return false
        }
    }

    private func say(_ text: String) {
        let synthesizer = AVSpeechSynthesizer()
        synthesizer.delegate = self
        let utterance = AVSpeechUtterance(string: text)
        utterance.voice = AVSpeechSynthesisVoice(language: "zh-CN")
        utterance.rate = AVSpeechUtteranceDefaultSpeechRate
        self.synthesizer = synthesizer
        self.utterance = utterance
        isSpeaking = true
        synthesizer.speak(utterance)
    }

    private func finish(_ source: AnyObject?) {
        if let source, player !== source, synthesizer !== source { return }
        player?.delegate = nil
        player = nil
        synthesizer?.delegate = nil
        synthesizer = nil
        utterance = nil
        if isSpeaking {
            isSpeaking = false
            markEchoWindow()
        }
    }

    private func markEchoWindow() {
        echoGuardUntil = Date.now.addingTimeInterval(1.0)
    }
}

extension SpeechSpeaker: AVAudioPlayerDelegate, AVSpeechSynthesizerDelegate {
    nonisolated func audioPlayerDidFinishPlaying(_ player: AVAudioPlayer, successfully flag: Bool) {
        Task { @MainActor [weak self] in
            self?.finish(player)
        }
    }

    nonisolated func audioPlayerDecodeErrorDidOccur(_ player: AVAudioPlayer, error: Error?) {
        Task { @MainActor [weak self] in
            self?.finish(player)
        }
    }

    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
        Task { @MainActor [weak self] in
            self?.finish(synthesizer)
        }
    }

    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance) {
        Task { @MainActor [weak self] in
            self?.finish(synthesizer)
        }
    }
}
