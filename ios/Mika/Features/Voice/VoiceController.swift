import AVFoundation
import Combine
import Foundation
import Speech

/// 前台、用户触发的语音输入。无后台常驻监听、无自定义唤醒词。
/// 两种模式：系统听写（zh-CN）与录音上传（m4a → /api/voice/transcript）。
@MainActor
final class VoiceController: NSObject, ObservableObject {
    enum Mode: Hashable {
        case dictation
        case recording
    }

    @Published var isListening = false
    @Published var statusText = "未开始"
    @Published var errorText: String?
    @Published var recognizedText = ""

    private let recognizer = SFSpeechRecognizer(locale: Locale(identifier: "zh-CN"))
    private let audioEngine = AVAudioEngine()
    private var recognitionRequest: SFSpeechAudioBufferRecognitionRequest?
    private var recognitionTask: SFSpeechRecognitionTask?
    private var audioRecorder: AVAudioRecorder?
    private var recordedURL: URL?
    private var mode: Mode = .dictation
    private var onFinalText: ((String?) -> Void)?
    private var onRecordingFinished: ((URL) -> Void)?
    private var timeoutWork: DispatchWorkItem?
    private var finalFallbackWork: DispatchWorkItem?

    private func requestMicPermission() async -> Bool {
        let granted = await withCheckedContinuation { (continuation: CheckedContinuation<Bool, Never>) in
            AVAudioSession.sharedInstance().requestRecordPermission { allowed in
                continuation.resume(returning: allowed)
            }
        }
        if !granted {
            errorText = "未授权麦克风，请在「设置 → 隐私与安全性 → 麦克风」中允许言出"
        }
        return granted
    }

    private func requestSpeechPermission() async -> Bool {
        let status = await withCheckedContinuation { (continuation: CheckedContinuation<SFSpeechRecognizerAuthorizationStatus, Never>) in
            SFSpeechRecognizer.requestAuthorization { authStatus in
                continuation.resume(returning: authStatus)
            }
        }
        if status != .authorized {
            errorText = "未授权语音识别，请在「设置 → 隐私与安全性 → 语音识别」中允许言出"
        }
        return status == .authorized
    }

    // MARK: - 系统听写（SFSpeechRecognizer + AVAudioEngine）

    func startDictation(maxSeconds: Int = 30, onFinal: @escaping (String?) -> Void) async {
        resetState()
        mode = .dictation
        onFinalText = onFinal

        guard await requestMicPermission(), await requestSpeechPermission() else {
            isListening = false
            onFinal(nil)
            return
        }
        guard let recognizer, recognizer.isAvailable else {
            errorText = "系统语音识别不可用（zh-CN），请改用「录音上传」"
            isListening = false
            onFinal(nil)
            return
        }

        do {
            let session = AVAudioSession.sharedInstance()
            try session.setCategory(.record, mode: .default)
            try session.setActive(true)

            let request = SFSpeechAudioBufferRecognitionRequest()
            request.shouldReportPartialResults = true
            recognitionRequest = request

            let inputNode = audioEngine.inputNode
            let format = inputNode.outputFormat(forBus: 0)
            inputNode.removeTap(onBus: 0)
            // 捕获局部 request，避免在音频线程闭包里访问 @MainActor 隔离属性。
            inputNode.installTap(onBus: 0, bufferSize: 1024, format: format) { buffer, _ in
                request.append(buffer)
            }
            audioEngine.prepare()
            try audioEngine.start()

            recognitionTask = recognizer.recognitionTask(with: request) { [weak self] result, error in
                Task { @MainActor [weak self] in
                    guard let self else { return }
                    if let result {
                        self.recognizedText = result.bestTranscription.formattedString
                        if result.isFinal {
                            self.finishListening(text: self.recognizedText)
                        }
                    } else if let error {
                        self.errorText = "语音识别失败：\(error.localizedDescription)"
                        self.finishListening(text: nil)
                    }
                }
            }

            isListening = true
            statusText = "正在听…（最多 \(maxSeconds) 秒）"
            scheduleTimeout(seconds: maxSeconds)
        } catch {
            errorText = "无法启动语音输入：\(error.localizedDescription)"
            cleanupAudio()
            isListening = false
            onFinal(nil)
        }
    }

    /// 结束录音并等待系统给出最终结果；若 1.2 秒后无回调则用已有文本收尾。
    func stop() {
        guard isListening else { return }
        timeoutWork?.cancel()
        timeoutWork = nil

        switch mode {
        case .dictation:
            audioEngine.stop()
            audioEngine.inputNode.removeTap(onBus: 0)
            recognitionRequest?.endAudio()
            statusText = "正在整理…"
            let fallback = DispatchWorkItem { [weak self] in
                Task { @MainActor [weak self] in
                    self?.finishListening(text: self?.recognizedText)
                }
            }
            finalFallbackWork = fallback
            DispatchQueue.main.asyncAfter(deadline: .now() + 1.2, execute: fallback)
        case .recording:
            finishRecording()
        }
    }

    func cancel() {
        timeoutWork?.cancel()
        finalFallbackWork?.cancel()
        recognitionTask?.cancel()
        audioRecorder?.stop()
        audioRecorder = nil
        discardRecordingFile()
        onFinalText = nil
        cleanupAudio()
        isListening = false
        statusText = "已取消"
        errorText = nil
        recognizedText = ""
    }

    // MARK: - 录音上传（AVAudioRecorder → m4a）

    /// 录音结束（手动停止或超时）后通过 onFinished 交出 m4a 文件，由调用方提交转写。
    func startRecording(maxSeconds: Int = 30, onFinished: @escaping (URL) -> Void) async -> Bool {
        resetState()
        mode = .recording
        onRecordingFinished = onFinished
        guard await requestMicPermission() else {
            failRecording("未授权麦克风，录音未启动")
            return false
        }
        let limits = min(max(5, maxSeconds), 58)
        do {
            let session = AVAudioSession.sharedInstance()
            try session.setCategory(.record, mode: .default)
            try session.setActive(true)

            let dir = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
            let url = dir.appendingPathComponent("mika-voice.m4a")
            try? FileManager.default.removeItem(at: url)
            recordedURL = url

            let settings: [String: Any] = [
                AVFormatIDKey: Int(kAudioFormatMPEG4AAC),
                AVSampleRateKey: 44100,
                AVNumberOfChannelsKey: 1,
                AVEncoderAudioQualityKey: AVAudioQuality.medium.rawValue
            ]
            let recorder = try AVAudioRecorder(url: url, settings: settings)
            audioRecorder = recorder
            guard recorder.record() else {
                failRecording("录音启动失败")
                return false
            }
            isListening = true
            statusText = "正在录音…（最多 \(limits) 秒）"
            scheduleTimeout(seconds: limits)
            return true
        } catch {
            failRecording("无法启动录音：\(error.localizedDescription)")
            return false
        }
    }

    /// 手动停止与超时共用的唯一收尾路径：停录音、失效定时器、交出文件，回调只触发一次。
    private func finishRecording() {
        guard isListening, mode == .recording else { return }
        isListening = false
        timeoutWork?.cancel()
        timeoutWork = nil
        finalFallbackWork?.cancel()
        finalFallbackWork = nil
        audioRecorder?.stop()
        audioRecorder = nil
        try? AVAudioSession.sharedInstance().setActive(false)

        let url = recordedURL
        let callback = onRecordingFinished
        recordedURL = nil
        onRecordingFinished = nil
        guard let url, let callback, FileManager.default.fileExists(atPath: url.path) else {
            if let url {
                try? FileManager.default.removeItem(at: url)
            }
            statusText = "录音失败"
            errorText = "录音未生成音频文件"
            return
        }
        statusText = "录音已结束，正在转写…"
        callback(url)
    }

    /// 启动失败时清理临时文件并复位录音状态。
    private func failRecording(_ message: String) {
        timeoutWork?.cancel()
        timeoutWork = nil
        audioRecorder?.stop()
        audioRecorder = nil
        discardRecordingFile()
        try? AVAudioSession.sharedInstance().setActive(false)
        isListening = false
        statusText = "未开始"
        errorText = message
    }

    private func discardRecordingFile() {
        if let url = recordedURL {
            try? FileManager.default.removeItem(at: url)
            recordedURL = nil
        }
        onRecordingFinished = nil
    }

    // MARK: - 内部

    private func resetState() {
        cancel()
    }

    private func scheduleTimeout(seconds: Int) {
        timeoutWork?.cancel()
        let work = DispatchWorkItem { [weak self] in
            Task { @MainActor [weak self] in
                guard let self, self.isListening else { return }
                self.stop()
            }
        }
        timeoutWork = work
        DispatchQueue.main.asyncAfter(deadline: .now() + .seconds(seconds), execute: work)
    }

    private func finishListening(text: String?) {
        guard isListening else { return }
        isListening = false
        statusText = "已停止"
        timeoutWork?.cancel()
        finalFallbackWork?.cancel()
        timeoutWork = nil
        finalFallbackWork = nil
        let callback = onFinalText
        onFinalText = nil
        cleanupAudio()
        callback?(text)
    }

    private func cleanupAudio() {
        if audioEngine.isRunning {
            audioEngine.stop()
            audioEngine.inputNode.removeTap(onBus: 0)
        }
        recognitionRequest = nil
        recognitionTask = nil
        try? AVAudioSession.sharedInstance().setActive(false)
    }
}
