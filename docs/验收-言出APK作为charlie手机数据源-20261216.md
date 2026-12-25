# 验收：言出 APK 作为 charlie 手机数据源（2026-12-16）

## 结论

两侧代码与离线测试都已完成：言出 APK 新增 3 个只读手机数据 MCP 工具（屏幕/应用/通知），charlie 新增 `phone` 只读手（5 个动作）和直答只读工具 `query_phone`，并配了 token 导入脚本。charlie 全量测试 2343/2343、`tsc` 0 错；言出 `McpPhoneDataToolsTest` 7/7、`:app:compileDebugKotlin` 通过。**手机当前没连电脑（`adb devices` 为空），真机联调没做**；没有装 APK、没改真实 `~/.allbot` 配置/账本/服务、没有 commit/push。

## 交付内容

### 言出 APK（`allbot-src/mobile`，未提交）

- `core/.../phone/PhoneData.kt`：`PhoneDataPort` 接口与数据类；错误用 `PhoneDataException(code, message)`。
- `core/.../mcp/McpPhoneDataTools.kt`：新增只读工具
  - `mika_phone_screen`（`ocr` 默认 true、`elements` 默认 false、`max_chars` 200..20000 默认 8000）
  - `mika_phone_apps`（`query` 最多 100 字符、`limit` 1..500 默认 200）
  - `mika_phone_notifications`（`limit` 1..50 默认 20、`since_ms` ≥ 0）
- `core/.../mcp/McpTaskTools.kt`：可选参数 `phoneData: PhoneDataPort? = null`；不传时工具表与原来完全一致。
- `core/.../remote/RemoteEndpoints.kt`：`phoneData` 只挂在带 `deviceAccess` 的 surface；`deviceAccess=false` 时看不到也调不到手机数据工具。
- `app/.../mcp/McpRuntime.kt`、`MikaApp.kt`：把 `AndroidPhoneData` 接进 MCP 运行时（只加了这一处，没动前序未提交的 Charlie 改动）。
- `app/.../phone/AndroidPhoneData.kt`：
  - 先用 `ScreenReader.topPackage` 取前台包名并查 `appAccess.denial(pkg)`，被禁用直接拒绝，再读无障碍树。
  - 每次 `screen` 都试一次 `takeMainScreenshot()` 判防截屏（`ocr=false` 也判，只回收位图、不认字）；`ocr=true` 且树文字不够时才走本机 OCR（4 秒超时）。
  - 应用列表用 `launchableApps` 过滤；通知读 `ScreenAccessibility` 内存缓冲。
- `app/.../cap/phone/a11y/ScreenAccessibility.kt`：无障碍服务在内存里保留最近 50 条通知（跳过 Mika 自己、同包名+标题+正文 3 秒去重），重启清空，不落盘。
- `core/src/test/.../McpPhoneDataToolsTest.kt`：7 条单测。
- `docs/mcp.md`：新增「只读手机数据」一节（参数、门口口径、不新增权限）。

### charlie（`build/`，未提交）

- `build/dot-core/src/phone-mcp.ts`：共享手机 MCP 客户端（默认地址/令牌路径常量、token 每次现读、按 token 变化重建 client、记住历史 token 脱敏、保留手机侧错误码如 `app_blocked`）。
- `build/dot-core/src/hands/phone.ts`：`phone` 手（动作 `status/screen/apps/notifications/calls`，全部只读，闸门 1 档 `phone_readonly`，`dataClass` 存在或 deny/human 时不放行）；中文摘要（`calls` 按真实 `mika_call_state` 字段输出）；参数裁剪与限幅；query 按 100 字符截断；非布尔 `ocr/elements` 回默认值。
- `build/dot-core/src/reply/phone-query.ts`：直答只读工具 `query_phone`，与 `phone` 手共用客户端与摘要，失败折成 `手机查询失败：<错误码>：<说明>`，不泄露 token。
- 配置：`config.ts` 新增 `phone: { enabled, mcp_url, token_file }`（默认开、`http://127.0.0.1:8765/mcp`、`~/.allbot/dot/phone-mcp-token`）；`config.example.json`、`config-schema.ts`、`allbot.plugin.json` 同步。
- 注册与闸门：`hands/hand-tool.ts`、`hands/hand.ts`（`DOT_HAND_TOOL_NAMES` 加 `phone`，`HandCode` 加 `disabled`）、`hands/index.ts`（导出与 `IDENTITY_TRACKED_TOOLS`）、`dot-core/index.ts`（按 `config.phone.enabled` 注册手并接直答 runner）、`gate/judge.ts`（`phone-mcp-token` 进凭据文件保护）。
- `build/tools/import-phone-token.mjs`：从言出 USB 连接信息 JSON（adb 读或 `--file`）只把 token 写入 `phone-mcp-token`，不打印 token；3 条单测。
- 测试：`phone.test.ts`、`phone-query.test.ts`、`import-phone-token.test.mjs`、`config.test.ts`、`gate.test.ts`、`index.test.ts` 相应更新。

## 测试读数

| 检查 | 结果 |
| --- | --- |
| charlie 全量 `node build/tools/run-tests.mjs --summary-only` | 2343/2343 通过，exit 0 |
| charlie `--tsc` | 通过，exit 0 |
| charlie `--only phone` | 15/15 通过（phone 手 + query_phone + 导入脚本） |
| 言出 `:core:test --tests '*McpPhoneDataToolsTest*'`（ASCII 副本） | 7/7 通过，0 失败 |
| 言出 `:app:compileDebugKotlin --offline`（ASCII 副本） | BUILD SUCCESSFUL |
| 言出全量 `:core:test` | 之前跑过：2925 条中 36 条失败，均为原有 Windows sandbox/symlink 用例问题，与本次改动无关（本次只跑定向用例） |

## 两轴审查结果与修复

按 Matt Pocock `code-review` 的 Spec / Standards 两轴审查：

### Spec 轴（4 处偏差 + 补充项）

1. **先读树再查应用访问** → 已改为先 `ScreenReader.topPackage` 查 `denial`，被禁直接拒绝、不读树。
2. **`ocr=false` 时不检测防截屏** → 已改为每次 `screen` 都截图判 Secure（`ocr=false` 时只回收位图），`protected`/`ocr_status` 口径一致。
3. **错误码丢失** → `phone-mcp.ts` 从 `app_blocked: …` 前缀或 JSON `error` 字段提取原错误码；`phone` 手落 `errorCode`，`query_phone` 文案带错误码；测试覆盖 3 种错误。
4. **`calls` 摘要直接输出原始 JSON、假数据形状不符** → 按 `AndroidPhoneCallPort.state()` 真实字段（`phase`/`direction`/`number`/`call_id`/`detail`/`enabled`/`helper_connected`/`ai_active`/`auto_answer`/`credentials_configured`/`sims`/`sims_detail`）输出中文摘要；测试假数据改为真实形状。
5. **scope creep**：`query_phone` 与 `import-phone-token.mjs` 是方案外补充 → 已写入方案文档「额外补齐」，并在本文档列明。
6. **`query_phone` 硬编码默认地址/路径** → 已改为统一从 `phone-mcp.ts` 取默认值。
7. **非布尔 `ocr` 静默变 false** → 只认布尔与 `"true"/"false"`，其他回默认值。
8. **`query` 未按言出 100 字符上限裁剪** → 已按码点截到 100。
9. **缺验收报告** → 本文件。

### Standards 轴（无硬性违规；判断题已处理）

- `phone.ts` 与 `phone-query.ts` 的 token 读取/client 重建/脱敏/JSON 解析重复 → 抽到 `src/phone-mcp.ts`。
- 默认地址/token 路径四处重复 → 统一为 `PHONE_DEFAULT_MCP_URL` / `PHONE_DEFAULT_TOKEN_FILE`（`config.ts`、`phone.ts`、`phone-query.ts`、`import-phone-token.mjs` 共用）。
- `redact` 只抹当前 token → 改为记住本次进程见过的所有 token（含轮换前旧值）。
- `validatePhoneRequest` 恒返 null 的投机泛化 → 删除。
- `import-phone-token.mjs` 的 `mode 0o600` 在 Windows 无效 → 加注释说明（POSIX 生效，Windows 走用户目录 ACL）。
- `AndroidPhoneData` 过滤后 `secret` 恒 false → 明确写 `false` 并加注释。
- `McpPhoneDataTools.stringArg` 报错写死 `query` → 改为 `$key`。
- `ScreenAccessibility` 无条件记录通知历史属隐私取舍 → 保持只存内存、最多 50 条、跳过自身、重启清空，已写进 `docs/mcp.md`。
- `phone.test.ts` 头注释条数 → 已改正。

## 未验证项与限制

- **真机未验证**：手机没连电脑，`adb devices` 为空；以下需要手机连上后做：
  1. 手机开言出「电脑连接」USB 方式，电脑执行 `adb forward tcp:8765 tcp:8765`；
  2. 执行 `node build/tools/import-phone-token.mjs` 写入 token（或手动把 token 写入 `~/.allbot/dot/phone-mcp-token`）；
  3. 重启网关（需用户点头）后在 charlie 用 `phone` 手 / 直答 `query_phone` 分别调 `status/screen/apps/notifications/calls`，核对读数与手机实际状态一致；
  4. 在言出「应用访问」禁用某 App，确认 `screen` 返回 `app_blocked`。
- 需要重新打包/安装带本次改动的言出 APK 才会在手机上出现新 MCP 工具；本次没有装 APK。
- 没改真实 `~/.allbot/dot/config.json`（新字段缺省即生效）与 `phone-mcp-token` 文件；没改真实账本/记忆。
- 不读短信、联系人、系统通话记录、定位、相册全量、剪贴板；不新增 Android 权限。
- 通知缓冲只在无障碍服务内存里，重启手机/服务后清空；无障碍未开时 `notifications` 返回空列表、`screen` 返回 `accessibility_unavailable`。
- 局域网连接时把 `phone.mcp_url` 改成 `http://<手机IP>:8765/mcp`，token 仍写进 `phone-mcp-token`。
