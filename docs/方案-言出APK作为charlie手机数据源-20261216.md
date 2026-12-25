# 方案：言出 APK 作为 charlie 的手机数据源（2026-12-16）

## Problem Statement

charlie 现在能读电脑文件、浏览器、微信、企微、邮箱、飞书，但拿不到手机上的数据。用户希望在飞书里问「手机上现在是什么」「帮我看看手机通知」「手机装了哪些应用」这类问题时，charlie 能直接从手机取数据，而不是绕一圈让手机自己跑一个完整任务再把结论转回来。

言出 APK（Mika，包名 `com.wangzan101.mika`）已经有无障碍读屏、本机 OCR、应用列表和通知事件能力，也有电脑连接用的 Streamable HTTP MCP 服务器（USB 或局域网），但当前 MCP 只暴露任务类工具（`mika_run_task` 等）、设备亮屏/解锁（`mika_device_state` 等）和通话工具（`mika_call_state` 等），没有直接读取手机数据的只读接口。

## Solution

两侧各做一块，合成一条只读数据通道：

1. **言出 APK 侧**：在 MCP 里新增 3 个只读工具：
   - `mika_phone_screen`：读当前主屏的前台应用和屏幕文字；无障碍树不够用时用本机 OCR 补充，可按需返回元素列表。
   - `mika_phone_apps`：列手机上可启动的已装应用（包名 + 显示名），可按关键词过滤、限量。
   - `mika_phone_notifications`：读无障碍服务最近收到的通知（内存环形缓冲，最多 50 条）。
   已有的 `mika_device_state`（亮屏/锁屏/助手状态）和 `mika_call_state`（通话状态）直接复用。

2. **charlie 侧**：新增一只只读的 `phone` 手（工具名 `phone`），通过言出 MCP 调上面的工具：
   - 动作：`status`（设备状态）、`screen`（当前屏幕）、`apps`（应用列表）、`notifications`（最近通知）、`calls`（通话状态）。
   - 全部只读，闸门 1 档直接放行，不出审批卡。
   - 地址配置在 `~/.allbot/dot/config.json` 的 `phone.mcp_url`（默认 `http://127.0.0.1:8765/mcp`），令牌放在单独的 `phone-mcp-token` 文件（默认 `~/.allbot/dot/phone-mcp-token`，一行，不带 `Bearer`），不写进配置、不进日志和账本。
   - 手机数据工具只在言出 MCP 的 `deviceAccess=true` 通道暴露（USB/局域网默认；中继默认不给），与现有屏幕/解锁权限同一口径。

用户使用方式：手机开「电脑连接」（USB 时在电脑执行一次 `adb forward tcp:8765 tcp:8765`），把连接信息里的 token 写入 `~/.allbot/dot/phone-mcp-token`，之后在飞书里让 charlie 读手机屏幕/应用/通知即可。

## 调研事实（源码核对）

- 言出源码：`C:\Users\user\Documents\研究\dot\allbot-src\mobile`（被 `.gitignore` 忽略）。
- 现有 MCP 工具定义：`core/.../mcp/McpTaskTools.kt` 七个任务工具 + `McpDeviceTools.kt` 三个设备工具 + `McpCallTools.kt` 五个通话工具；`McpRpc.kt` 走 Streamable HTTP，兼容 2025-06-18 等旧版协议，`Authorization: Bearer <token>`。
- 现有 HTTP API：`RemoteTaskApi.kt` 的 `/api/v1` 与 `/api/v1/device`（只读 DeviceState）。
- 内部手机能力：`PhoneAutomationTools.kt` 的 `phone_query`/`phone_collect`，`PhoneAdvancedTools.kt` 的 `phone_extract`/`phone_system_command`，`AppTools.kt` 的 `phone_list_apps`；主屏读取在 `MainScreenCapture.kt`/`ScreenReader.kt`/`PhoneOcr.kt`；通知事件在 `ScreenAccessibility.onAccessibilityEvent` 的 `TYPE_NOTIFICATION_STATE_CHANGED`。
- 现有权限（AndroidManifest）：INTERNET、RECORD_AUDIO、POST_NOTIFICATIONS、CALL_PHONE、READ_PHONE_STATE、READ_MEDIA_IMAGES 等；**没有** READ_SMS / READ_CONTACTS / READ_CALL_LOG / ACCESS_FINE_LOCATION / NotificationListenerService / UsageStats 权限。本方案不新增权限。

## User Stories

1. 作为 charlie 用户，我想在飞书里问「手机现在停在哪个应用、屏幕上有什么」，charlie 能直接返回当前屏幕文字，以便我知道手机状态。
2. 作为 charlie 用户，我想让 charlie 读当前屏幕时自动补上自绘界面的文字（OCR），以便微信/自绘 App 也能读到内容。
3. 作为 charlie 用户，我想让 charlie 列出手机已装应用，以便确认某个 App 是否安装、包名是什么。
4. 作为 charlie 用户，我想让 charlie 读最近收到的手机通知，以便知道刚刚有什么消息。
5. 作为 charlie 用户，我想让 charlie 读手机亮屏/锁屏/解锁状态，以便判断现在能不能读屏幕。
6. 作为 charlie 用户，我想让 charlie 读当前通话状态，以便知道手机是否正在通话。
7. 作为 charlie 用户，我希望这些读取动作不需要审批，不要每次都弹卡。
8. 作为 charlie 用户，我希望手机没连上、没开无障碍或没配 token 时，charlie 明确告诉我原因和怎么修，不假装成功。
9. 作为 charlie 用户，我希望 token 不出现在对话、账本、日志里，也不能被其他手通过文件读取工具读走。
10. 作为 charlie 用户，我希望被我在言出「应用访问」里禁用的 App 不会被读屏工具读出来。
11. 作为 charlie 用户，我希望中继/公网通道默认拿不到手机数据工具，和亮屏/解锁保持同样的开关口径。
12. 作为开发者，我希望 charlie 的 `phone` 手有离线单测，言出的 MCP 工具也有单测，不依赖真机就能回归。

## Implementation Decisions

### 言出 APK

- 新增核心接口 `PhoneDataPort` 与数据类（`core` 模块），不依赖 Android：
  - `screen(options)`、`apps(query, limit)`、`notifications(limit, sinceMs)`。
  - 错误用 `PhoneDataException(code, message)` 表达（如 `accessibility_unavailable`、`app_blocked`）。
- 新增 `McpPhoneDataTools`（`core` 模块），挂在 `McpTaskTools` 上，默认 `phoneData=null` 时行为完全不变。
- `RemoteEndpoints` 的 `Surface` 分两种：带 `deviceAccess` 的 surface 同时带 `phoneData`；不带 `deviceAccess` 的 surface 不带 `phoneData`。因此中继默认不暴露手机数据工具。
- App 侧 `AndroidPhoneData` 实现 `PhoneDataPort`：
  - 主屏读取只读 `Display.DEFAULT_DISPLAY` 的 `TYPE_APPLICATION` 窗口，宽高取真实屏幕 metrics；先用 `ScreenReader.topPackage` 取前台包名并查 `MikaApp.appAccess.current().denial(pkg)`，被禁用就直接拒绝、不读无障碍树。
  - 每次 `screen` 都试一次 `takeMainScreenshot()` 判断是否防截屏（`ocr=false` 也判，只回收位图、不认字）；`ocr=true` 时仅 `UserScreenText.needsOcr(snapshot)` 为真才走 `PhoneOcr.read`（4 秒超时）；防截屏窗口记 `protected=true`、`ocr_status=secure`，不返回黑图。
  - 屏幕文字用 `UserScreenText.lines(snapshot, ocrLines)` 合并树文字和 OCR 补充文字，按位置排序、去重；超过 `max_chars` 截短并标记 `truncated`。
  - `elements=true` 时返回最多 200 个非密码元素（role/name/bounds/clickable/editable/secret）。
  - 应用列表用 `launchableApps`（排除 Mika 自己），按 label/package 不区分大小写过滤，`total` 为过滤后总数。
  - 通知在 `ScreenAccessibility` 里维护最多 50 条的内存环形缓冲，跳过 Mika 自己；同包名+标题+正文 3 秒内去重；重启后清空，不落盘。
- 不改 AndroidManifest、不新增权限、不落盘通知/屏幕数据。

### charlie

- 配置新增 `phone: { enabled, mcp_url, token_file }`，默认开、默认地址 `http://127.0.0.1:8765/mcp`、默认 token 文件 `~/.allbot/dot/phone-mcp-token`。
- 新增 `phone` 手，全部动作只读；闸门 1 档；`phone-mcp-token` 加入凭据文件保护正则，`files read` / `exec cat` 不能读。
- token 每次调用从文件读取，文件更新后无需重启网关即可生效；客户端按 token 变化重建。
- 手机侧 MCP 工具失败（isError/tool_error/JSON `ok:false`）时，charlie 步骤失败并保留错误码，不假装成功。
- 摘要文本中文、给模型和用户看；完整 JSON 放进结果 artifact；token 不进入任何输出。
- 额外补齐（实现时有意补充，非原方案核心）：直答通道新增只读工具 `query_phone`（`reply/phone-query.ts`，与 `phone` 手共用 `src/phone-mcp.ts` 客户端和中文摘要，让飞书普通提问也能直接查手机，不必建任务）；新增 `build/tools/import-phone-token.mjs`，从言出 USB 连接信息 JSON 把 token 写入 `phone-mcp-token`（不打印 token）。

## Testing Decisions

- 只测外部行为，不测私有实现细节：
  - 言出 `McpPhoneDataToolsTest`：工具名/readOnly、默认参数、参数校验、返回 JSON、异常转 ToolError、`McpTaskTools` 挂载/不挂载时的工具表、`RemoteEndpoints` 在 `deviceAccess=false` 时不暴露手机数据工具。
  - charlie `phone.test.ts`：动作归一/参数裁剪、五个动作端到端（假 MCP transport）落一步 succeeded、不出审批、MCP 工具名和参数正确、缺 token 失败且文案含路径、MCP 报错转失败、摘要/artifact 不含 token、闸门 1 档。
  - 配置测试：默认值与 `config.example.json`、`allbot.plugin.json` schema 同步；配置解析接受 phone 段。
  - 闸门测试：`phone-mcp-token` 与 `bridge-token` 同样 6 档拒读。
- 真机验收（需要手机连 adb 后）：开 USB 电脑连接、adb forward、写入 token，在 charlie 用 `phone` 手分别调 status/screen/apps/notifications/calls，核对读数与手机实际状态一致；检查应用访问禁用某 App 后 screen 拒绝读取。

## Out of Scope

- 不读短信、联系人、系统通话记录、系统定位、相册全量、剪贴板：这些需要新增敏感权限或系统限制（Android 10+ 后台不能读剪贴板），本版不做；如要做单独评估并让用户明确授权。
- 不做后台定时自动采集/上报；本版是 charlie 按需读取，言出通知缓冲只在内存、最多 50 条。
- 不做多屏滚动采集（`phone_collect` 那种会滚动用户主屏的动作），避免影响用户正在看的界面。
- 不做安装 APK、签名、真机推送（需要用户确认和手机连接）。
- 不改 charlie 的飞书对话路由/触发器等已有逻辑；只是新增一只工人可用的手。

## Further Notes

- 手机连接当前未在电脑上（`adb devices` 为空），所以本次只能完成代码与单测；真机验证需要手机连上并开启言出「电脑连接」。
- 若手机用局域网连接，把 `phone.mcp_url` 改成 `http://<手机IP>:8765/mcp`（言出设置里显示的端口/地址），token 仍写进 `phone-mcp-token`。
- 通知事件依赖无障碍服务处于连接状态；无障碍服务未开启时 `notifications` 返回空列表，`screen` 返回 `accessibility_unavailable`。
- 屏幕 OCR 在防截屏页面不会读取画面，只返回树里能读到的文字并标记 `protected`/`ocr_status`。
