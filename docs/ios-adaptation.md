# 言出（charlie）iOS 适配：PWA + 快捷指令

日期：2026-12-24
范围：第一批落地 T1–T4（PWA 登录壳、语音/TTS、布局与前台刷新、快捷指令接口）。
公网入口：`https://relay.sxliuyu.bond/dot`（Caddy 剥掉 `/dot` 前缀后到本机桥 `127.0.0.1:8799`）。
配套盘点与后续原生 SwiftUI 方案见 `.scratch/ios-adaptation/plan.md`。

> 本文不含真实 token。任何把 token 写进截图、分享链接或公开仓库的做法都要避免。

## 1. 拿桥 token（只在电脑上操作）

桥 token 在电脑的 `C:/Users/1/.allbot/dot/bridge-token`（一行，首尾空白去掉）。在电脑上自己读，别复制给他人，也别写入文档/日志。

- 轮换：`POST /api/token/rotate` 会写回该文件并让旧 token 立即失效；轮换后必须同步更新主屏 PWA 与全部快捷指令里的令牌。
- 鉴权顺序（服务端 `token.ts`）：`x-dot-bridge-token` → `Authorization: Bearer` → `?token=` → `Cookie: dot_bridge_token`。四个都是同一把桥 token。
- 免鉴权仅 `/health`、`/a/<单号>`、`/xz`、`/xiaozhi/lan-heartbeat`、`/chat` 与 PWA 静态资源（`/manifest.webmanifest`、`/sw.js`、`/icon-192.png`、`/icon-512.png`）。`/api/*`、`/mcp`、`/bridge/*`、`/artifact/*`、`/` 全部要鉴权。

## 2. iPhone 安装 PWA（Safari → 主屏）

1. 确认电脑桥在线、隧道保活正常：浏览器打开 `https://relay.sxliuyu.bond/dot/health` 返回 200。
2. iPhone **Safari** 打开专属链接：`https://relay.sxliuyu.bond/dot/chat?token=<桥 token>`（`<桥 token>` 换成电脑上的真实值；这是唯一一次把 token 放进 URL）。
   - 服务端校验通过后种 `dot_bridge_token` Cookie（`HttpOnly; SameSite=Lax; Max-Age=2592000` 即 30 天；HTTPS 下加 `Secure`；局域网 http 调试按请求协议决定），前端把 token 存进 `localStorage['dot-bridge-token']` 并用 `history.replaceState` 清掉网址里的 `?token=`，避免留在历史记录或分享文本里。
3. 点 Safari 分享按钮 →「添加到主屏幕」→ 完成。
4. 从主屏图标打开「charlie」。iOS 主屏 Web App 与 Safari 的 Cookie/localStorage 不共享，首次会看到「连接言出」登录页：粘贴第 2 步的专属链接或桥 token → 点「登录」。之后重启手机也不用重输。
5. 令牌失效或轮换后，页面会在 401 时弹回登录页，重新粘贴新令牌即可，不需要再重新添加主屏图标。
6. 用错误的 `?token=...` 链接打开时，页面只提示「链接令牌不对」，不会覆盖这台设备已保存的有效登录；粘贴不含 `?token=` 的普通网址会提示「链接里没有 token」，不会把整条 URL 当令牌保存。

**登录页输入安全**：输入框是密码框，提交后立刻清空；token 只写 `localStorage`，不回显到页面、标题或 URL，不打印到日志。所有 API 请求带 `x-dot-bridge-token` 头。

**功能**：文本问答、派任务、任务列表/详情、审批同意/拒绝、成本/设置、语音录音上传、TTS 朗读、体检/一键修。

**语音与 TTS（iOS）**：

- 前端不再用 `v.enabled && v.key_present` 判定，改认 `/api/voice/status` 的 `asr`/`tts`（`local` 与 `upstream` 都算可用）。只开本地免费引擎（whisper + edge-tts，没配 key）也能录音转写和朗读。
- `MediaRecorder` 优先 `audio/webm;codecs=opus`，iOS 回退 `audio/mp4`；上传 `Content-Type: audio/mp4` + `x-voice-filename: voice.m4a`，服务端已映射 m4a。识别结果自动填进输入框并发送。
- iOS Safari 没有 `SpeechRecognition`，自动走录音上传路径；有 Web Speech 的桌面浏览器仍走浏览器识别。
- 首次点发送/麦克风时会用静音音频在用户手势内解锁播放；自动朗读仍可能被 iOS 拦，此时会提示「点消息旁的 🔊 再播一次」，不会静默失败。
- 录音时长上限按 `/api/voice/status` 的 `limits.max_asr_seconds` 自动截断（默认 58 秒减 2 秒）。

**布局与刷新**：`100dvh` + 顶部 `env(safe-area-inset-top)` + 底部 `env(safe-area-inset-bottom)`；输入框聚焦与键盘弹出时滚动可见；`visibilitychange` / `pageshow` 回前台立即刷新消息、审批、任务、体检与成本，不等后台冻结的定时器。

## 3. 四条快捷指令（Siri / 快捷指令 App）

基址 `https://relay.sxliuyu.bond/dot`。四条都走桥 token 鉴权，**不放无鉴权入口**。

通用请求头（每条都要加）：

```text
Content-Type: application/json
x-dot-bridge-token: <桥 token>
```

在快捷指令 App 里用「获取 URL 内容」动作：打开「显示更多」→「自定义请求体」填 JSON、添加上面两个「标头」；把令牌放在「文本」动作里或钥匙串快捷指令，避免明文出现在共享链接中。返回 JSON 后用「获取字典值」取 `text` 或 `spoken`，接「朗读文本」/「显示结果」。

### 3.1 问言出（只回答）

- 方法/URL：`POST https://relay.sxliuyu.bond/dot/api/shortcut/ask`
- Body 模板：`{"text":"<听写结果>"}`
- 返回：`{"ok":true,"kind":"answer","text":"…","spoken":"…","task_id":null}`
- 朗读 `spoken`（或 `text`）。由现有统一消息入口分流，纯问句走直答；动作句会自动建任务并返回受理语。
- **快捷指令通道不会主动推回任务结果**：派任务后要主动用「查进度」或看飞书通知，别指望 Siri 稍后播报结果。

### 3.2 派任务

- 方法/URL：`POST https://relay.sxliuyu.bond/dot/api/shortcut/ask`
- Body 模板：`{"text":"把下载文件夹里的 PDF 按月份归档"}`
- 返回：`{"ok":true,"kind":"task","text":"已受理，结果请在言出里查看或用查进度","spoken":"已受理，结果请在言出里查看或用查进度","task_id":"<任务号>"}`
- 说明：带动作词的句子由统一消息入口建任务，不阻塞等完成；`task_id` 可存进提醒事项，或交给「查进度」。**结果不会主动推回快捷指令**，请主动查进度或在飞书看通知。如需重试同一句，可显式传 `"message_id":"ios-<固定键>"`，桥会把同一个 `message_id` 原样转发给网关（是否去重由网关决定，本桥不保证服务端去重）。

### 3.3 查进度

- 方法/URL：`GET https://relay.sxliuyu.bond/dot/api/shortcut/status`
- 可选参数：`?task_id=<任务号>` 查单个任务进度卡
- 返回：`text/plain; charset=utf-8` 一行中文（在跑任务数、待批数、最近完成/进度卡摘要），可直接「朗读文本」。
- 例：`3 个任务在跑；最近一个：整理桌面；1 个待批；先批：删除旧文件`。

### 3.4 审批

- 查待批：`GET https://relay.sxliuyu.bond/dot/api/approvals`（GET，Headers 同上），返回 `{"ok":true,"items":[...]}`，每条含 `id`、`taskId`、`title`、`summary`、`tier`、`createdAt`、`expiresAt`、`expired`、`proposal`（没有 `status` 字段）。
- 同意/拒绝：`POST https://relay.sxliuyu.bond/dot/api/approvals/answer`
  - Body 模板：`{"id":"<批单 id>","answer":"agree"}`（拒绝用 `"reject"`）
  - 返回 JSON，`{"ok":true,...}` 或错误原因。
- 建议：快捷指令先展示摘要，确认只有 1 条待批再发同意/拒绝，**不要做无确认的自动同意**。也可以直接点飞书卡片里的 `/dot/a/<单号>` 免 token 一键审批链接（HMAC 签名，仅对该单该决定有效）。

### 触发与超时

- Siri 短语：「嘿 Siri，问言出 …」「给电脑派活」「电脑在干嘛」「批一下」。也可绑轻点背面、主屏小组件或快捷指令自动化。
- 「获取 URL 内容」默认超时较短；问答类最长等 70 秒左右，超过会超时，建议改用「派任务 + 查进度」两段式。
- 错误码：`401` 缺/错 token（更新快捷指令里的令牌）；`400 bad_text` 空文本或超长；`400 bad_task_id` 查进度的 `task_id` 过长；`502/503/504` 大脑不可用/网关未通/超时（含**未知 `task_id` 的 `GET /api/shortcut/status`**，返回 502 且 `spoken` 里带「没有任务 …」的原因），响应里 `text`/`spoken` 是给人看的一句话。
- 锁屏状态下涉及网络请求的快捷指令通常需要先解锁 iPhone（iOS 限制）。

## 4. iOS 能力边界（别按 Android 言出预期）

| Android 言出能力 | iOS 现状 |
|---|---|
| 被控端：无障碍跨 App 自动点击、虚拟屏/接管、读通知/电话、沙箱 shell、自更新 | **不可用**。iOS 没有对应 API；charlie 不能远程操作 iPhone |
| 后台常驻离线唤醒（Vosk）、后台 AgentLoop | **不可用**。Siri 短语、快捷指令、小组件、轻点背面替代入口；执行与任务循环仍在电脑 |
| 本地语音/TTS | 录音上传到电脑 whisper、电脑 edge-tts 合成 MP3 回传；TTS 首次播放需用户手势解锁 |
| 推送通知 | 沿用飞书 App 机器人推送审批/结果；快捷指令通道不主动推回任务结果（用查进度或飞书通知）；Web Push（iOS 16.4+ VAPID）与 APNs 未实现 |
| 深链/分享到言出 | PWA 无法可靠注册 `mika://` 或 Web Share Target；用主屏图标与快捷指令代替 |

一句话定位：**iOS 是入口客户端，大脑和被控端能力都在电脑上**。

## 5. 代码与验证

- 后端：`build/dot-core/src/bridge/server.ts`（PWA 外壳免鉴权白名单、`/api/shortcut/*` 注册）、`token.ts`（Cookie 30 天 + Secure/SameSite=Lax）、`shortcut-routes.ts`（参数/响应映射与状态文本格式化）、`sw.js`、`manifest.webmanifest`、`chat.html`。
- 测试：`mobile-routes.test.ts`、`shortcut-routes.test.ts`、`chat-bridge-api.test.ts`、`chat-page.test.ts`、`token-rotate.test.ts`、`routes.test.ts`。
- 验证命令（仓库根）：
  - `node build/tools/run-tests.mjs --only mobile-routes`
  - `node build/tools/run-tests.mjs --only shortcut`
  - `node build/tools/run-tests.mjs --only chat-page`
  - `node build/tools/run-tests.mjs --only chat-bridge-api`
  - `node build/tools/run-tests.mjs --only token`
  - `node build/tools/run-tests.mjs --only routes.test`
  - `node build/tools/run-tests.mjs --tsc`（需本机设置 `TSC=<typescript/bin/tsc>`；bridge 目录无类型错误，dispatch 目录有 5 条存量错误）
- **未在 iPhone 真机实测**：主屏独立存储、麦克风每次启动授权、TTS 自动播放策略、快捷指令超时与 Siri 朗读需真机确认。本轮所有结论来自后端自动化测试与前端静态语法检查。
