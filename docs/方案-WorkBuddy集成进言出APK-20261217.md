# 方案：把 workbuddy2api 集成进言出 APK（2026-12-17）

## 结论

用上游 `linguo2625469/workbuddy2api-panel`（MIT，支持国际版 workbuddy.ai 和国内版）作为本机模型反代：把它的 Go 服务交叉编译成独立可执行文件随言出 APK 发布，以子进程只监听 `127.0.0.1:7863`。言出在设置里增加「WorkBuddy 模型」入口，内嵌 WebView 打开 workbuddy2api 自带面板，自动注入面板访问密钥；用户在浏览器完成 WorkBuddy 登录后，言出把账号池里的模型注册成 OpenAI 兼容服务商「WorkBuddy（本机）」，并可在没有主模型时自动选 `deepseek` 家族最新模型当主模型。

## 需求与约束

1. 不依赖电脑：WorkBuddy 登录、账号池、模型反代都在手机 App 内完成。
2. 账号令牌、配置、访问密钥只放在 App 私有目录 `files/workbuddy2api/`；访问密钥随机生成，不写进源码、日志、界面和聊天。
3. 服务只监听回环地址 `127.0.0.1:7863`，不对局域网/公网开放。
4. 关闭 workbuddy2api 的签到、旅行、活跃上报、保活、夜猫子、余额刷新、任务补领等定时任务，关闭请求归档，避免手机后台耗电和落盘敏感请求元数据。
5. Android 没有 `/etc/resolv.conf`：启动时把当前网络 DNS 写进配置；网络切换后 DNS 变化要重启本机服务（`watchNetwork` 监听默认网络，`ensureStarted` 发现 DNS 变化时停掉旧进程再起）。
6. Android WebView 里 `vh` 单位会算成 0，导致面板弹窗被压成一条线：注入脚本用 `innerHeight` 计算 `--app-vh` 并覆盖用到 `vh` 的规则。
7. 面板登录链接跳到系统浏览器；回到面板后自动轮询完成添加账号；回到 WorkBuddy 页自动同步模型。
8. 不覆盖用户已有的主模型：只有当前没有主模型时自动设主模型，或者用户点「把 WorkBuddy 设为默认模型」。
9. 保留已上线的 Agent2API 预设与公网入口，不影响现有模型配置。
10. 按 MIT 要求在「开源许可」和 `licenses/THIRD_PARTY_NOTICES.md` 增加 workbuddy2api 声明。
11. 手机支持导入已有凭证文件：WorkBuddy 页提供「导入已有凭证文件」，用系统文件选择器多选 JSON；支持 workbuddy2api 的 auths 目录嵌套形、扁平形（含 snake_case）和 cockpit 导出的账号数组，也接受 `accounts`/`auths` 包装；导入后写入 App 私有 `auths/workbuddy-<uid>.json`，重启本机服务并自动同步模型。
12. 版本号：0.1.2 → 0.1.3（versionCode 3 → 4），加入凭证导入后升到 0.1.4（versionCode 4 → 5），修复旧版国际账号凭证（`domain` 为 `www.codebuddy.ai`）被误判为国内版后升到 0.1.5（versionCode 5 → 6），改为只支持国内版账号后升到 0.1.6（versionCode 6 → 7）。注：0.1.1/0.1.2 的版本号改动在本次之前尚未提交，`git diff HEAD` 看到的起点是 0.1.0 / 1。
13. 只支持国内版 WorkBuddy 账号：导入时拒绝国际版凭证（显式 `realm=global`，或 `domain` 为 `workbuddy.ai` / `codebuddy.ai` 及其子域）；面板里隐藏「国际版（Global）」选项并强制选国内版；服务配置关闭 global 路由（`global.enabled=false`）；升级时自动把旧国际版凭证移到 `blocked-auths` 备份目录、同步时过滤 `global:` 模型，并在原主模型是旧国际版模型时改选国内版主模型；没有可用账号时移除残留的「WorkBuddy（本机）」服务商。

## 实现

- 二进制：Go 1.23.5 交叉编译上游 `./cmd/server`，`CGO_ENABLED=0 GOOS=linux GOARCH=arm64/amd64 -trimpath -ldflags="-s -w"`，放到 `app/src/main/jniLibs/arm64-v8a/libwb2api.so` 与 `x86_64/libwb2api.so`（x86_64 供模拟器验证）。
- `WorkBuddyLocal`：目录与配置、随机 API Key、DNS 获取、进程启动/健康检查（`/healthz` + 用配置密钥调 `/panel/api/overview` 确认是本 App 的实例）、日志写私有文件、网络 DNS 变化重启、`sync(store)` 列模型并注册服务商、选主模型、`importCredentials(uris)` 导入凭证并重启服务。
- `WorkBuddyAuthImport`：纯函数解析凭证文件，归一化为嵌套形 auth JSON；不打印、不记录令牌内容；限制单文件 5 MB。只接受国内版：`workbuddy.ai` / 旧国际版 `codebuddy.ai`（含子域）或显式 `realm=global` 一律拒绝（条目级错误，不含令牌）；`isGlobalCredential()` 供升级清理识别国际版文件。
- `WorkBuddyScreen` / `WorkBuddyPanelScreen`：状态与操作页（含「导入已有凭证文件」系统文件选择器）；WebView 面板通过 `shouldInterceptRequest` 改写首页 HTML 注入密钥、`window.open` 跳转和 `--app-vh` 修正；非本机链接交系统浏览器。
- `MikaApp` 增加 `workBuddy` 并在已登录账号时启动；`MainActivity.onStart` 补启动；设置页「WorkBuddy 模型」入口；`Route.WorkBuddyPanel`；设置页路由用 `SaveableStateProvider` 保留子页状态。
- 许可与版本、单测（配置 JSON、面板注入、主模型选择、凭证导入解析）。

## 验证

- 单测：`WorkBuddyConfigTest`、`WorkBuddyAuthImportTest`、`LicensesTest`、`ProviderPresetsTest`。
- 模拟器（Android 16 x86_64）：服务启动、面板加载且无需手输密钥、添加账号弹窗显示国内版/国际版、国际版授权链接生成、外链跳系统浏览器、返回 WorkBuddy 页自动同步、服务商注册、设主模型、通过本机服务调用模型（用本机 mock 上游验证链路，不用真实账号）；文件选择器导入凭证 JSON 成功、落盘并重启服务。
- 真机登录真实 WorkBuddy 账号与真实模型对话由用户完成，模拟器不接触真实凭证。
