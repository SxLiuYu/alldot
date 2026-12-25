import SwiftUI

struct SettingsView: View {
    @EnvironmentObject var model: AppModel
    @AppStorage("mika.autoSpeak") private var autoSpeak = false
    @AppStorage("mika.useShortcutEndpoint") private var useShortcutEndpoint = true
    @State private var baseURLInput = SettingsStore.baseURL
    @State private var tokenInput = ""
    @State private var message: String?
    @State private var errorText: String?
    @State private var saving = false

    var body: some View {
        NavigationStack {
            Form {
                Section("服务器") {
                    TextField(SettingsStore.defaultBaseURL, text: $baseURLInput)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .keyboardType(.URL)
                    Text("默认 \(SettingsStore.defaultBaseURL)。也可填电脑局域网地址（同一 Wi-Fi；公网隧道最稳）。")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                    LabeledContent("连接状态") {
                        Text(model.connection.label)
                            .foregroundStyle(statusColor)
                            .multilineTextAlignment(.trailing)
                    }
                    HStack {
                        Button("保存并测试") {
                            Task { await saveAndCheck() }
                        }
                        .disabled(saving)
                        Button("仅测试连接") {
                            Task { await model.checkConnection() }
                        }
                        .disabled(saving)
                        if saving {
                            ProgressView()
                        }
                    }
                }

                Section("桥 token") {
                    SecureField("粘贴桥 token", text: $tokenInput)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                    Text("也可粘贴专属链接（https://…/dot/chat?token=…）。链接必须带非空 token 参数，否则会提示错误、不会把整条链接存为令牌；App 只把 token 存进钥匙串，不写磁盘明文、不写日志。")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                    LabeledContent("已保存", value: model.hasToken ? "是（Keychain）" : "否")
                    HStack {
                        Button("保存令牌") {
                            Task { await saveToken() }
                        }
                        .disabled(tokenInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                        Button("清空令牌", role: .destructive) {
                            model.clearToken()
                            message = "已清空令牌"
                        }
                    }
                    if let message {
                        Text(message)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                }

                Section("语音与朗读") {
                    Toggle("自动朗读回复", isOn: $autoSpeak)
                    Toggle("优先使用 /api/shortcut/*（未上线时自动回退）", isOn: $useShortcutEndpoint)
                    Text("语音只在点击按钮时启用；没有后台常驻唤醒，也没有 APNs 推送。自动朗读受系统音频会话限制，失败会回退本机中文 TTS。")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }

                Section("能力边界") {
                    Text("""
                    • 只做电脑 charlie 的入口：聊天、派任务、查进度、审批、语音。
                    • iOS 不能跨 App 自动点击、不能后台常驻麦克风、不能读取其他 App。
                    • 本地 Agent2API/沙箱不能在本机运行；结果通知沿用电脑端飞书机器人。
                    """)
                    .font(.footnote)
                }

                Section("深链示例") {
                    Text("mika://voice?text=你好\nmika://task?text=整理今天的待办\nmika://status")
                        .font(.footnote.monospaced())
                        .textSelection(.enabled)
                }

                Section("关于") {
                    LabeledContent("版本", value: "0.1.0（源码草稿，未在 Mac 上编译验证）")
                    LabeledContent("Bundle ID", value: "com.suoshou.yide.ios")
                }
            }
            .navigationTitle("设置")
            .onAppear {
                baseURLInput = SettingsStore.baseURL
            }
            .alert("提示", isPresented: Binding(
                get: { errorText != nil },
                set: { if !$0 { errorText = nil } }
            )) {
                Button("好", role: .cancel) {}
            } message: {
                Text(errorText ?? "")
            }
        }
    }

    private var statusColor: Color {
        switch model.connection {
        case .online:
            return .green
        case .offline, .unauthorized:
            return .red
        case .checking:
            return .orange
        case .notConfigured, .unknown:
            return .secondary
        }
    }

    private func saveAndCheck() async {
        saving = true
        defer { saving = false }
        model.setBaseURL(baseURLInput)
        baseURLInput = SettingsStore.baseURL
        if !tokenInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            await saveToken()
        }
        await model.checkConnection()
        if case .online = model.connection {
            message = "连接成功"
        }
    }

    private func saveToken() async {
        let raw = tokenInput.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !raw.isEmpty else { return }
        do {
            let token = try SettingsStore.parseTokenInput(raw)
            try model.setToken(token)
            tokenInput = ""
            message = "令牌已保存到钥匙串"
            await model.checkConnection()
        } catch {
            errorText = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
        }
    }
}
