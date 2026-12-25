# 交接文档：WorkBuddy 国内版与 charlie 控制手机端言出（2026-12-17）

## 一句话现状

言出 APK 0.1.6 已装到真机，WorkBuddy 只保留国内版，已从本机 Agent2API 账号池导入 13 个国内版账号、22 个模型，主模型 `cn:deepseek-v4.1-flash`，真机对话已回复「好」。charlie 控制手机端言出的路线已研判：**下发任务为主，只读数据核验，不做逐动作远程控屏**；charlie 侧的任务调用封装尚未实现。

## 已完成

### 言出 APK（源码 `C:\Users\user\Documents\研究\dot\allbot-src\mobile`，未提交）

- 内置 workbuddy2api-panel（MIT）的 Linux 可执行文件（arm64-v8a / x86_64），App 子进程只监听 `127.0.0.1:7863`。
- 设置 › 基本 › WorkBuddy 模型：启动/重启本机服务、WebView 面板自动注入访问密钥、浏览器 OAuth 登录、导入已有凭证、同步服务商、设主模型。
- 0.1.6 只支持国内版：
  - `WorkBuddyAuthImport.kt` 拒绝 `workbuddy.ai` / 旧国际版 `codebuddy.ai` / 显式 `realm=global`，输出 `realm=cn`。
  - `WorkBuddyConfig.json` 关闭 global 路由（`global.enabled=false`）。
  - 面板注入脚本隐藏「国际版（Global）」并强制国内版。
  - 升级时把旧国际版凭证移到 `blocked-auths`（真机上已删除），同步时过滤 `global:` 模型，主模型若指向旧国际版模型会自动改选国内版。
  - 无账号时移除残留的「WorkBuddy（本机）」服务商。
- 版本：versionCode 7 / versionName 0.1.6。
- APK：`C:\mika-copy\app\build\outputs\apk\debug\app-debug.apk`
  - 113,106,726 字节，SHA-256 `15190f287fef3871dcc559d786653564defccd4fa1c6f0080b575a17b562a838`
  - 已复制到 `C:\Users\user\Downloads\mika-0.1.6.apk`
  - 公网 `https://relay.example.com/mika/mika-0.1.6.apk`；`update.json` 已更新为 0.1.6。
- 单测：`WorkBuddyAuthImportTest` 6/6、`WorkBuddyConfigTest` 3/3；`clean :app:assembleDebug --offline` 成功（2 分 8 秒）。
- 构建环境：`JAVA_HOME=C:\Users\user\.jdks\jdk-17.0.21+9`；必须在 ASCII 路径 `C:\mika-copy` 构建。

### 真机上的 WorkBuddy 状态

- 手机：小米 HyperOS，型号 2407FRK8EC，arm64；无线调试通过 mDNS 连接（实际端口会变，33675 已拒绝过）。
- 0.1.6 已安装，旧国际版账号（`workbuddy-20cddedc-...`，domain `www.codebuddy.ai`）已移出并删除；`auths` 目录现有 13 个国内版账号。
- 账号来源：本机 Agent2API 数据库 `C:\Users\user\.agent2api\agent2api.db`（`accounts.data` 为 `enc1:` AES-GCM 密文，密钥 `C:\Users\user\.agent2api\account.key`，32 字节原始 key，12 字节 nonce）。导出 13 个 `www.codebuddy.cn` 账号（accessToken 到期 2027-01-07/08）；跳过 1 个过期、4 个没有令牌。临时导出文件和手机下载目录已清理。
- 当前：已登录账号 13 个，模型 22 个，主模型 `cn:deepseek-v4.1-flash`。
- 真机对话实测：发送「只回答一个字：好」，回复「好」；服务日志 `cn:deepseek-v4.1-flash | stream | 200 | 131****4675(af433c35) | TTFB=1528ms | tok=59`。
- 面板实测：添加账号只显示「国内版（CN）」；生成链接 `realm=cn`，指向 `https://copilot.tencent.com/login?...`，能跳系统浏览器。

### 研判（只做了分析，没有实现）

- 文档：[研判-charlie控制手机端言出-20261217.md](C:\Users\user\Documents\研究\dot\docs\研判-charlie控制手机端言出-20261217.md)
- 结论：charlie 通过言出已有的 MCP 任务工具 `mika_run_task / mika_wait_task / mika_task_status / mika_steer_task / mika_answer / mika_cancel_task / mika_list_tasks` 下发任务；用现有只读 `phone` 手和 `query_phone` 取数据/核验；不做逐动作直接控制 App 的远程控屏。
- 关键证据：
  - `allbot-src/mobile/core/.../mcp/McpTaskTools.kt:23,41-82,176-183`：任务工具与「交给手机 Mika」的设计意图。
  - `core/.../remote/RemoteTaskService.kt`：`goal`/`conversation`、等待、回答、steer、取消；付款/确认不能经 MCP 批准。
  - `core/.../remote/RemoteTasks.kt`：`waiting_on_phone` / `waiting_for_answer` 状态。
  - `app/.../task/RemoteTaskHub.kt`：任务走手机原任务服务并在手机上留对话。
  - `build/dot-core/src/hands/phone.ts:40-53`：charlie 目前只有 5 个只读动作；`phone-mcp.ts` 默认超时 30 秒，`mika_wait_task` 最长 50 秒，需要单独处理。
- charlie 侧缺口：没有引用任何 `mika_run_task` 等任务工具的代码；需要新增任务调用封装、审批闸门和超时策略。

## 下一步（新会话直接接）

1. ~~**charlie 实现手机任务动作**~~（2026-12-17 已实现，未真机验）：新增 `phone_task` 工具，动作 `run / status / wait / answer / steer / cancel / list`；只读三动作 1 档放行，写四动作每次出卡（审批策略 always，不吃自动同意）；验收见 `docs/验收-手机任务动作-20261217.md`。原要求：复用 `build/dot-core/src/phone-mcp.ts` 的 `createPhoneMcpClient` 和 token 文件；任务类动作不能沿用 `phone_readonly` 的 1 档自动放行，要按高风险走审批；`wait` 限 20 秒内。
2. **接通手机 MCP 数据通道**（真机尚未做）：
   - 手机开 USB 电脑连接：`adb shell am start-foreground-service -n com.suoshou.yide/com.wangzan101.mika.mcp.McpService -a com.wangzan101.mika.mcp.USB_ON`
   - `adb forward tcp:8765 tcp:8765`
   - `node build/tools/import-phone-token.mjs --adb <adb路径>` 写 `~/.allbot/dot/phone-mcp-token`（不打印 token）
   - 确认 charlie 配置 `phone.enabled=true`、`mcp_url=http://127.0.0.1:8765/mcp`、`token_file=~/.allbot/dot/phone-mcp-token`
   - 重启 charlie 网关需用户同意，用 `C:\Users\user\.allbot\gateway.cmd` 或 `build/tools/dot-up.ps1`
3. **端到端验证**：先用只读 5 动作；再 `mika_run_task("打开设置")` 看状态到 done；测追问回答、运行中 steer、取消、锁屏唤醒、USB 断开重连。
4. **24/7 连接**：USB 依赖 adb forward，无线调试断开就断；需要评估局域网 `http://<手机IP>:8765/mcp` 或 relay 配对。

## 约束与坑

- 不要打印/提交 accessToken、refreshToken、API Key、`phone-mcp-token`；Agent2API 解密只在本地临时目录，用完删除。
- 不要 commit/push（除非用户明确要求）；不要改真实 `~/.allbot` 配置/账本/记忆、不要重启网关，除非用户同意。
- 只保留国内版 WorkBuddy；不要重新导入 `workbuddy.ai` / `codebuddy.ai` / `realm=global` 凭证。
- 言出源码真源在 `allbot-src/mobile`；构建复制到 `C:\mika-copy`，不要在中文路径跑 Gradle/protoc。
- 手机无线调试端口会变，优先用 `adb mdns services` 或 `adb devices -l` 的 mDNS serial，不要死守 33675。
- 手机输入法测试后已恢复 `com.iflytek.inputmethod.miui/.FlyIME`。
- 旧国际版凭证本地文件仍在 `C:\Users\user\Downloads\workbuddy-auth\`（手机端已删），是否删除由用户定。

## 相关文档

- `docs/方案-WorkBuddy集成进言出APK-20261217.md`
- `docs/验收-WorkBuddy集成进言出APK-20261217.md`（含真机 0.1.6 实测段）
- `docs/研判-charlie控制手机端言出-20261217.md`
- `docs/INDEX.md`
