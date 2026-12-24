import SwiftUI

struct ChatView: View {
    @EnvironmentObject var model: AppModel
    @StateObject private var vm = ChatViewModel()
    @StateObject private var voice = VoiceController()
    @State private var voiceMode: VoiceController.Mode = .dictation
    @State private var showingVoice = false

    var body: some View {
        NavigationStack {
            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 12) {
                        ForEach(vm.messages) { message in
                            bubble(message)
                                .id(message.id)
                        }
                    }
                    .padding(.horizontal)
                    .padding(.top, 12)
                }
                .onChange(of: vm.messages.count) { _, _ in
                    if let last = vm.messages.last {
                        withAnimation {
                            proxy.scrollTo(last.id, anchor: .bottom)
                        }
                    }
                }
            }
            .safeAreaInset(edge: .bottom) {
                inputBar
            }
            .navigationTitle("言出")
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button {
                        Task { await model.checkConnection() }
                    } label: {
                        Image(systemName: "arrow.clockwise")
                    }
                }
            }
            .alert("出错了", isPresented: Binding(
                get: { vm.errorText != nil },
                set: { if !$0 { vm.errorText = nil } }
            )) {
                Button("好", role: .cancel) {}
            } message: {
                Text(vm.errorText ?? "")
            }
            .task {
                await model.checkConnection()
                await vm.refreshVoiceStatus()
            }
            .onChange(of: model.composeText) { _, newValue in
                if !newValue.isEmpty {
                    vm.draft = newValue
                    model.composeText = ""
                    model.selectedTab = 0
                }
            }
        }
    }

    @ViewBuilder
    private func bubble(_ message: ChatMessage) -> some View {
        HStack {
            if message.role == .user {
                Spacer(minLength: 60)
            }
            VStack(alignment: message.role == .user ? .trailing : .leading, spacing: 4) {
                Text(message.text)
                    .textSelection(.enabled)
                    .padding(10)
                    .background(bubbleBackground(message.role), in: RoundedRectangle(cornerRadius: 12))
                if message.role == .assistant {
                    Button {
                        Task { await vm.speak(message.text) }
                    } label: {
                        Label("朗读", systemImage: "speaker.wave.2")
                            .font(.caption)
                    }
                }
            }
            if message.role != .user {
                Spacer(minLength: 60)
            }
        }
    }

    private func bubbleBackground(_ role: ChatMessage.Role) -> Color {
        switch role {
        case .user:
            return Color.accentColor.opacity(0.25)
        case .assistant:
            return Color.secondary.opacity(0.15)
        case .system:
            return Color.secondary.opacity(0.08)
        }
    }

    private var inputBar: some View {
        VStack(spacing: 8) {
            if vm.isSending {
                ProgressView("正在等电脑回复…")
                    .font(.caption)
            }
            HStack(spacing: 8) {
                Button {
                    showingVoice = true
                } label: {
                    Image(systemName: "mic.circle.fill")
                        .font(.system(size: 28))
                }
                TextField("问言出，或让它去办事…", text: $vm.draft, axis: .vertical)
                    .textFieldStyle(.roundedBorder)
                    .lineLimit(1...4)
                    .submitLabel(.send)
                    .onSubmit {
                        Task { await vm.send(text: vm.draft) }
                    }
                Button("发送") {
                    Task { await vm.send(text: vm.draft) }
                }
                .buttonStyle(.borderedProminent)
                .disabled(vm.draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || vm.isSending)
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(.regularMaterial)
        .sheet(isPresented: $showingVoice) {
            voiceSheet
        }
    }

    private var voiceSheet: some View {
        NavigationStack {
            VStack(spacing: 16) {
                Text(voice.statusText)
                    .font(.subheadline)
                if let err = voice.errorText {
                    Text(err)
                        .font(.caption)
                        .foregroundStyle(.red)
                        .multilineTextAlignment(.center)
                }
                Picker("输入方式", selection: $voiceMode) {
                    Text("系统听写").tag(VoiceController.Mode.dictation)
                    Text("录音上传").tag(VoiceController.Mode.recording)
                }
                .pickerStyle(.segmented)

                Button {
                    Task { await toggleVoice() }
                } label: {
                    Label(
                        voice.isListening ? "停止" : "开始说话",
                        systemImage: voice.isListening ? "stop.circle.fill" : "mic.fill"
                    )
                    .font(.title2)
                }
                .buttonStyle(.borderedProminent)

                if voiceMode == .dictation && !voice.recognizedText.isEmpty {
                    Text(voice.recognizedText)
                        .padding()
                        .background(.thinMaterial, in: RoundedRectangle(cornerRadius: 10))
                        .multilineTextAlignment(.leading)
                }

                Text("仅在你点击时启用麦克风，不会后台常驻监听。")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            }
            .padding()
            .navigationTitle("语音输入")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button("关闭") {
                        voice.cancel()
                        showingVoice = false
                    }
                }
            }
            .onDisappear {
                voice.cancel()
            }
        }
    }

    private func toggleVoice() async {
        if voice.isListening {
            // 手动停止与超时都走 stop() → finishRecording() → onFinished 回调。
            voice.stop()
            return
        }
        switch voiceMode {
        case .dictation:
            await voice.startDictation(maxSeconds: 30) { text in
                Task { @MainActor in
                    if let text, !text.isEmpty {
                        vm.draft = text
                        showingVoice = false
                    }
                }
            }
        case .recording:
            _ = await voice.startRecording(maxSeconds: 30) { url in
                Task { @MainActor in
                    // 无论转写成功或失败，都删除缓存目录里的临时 m4a 并复位状态。
                    defer { try? FileManager.default.removeItem(at: url) }
                    showingVoice = false
                    await vm.submitRecording(fileURL: url)
                    if let error = vm.errorText {
                        voice.statusText = "录音转写失败"
                        voice.errorText = error
                    } else {
                        voice.statusText = "录音已提交"
                        voice.errorText = nil
                    }
                }
            }
        }
    }
}
