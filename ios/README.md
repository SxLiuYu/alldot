# 言出 iOS（SwiftUI 源码草稿）

本目录是言出（Mika）的 iOS 原生客户端源码，**只做电脑上 charlie 的入口**：聊天、派任务、查进度、审批、语音输入/朗读、Siri 快捷指令。

> 现状：**源码草稿，尚未在 Mac/Xcode 上编译过**。本机（Windows）没有 Swift 编译器，只做了文件/类型/plist 的静态自检。第一次在 Mac 或 GitHub Actions 上编译时请预留修错时间。

- Bundle ID：`com.suoshou.yide.ios`
- 显示名：言出
- 最低系统：iOS 17.0
- 第三方依赖：无
- 默认服务器：`https://relay.sxliuyu.bond/dot`（可在 App 内改）
- 鉴权：桥 token 存 **Keychain**（`kSecAttrAccessibleAfterFirstUnlock`），不写 UserDefaults、不进日志

---

## 1. 目录结构

```
ios/
  project.yml                     XcodeGen 工程定义（生成 Mika.xcodeproj）
  Mika/
    App/
      MikaApp.swift               @main、RootView、scenePhase、mika:// 入口
      AppModel.swift              服务器地址/token 状态/连接检查/深链路由
      Info.plist                  权限文案、mika scheme、ATS 本地网络
      Mika.entitlements           空占位（免费签名可用，无 APNs/App Groups）
    Core/
      ApiClient.swift             URLSession async/await，统一 x-dot-bridge-token
      Models.swift                消息/审批/语音/健康检查的容错 Codable + APIError
      KeychainStore.swift         token 读写删
      SettingsStore.swift         baseURL、installID、朗读开关（非敏感）
      DeepLink.swift              mika://voice|task|chat|status|approve
    Features/
      Chat/ChatView.swift         气泡列表 + 输入栏（safeAreaInset，键盘安全区）
      Chat/ChatViewModel.swift    发送/录音上传/朗读/语音状态
      Tasks/TaskListView.swift    前台 5s 轮询 brain_status
      Approvals/ApprovalsView.swift 15s 轮询 + 二次确认后同意/拒绝
      Settings/SettingsView.swift 地址、token（含专属链接粘贴）、连接状态、开关
      Voice/VoiceController.swift SFSpeechRecognizer(zh-CN) 听写 + AVAudioRecorder 回退
      Voice/SpeechPlayer.swift    /api/voice/speech MP3 → AVSpeechSynthesizer 回退
    Intents/
      AskCharlieIntent.swift       问言出
      DispatchTaskIntent.swift    给电脑派活
      TaskStatusIntent.swift      电脑在干嘛
      ApproveIntent.swift         答复审批（不进 Siri 短语）
      MikaShortcuts.swift         AppShortcutsProvider（中文短语）
    Resources/
      Assets.xcassets/            AccentColor + AppIcon 占位（需自备 1024 图）
      PrivacyInfo.xcprivacy       UserDefaults 使用理由 CA92.1
```

---

## 2. 生成工程并编译（需要 Mac + Xcode）

### 2.1 用 XcodeGen（推荐）

```bash
brew install xcodegen
cd ios
xcodegen generate          # 生成 ios/Mika.xcodeproj
open Mika.xcodeproj        # 选模拟器或真机，Run
```

命令行免签模拟器构建：

```bash
cd ios
xcodebuild -project Mika.xcodeproj -scheme Mika \
  -destination 'generic/platform=iOS Simulator' \
  -configuration Debug CODE_SIGNING_ALLOWED=NO build
```

### 2.2 不用 XcodeGen 的备选

Xcode → File → New → Project → iOS App（SwiftUI、Swift）：

1. Product Name `Mika`，Organization Identifier `com.suoshou.yide`，Bundle ID 改成 `com.suoshou.yide.ios`，最低 iOS 17。
2. 删掉模板生成的 `ContentView.swift` / `MikaApp.swift`，把本目录 `Mika/` 下的 `.swift` 按原目录拖进 target（勾选 Copy items if needed 与 target membership）。
3. Build Settings：`INFOPLIST_FILE = Mika/App/Info.plist`，`GENERATE_INFOPLIST_FILE = NO`，`CODE_SIGN_ENTITLEMENTS = Mika/App/Mika.entitlements`。
4. 把 `Mika/Resources/Assets.xcassets` 拖进 target；确认 `PrivacyInfo.xcprivacy` 在 Copy Bundle Resources。
5. URL Types：scheme `mika`、Identifier `com.suoshou.yide.ios`（Info.plist 里已有，通常会自动读取）。

### 2.3 App 图标

`AppIcon.appiconset` 目前是空占位，编译只会警告。要出正式图标：准备 1024×1024 PNG（可从仓库 `build/dot-core/src/bridge/icon-512.png` 放大），命名为 `AppIcon-1024.png` 放进 `Mika/Resources/Assets.xcassets/AppIcon.appiconset/`，并把 `Contents.json` 的 `images` 改成：

```json
[{ "filename": "AppIcon-1024.png", "idiom": "universal", "platform": "ios", "size": "1024x1024" }]
```

---

## 3. 签名与安装到 iPhone 的四条路

| 方式 | 需要 | 有效期 | 说明 |
|---|---|---|---|
| 借 Mac + Xcode 免费签名 | Mac、Apple ID | 7 天 | 每 7 天重签；最稳但依赖 Mac |
| AltStore / Sideloadly（Windows 可跑） | Windows、Apple ID、iTunes/iCloud 组件 | 7 天（AltStore 同 Wi-Fi 可自动续签） | 无需 Mac，仍需定期刷新 |
| 付费 Apple Developer Program（$99/年） | 付费账号 | TestFlight 每构建 90 天 | 唯一不依赖 Mac 且长期稳定的路径；也是 APNs/App Store 的前提 |
| 第三方企业签名/侧载商店 | — | 不稳定 | 合规与安全风险高，不建议 |

没有 Mac 时：**只能保留源码**，用 GitHub Actions（见下）做编译验证，或找一台 Mac/借 Apple ID 走 AltStore。

### GitHub Actions（macOS runner，免签编译）

仓库里提供了 `.github/workflows/ios.yml`，**只在手动 `workflow_dispatch` 时运行**，执行 `xcodegen generate` + 模拟器 `xcodebuild ... CODE_SIGNING_ALLOWED=NO build`。

- **未在真实 runner 上跑过**（本机无法验证）。
- 产物是模拟器架构，不能装真机；也不产出 IPA。
- 私有仓库会消耗 macOS 分钟数（约 10×），跑前确认余额。

---

## 4. 首次使用

1. 电脑上的桥与隧道在线：`https://relay.sxliuyu.bond/dot/health` 返回 200。
2. App → 设置 → 服务器地址（默认已填 `https://relay.sxliuyu.bond/dot`）→ 粘贴桥 token（或含 `?token=…` 的专属链接 `https://…/dot/chat?token=…`，无 token 参数的链接会报错且不会保存）→ 保存并测试。
3. 状态显示"桥在线 · v…"即可聊天。token 轮换后需重新粘贴（旧 token 全部失效）。

接口与字段（按仓库 `build/dot-core/src/bridge` 源码核对）：

- `POST /bridge/v2/messages`：`{text, message_id, channel, user_id, endpoint_id}` → `{ok, kind, text, task_id?, silent?, error?, message?}`。`message_id` 幂等；网络错/5xx 用同一 id 重试 1 次。
- `GET /api/approvals` → `{ok, items:[{id, taskId, title, summary, tier, expiresAt, expired, proposal?}]}`。
- `POST /api/approvals/answer`：**实际要求 `{id, answer:"agree"|"reject"}`**（`server.ts` 路由层）。规划文档里写的 `approval_id` 是 MCP `brain_answer` 的参数名，两者不同，已按代码为准。
- `GET /api/voice/status`、`POST /api/voice/transcript`（音频字节 + `x-voice-filename`）、`POST /api/voice/speech`（返回 MP3）。
- `POST /mcp`：JSON-RPC，工具 `brain_reply/brain_task/brain_status/brain_answer/brain_cancel`。
- `GET /api/shortcut/status`：**T4 计划中的端点，可能尚未上线**。App 会先试它，404/网络错时自动回退 `/mcp` 的 `brain_status`（设置页可关闭优先使用）。

TODO（接口未定/未验证，不要当成已有能力）：

- `/api/shortcut/ask` 未接入；`AskCharlieIntent` 与聊天统一走 `/bridge/v2/messages`。
- 派任务没有传 `profile`（messages 入口没有该字段）；需要模型档时后续改走 `/mcp` 的 `brain_task`。
- 任务列表只显示 `brain_status` 的文本，没有结构化任务卡（v2 `/tasks` 形状未逐字段核对）。

---

## 5. 深链与 Siri 短语

`mika://` 与 Android 言出命名对齐：

- `mika://voice?text=你好` → 打开聊天并填入输入框（不自动发送）
- `mika://task?text=整理今天的待办` → 同上，并提示点发送派任务
- `mika://chat?text=…`、`mika://status`、`mika://approve?id=apv_…&answer=agree`

解析在 `Core/DeepLink.swift`；`onOpenURL` 在 `MikaApp` 里。

Siri 短语在 `Intents/MikaShortcuts.swift`，三条 AppShortcut 的每一条短语都已包含 `\(.applicationName)`（安装后解析为 App 显示名「言出」）。这是 Apple AppShortcuts 的**硬性要求**，不是待办可选项：短语不含 App 名时 Siri/快捷指令不会识别。按新短语示例：

- 问问题（AskCharlieIntent）：「问言出」「让言出回答」
- 派任务（DispatchTaskIntent）：「让言出办件事」「让言出给电脑派活」
- 查进度（TaskStatusIntent）：「问言出电脑进度」「让言出查任务进度」

示例：「问言出 今天天气怎么样」「让言出给电脑派活 整理桌面」「问言出电脑进度」。审批 Intent（`ApproveIntent`）**故意不放进 Siri 短语**，避免语音误批。

Share Extension 需要额外 target + App Group，**本轮不做**（列为后续）。

---

## 6. 能力边界（iOS 与 Android 言出的差别）

- 不能跨 App 自动点击（无 AccessibilityService 等价物）。
- 不能后台常驻麦克风/离线唤醒词（无 Vosk 等价物，后台麦克风会被挂起或拒审）；Siri 短语、快捷指令、轻点背面是替代入口。
- 不能读取其他 App 的通知/短信/通话，不能远程控制 iPhone 本体。
- 不能在本机跑 Agent2API/沙箱/shell；计算仍在电脑。
- **APNs 远程推送必须付费账号**，当前用前台轮询 + 电脑端飞书机器人通知代替；本地通知也未接入。
- 后台刷新（`BGTaskScheduler`）本轮未接入，切后台轮询会暂停，回前台立即刷新一次（`scenePhase == .active`）。

---

## 7. 语音实现说明

- 听写：`SFSpeechRecognizer(locale: zh-CN)` + `AVAudioEngine`；`requiresOnDeviceRecognition` 未开启（部分系统中文 on-device 不可用），由系统选择识别路径。
- 回退：`AVAudioRecorder` 录 `.m4a`（`audio/mp4`）→ `POST /api/voice/transcript`。当前默认 30s、夹取 5–58s；`/api/voice/status` 的 `max_asr_seconds` 只显示、尚未用于截断（TODO）。
- 朗读：优先 `/api/voice/speech` 取 MP3（`AVAudioPlayer`），失败回退 `AVSpeechSynthesizer(zh-CN)`；自动朗读默认关闭。
- 权限被拒时只显示提示，不崩溃。

---

## 8. 静态自检（本机已做，非编译）

- 所有 `.plist` / `.entitlements` / `.xcprivacy` 可被 Python `plistlib` 解析。
- Swift 文件括号/引号配对（去注释与字符串后计数）。
- 类型引用与定义一致；无 `android.`、`AccessibilityService`、`VIBRATE` 等 Android 专属 API。
- 无硬编码 token/密钥；`KeychainStore` 是唯一 token 存储路径。
- `SettingsStore.parseTokenInput(_:)` 规则（纯函数，可在 Mac 上做单元测试）：http(s)/带 scheme 的链接只有含非空 `token` 参数才提取 token，否则抛 `TokenInputError.linkMissingToken`，绝不把 URL 存进 Keychain；非链接的非空字符串才按裸 token 保存。`extractToken(from:)` 对无 token 的链接也返回 `nil`。
- 录音收尾：`VoiceController.startRecording(maxSeconds:onFinished:)` 的超时与手动 `stop()` 共用 `finishRecording()`，只回调一次并失效定时器；`ChatView` 收到 URL 后 `submitRecording` 并在 `defer` 中删除临时 `.m4a`、复位 UI 状态。

未验证：Swift 编译、XcodeGen 版本兼容、AppIntents 在 iOS 17/18 SDK 的 API 细节、真机麦克风/听写/朗读行为、`/api/shortcut/*` 端点、v2 `/tasks` 结构。
