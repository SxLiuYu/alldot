# 验收：workbuddy2api 集成进言出 APK（2026-12-17）

## 结论

已完成。言出 0.1.6（versionCode 7）内置上游 `linguo2625469/workbuddy2api-panel`（MIT）的 Linux 可执行文件（arm64-v8a 与 x86_64），由 App 以子进程方式运行，只监听 `127.0.0.1:7863`。设置 › 基本新增「WorkBuddy 模型」入口：页内启动本机服务、打开内嵌 WebView 面板（自动注入访问密钥，用户不用手输）、点「添加账号」后跳系统浏览器完成 WorkBuddy 登录；也可以点「导入已有凭证文件」从手机存储多选凭证 JSON 导入。回到 WorkBuddy 页自动把账号池模型同步成 OpenAI 兼容服务商「WorkBuddy（本机）」，并可选设为默认模型。0.1.4 增加凭证导入；0.1.5 修复旧国际版 `codebuddy.ai` 凭证被误判为国内版的问题；0.1.6 改为只支持国内版 WorkBuddy 账号（拒绝国际版凭证、面板隐藏国际版、关闭 global 路由、升级时移走旧国际版凭证并清理残留服务商）。APK 已上传自建更新源。

## 改动清单

### 言出 APK（`allbot-src/mobile`，未提交）

- `app/src/main/jniLibs/arm64-v8a/libwb2api.so`（8,781,976 字节，SHA-256 `7e1314ba104d4bcb02306f24694d2a5686c4e8c6172297ad3df484f1b88c68eb`）
- `app/src/main/jniLibs/x86_64/libwb2api.so`（9,097,368 字节，SHA-256 `afc73f2de49beb6f6054c799fe71428c46a30281c127f5b4268baacf7d42fa66`）
  - 由 Go 1.23.5 交叉编译上游 `./cmd/server`：`CGO_ENABLED=0 GOOS=linux GOARCH=arm64|amd64 go build -trimpath -ldflags="-s -w"`。
- `app/.../settings/WorkBuddyLocal.kt`（新增）：配置与随机访问密钥、私有目录、DNS 读取、子进程启动与日志落盘、`/healthz` + `/panel/api/overview` 双检查（确认是本 App 实例）、DNS 变化重启、默认网络回调 `watchNetwork`、`sync(store)` 列模型/注册服务商/设主模型、`importCredentials(uris)` 导入凭证并重启服务；纯函数 `WorkBuddyConfig`（配置 JSON、面板注入、主模型选择）。
- `app/.../settings/WorkBuddyAuthImport.kt`（新增）：凭证文件解析与归一化，支持 workbuddy2api 嵌套形 auths JSON、扁平/蛇形字段、cockpit 账号数组、`accounts`/`auths` 包装；校验 uid/accessToken，毫秒到期时间转秒，保留 device_token，输出 `realm=cn`；只接受国内版，`workbuddy.ai` / 旧国际版 `codebuddy.ai` / 显式 `realm=global` 均拒绝；`isGlobalCredential()` 供升级清理识别国际版文件；错误信息不含令牌。
- `app/.../settings/WorkBuddyLocal.kt`：0.1.6 起 `WorkBuddyConfig.json` 关闭 global 路由（`global.enabled=false`）；`ensureStarted()` 把 `auths/` 中的国际版凭证移到 `blocked-auths/` 备份目录并重启本机服务；`sync()` 过滤 `global:` 模型，主模型若指向已不存在的旧国际版模型会自动改选国内版模型。
- `app/.../ui/WorkBuddyScreen.kt`：说明改成只支持国内版；无可用账号时移除残留的「WorkBuddy（本机）」服务商与主模型配置；面板注入脚本隐藏「国际版（Global）」选项及国际版说明并强制国内版。
- `app/.../ui/WorkBuddyScreen.kt`（新增）：WorkBuddy 状态与操作页（含「导入已有凭证文件」系统文件选择器，可多选）；WebView 面板（`shouldInterceptRequest` 注入 `localStorage['wb2api.key']`、`window.open` 跳转、`--app-vh` 修正；外链交系统浏览器）。
- `app/.../MikaApp.kt`：增加 `workBuddy`，`onCreate` 注册网络监听并在已有账号时后台启动。
- `app/.../ui/SettingsScreen.kt`：基本分组新增「WorkBuddy 模型」行；子页 `SettingsPage.WorkBuddy`。
- `app/.../ui/MainActivity.kt`：`onStart` 补启动；`Route.WorkBuddyPanel`；设置页路由套 `SaveableStateProvider`，从面板返回时保留 WorkBuddy 子页并触发自动同步。
- `app/.../ui/Navigation.kt`：新增 `Route.WorkBuddyPanel`。
- `app/.../ui/LicensesScreen.kt`、`licenses/THIRD_PARTY_NOTICES.md`：增加 workbuddy2api MIT 声明（含两个二进制 SHA-256）。
- `app/src/test/.../settings/WorkBuddyConfigTest.kt`（新增）：配置关闭定时任务/归档、监听本机、DNS 写入；面板注入顺序与转义、`--app-vh`、无 `<head>` 兜底；首选主模型。
- `app/src/test/.../settings/WorkBuddyAuthImportTest.kt`（新增）：嵌套 auth、扁平蛇形字段、cockpit 数组、`accounts` 包装、毫秒转秒、realm 输出 cn；国际版 `workbuddy.ai` / 旧版 `codebuddy.ai` / 显式 `realm=global` 被拒绝、混合数组只导入国内版、`isGlobalCredential` 识别；非法条目跳过与错误提示（6/6 通过）。
- `app/src/test/.../settings/WorkBuddyConfigTest.kt`：增加 `global.enabled=false` 断言、面板注入包含隐藏国际版逻辑；主模型候选改为国内版 `cn:deepseek-v4.1-flash`（3/3 通过）。
- `app/build.gradle.kts`：`versionCode=7`、`versionName=0.1.6`。
- APK：`C:\mika-copy\app\build\outputs\apk\debug\app-debug.apk`（113,106,726 字节，SHA-256 `15190f287fef3871dcc559d786653564defccd4fa1c6f0080b575a17b562a838`，versionName 0.1.6 / versionCode 7）。

### 更新源

- `https://relay.example.com/mika/update.json` 已更新为 0.1.6（size 113,106,726，sha256 与本地一致）；旧版清单已被覆盖，旧 APK 仍保留。
- `https://relay.example.com/mika/mika-0.1.6.apk` 已上传，HEAD 200，Content-Length 113,106,726；服务器上 `sha256sum` 与本地一致。

## 测试读数

| 检查 | 结果 |
| --- | --- |
| `:app:testDebugUnitTest --tests '*WorkBuddyConfigTest*' --tests '*WorkBuddyAuthImportTest*' --tests '*LicensesTest*' --tests '*ProviderPresetsTest*'` | 通过（0.1.6：WorkBuddyAuthImportTest 6/6、WorkBuddyConfigTest 3/3） |
| `./gradlew clean :app:assembleDebug --offline` | 成功（2 分 8 秒） |
| `aapt2 dump badging` | `com.suoshou.yide` versionCode 7 / versionName 0.1.6 |
| APK 内原生库 | `lib/arm64-v8a/libwb2api.so`、`lib/x86_64/libwb2api.so` 均在 |
| 公网 `update.json` / `HEAD mika-0.1.6.apk` | 200，version 0.1.6，size/SHA-256 与本地一致 |

## 模拟器端到端（Android 16，AVD `mika_test36`，x86_64）

1. 清除 App 数据后安装 0.1.3；设置 › 基本出现「WorkBuddy 模型」，主模型显示「未设置」。
2. 点进 WorkBuddy 页：显示「运行中（只监听本机 127.0.0.1:7863）」「已登录账号：0 个」「模型：还没有接入」；`ps` 可见 `libwb2api.so` 以应用 UID 运行，`server.log` 记录 `workbuddy2api listening on 127.0.0.1:7863 (api_key=true)`。
3. 点「打开 WorkBuddy 面板」：面板直接显示账号池概览（0 账号），没有出现密钥输入弹窗，说明 `localStorage['wb2api.key']` 注入生效；WebView 调试确认 `wb2api.key` 已写入、页面 `/panel/api/overview` 返回 200。
4. 点「添加账号」：弹窗完整显示「浏览器登录 / 导入 JSON」「国内版（CN）/ 国际版（Global）」和说明文字（修复前 WebView 中 `vh=0` 会把弹窗压成一条线，注入 `--app-vh` 后正常）。
5. 选「国际版」点「获取授权链接」：服务日志出现 `panel: 发起 OAuth 添加账号 realm=global`，弹窗显示 `https://www.workbuddy.ai/login?platform=CLI&state=...`；点「在浏览器打开」后 `topResumedActivity` 变为 `com.android.chrome/...FirstRunActivity`，外链跳系统浏览器成功（未在模拟器完成真实账号登录）。
6. 从面板返回：设置子页状态保留，回到 WorkBuddy 页（不再掉回设置首页），并自动执行同步。
7. mock 上游链路验证（仅用假凭证 `mock-access-token` 和本机 mock 上游，未使用真实账号）：
   - 配置临时指向 `http://10.0.2.2:18091`，放入 1 个 mock 账号；进入 WorkBuddy 页后显示「已登录账号：1 个」「模型：2 个」、提示「已接入 2 个模型」。
   - 点「把 WorkBuddy 设为默认模型」：主模型变为 `global:deepseek-v4.1-flash`，提示「已接入 2 个模型，并把 global:deepseek-v4.1-flash 设为主模型」。
   - 新对话发送「只回答一个字：好」：回复「好」；服务日志记录 `global:deepseek-v4.1-flash | stream | 200 | Mock(mock-uid)`，mock 上游记录 `POST /v2/chat/completions model=deepseek-v4.1-flash stream=True`。
8. 杀掉本机服务进程后强停 App 再启动：`MikaApp.onCreate` 自动重新拉起 `libwb2api.so`（已登录账号时）。
9. 凭证导入（0.1.4）：把测试用凭证 JSON 推到模拟器 Download，进入 WorkBuddy 页点「导入已有凭证文件」，系统文件选择器选中该文件后回到页面显示「已登录账号：1 个」「已导入 1 个账号」；App 私有 `files/workbuddy2api/auths/workbuddy-import-uid-1.json` 生成（0600），本机服务重启为新进程；因测试凭证是假的，同步模型按预期提示还没有可用账号。
10. 测试结束后已清理模拟器上的 mock 账号与配置（`pm clear`），并停止 mock 上游。

## 真机实测（0.1.6，2026-12-17，小米 HyperOS arm64，无线调试）

1. 通过无线调试安装 0.1.6（versionCode 7），确认包内版本与 arm64 原生库可用；升级前导入的旧国际版凭证 `workbuddy-20cddedc-...`（domain `www.codebuddy.ai`，0.1.5 上实测被上游 403 / 11140「账号存在异常行为」限制）被自动移到 `blocked-auths` 后删除，`auths` 为空。
2. 关闭 WorkBuddy 面板里的国际版入口：真机打开「添加账号」弹窗只显示「国内版（CN）」，没有「国际版（Global）」选项和说明；生成授权链接时服务日志为 `panel: 发起 OAuth 添加账号 realm=cn`，链接指向 `https://copilot.tencent.com/login?...`，并成功跳系统浏览器。
3. 从电脑 Agent2API 账号池（`~/.agent2api/agent2api.db`，用本机 `account.key` 在本地解密，不打印令牌）导出 13 个可用的国内版 WorkBuddy 账号（`www.codebuddy.cn`，accessToken 到期 2027-01-07/08），生成一个 JSON 数组文件推到手机，走「导入已有凭证文件」系统选择器导入。界面显示「已登录账号：13 个」「模型：22 个」「已导入 13 个账号；已接入 22 个模型，并把 cn:deepseek-v4.1-flash 设为主模型」。
4. 真机对话验证：新对话发送「只回答一个字：好」，言出回复「好」；本机服务日志记录 `cn:deepseek-v4.1-flash | stream | 200 | 131****4675(af433c35) | TTFB=1528ms | tok=59`，确认走国内版账号且模型可用。测试后已恢复手机原输入法并清理手机下载目录与电脑临时导出文件。

## 两轴审查（Matt Pocock `code-review`）

### Standards 轴

- 硬违规 0；CONTRIBUTING 的「改动带单测」「README 生成段不手改」均满足。
- 已处理判断项：
  - 删除未使用的 `WorkBuddyLocal.isSupported()` 与恒为 true 的 `showWorkBuddy` 参数。
  - `WorkBuddyScreen` 合并重复的「当前主模型」分支。
  - `WorkBuddyConfig.SCHEDULE_FLAGS` 供实现与测试共用；配置参数收成 `WorkBuddyConfig.Input`。
  - `MikaApp` 改为调用 `ensureStartedAsync()`，去掉重复的后台启动写法。
  - `WorkBuddyLocal` 内部目录字段改为私有。
- 保留判断项：
  - WorkBuddy 页与设置入口中文写死在代码里（与既有「电脑 charlie」等页面一致，未扩多语言资源）。
  - 按显示名 `WorkBuddy（本机）` 查找服务商（Provider 没有稳定的来源标记，暂用常量名）。

### Spec 轴

- 已修：
  1. 网络切换后 DNS 变化：补 `watchNetwork()` 默认网络回调；`ensureStarted` 发现配置 DNS 与当前网络不同时停掉旧进程（先 `process.destroy()`，再按同 UID `/proc` 查找兜底）后重启。
  2. 非 http/https 的 `shouldOverrideUrlLoading` 不再静默吞掉，交回 WebView 处理。
  3. `sync` 的 `mainSet` 改为 `store.use(...)` 的真实返回值，不再在 `option == null` 或 `use` 返回 false 时误报。
  4. `injectPanelKey` 的 `--app-vh` 初始值改为 `8px`（800px 视口兜底），脚本里 `innerHeight` 为 0 时用 `clientHeight`/800。
  5. 方案文档补充版本号基线说明：0.1.1/0.1.2 版本号改动在本次之前未提交，`git diff HEAD` 起点是 0.1.0/1。
- 说明：审查提到的 `MikaApp/MainActivity/SettingsScreen/Navigation` 里大量 charlie 改动是工作区此前已有的未提交改动，不属于本次 WorkBuddy 集成，未回退。
- 0.1.4 新增的凭证导入（`WorkBuddyAuthImport`、`WorkBuddyLocal.importCredentials`、文件选择器按钮）已补单测并在模拟器实测，未单独重跑两轴审查。

## 未验证项

1. 真机（小米 HyperOS，arm64-v8a）0.1.6 已安装并实测：面板只显示国内版、导入 13 个国内版账号、同步 22 个模型、真实对话回复「好」；模拟器只验证了 x86_64。
2. 真实国内版账号由 Agent2API 账号池导出（13 个，`www.codebuddy.cn`），未经过手机浏览器 OAuth 登录流程；0.1.5 时旧国际版账号 `www.codebuddy.ai` 实测被上游 403 / 11140 限制。
3. 真机前台切换 Wi-Fi/移动网络时 `watchNetwork` 回调触发与 DNS 变化重启的实际过程（逻辑已写，未做真机切网演练）。
4. Android 14+ 真机 APEX 证书目录 `/apex/com.android.conscrypt/cacerts` 的实际 TLS 行为；模拟器验证的是 `/system/etc/security/cacerts`（Go 1.23 支持冒号分隔多目录）。
5. 面板其余管理页（积分构成、配置保存、导入 JSON 等）在手机 WebView 上的完整交互；本次只验证了概览、添加账号弹窗、国际版授权链接与浏览器跳转。
