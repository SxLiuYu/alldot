# 对标 Muse：待补齐项的真实现状

2026-12-01 对照 `docs/muse-features.md` 逐项核查代码后的结论。分清「代码能补」和「必须你本人/你的凭据才能补」，避免把打勾当成真的能用。

## 一、代码层已补齐

### 记忆提炼：模型提炼已接入（澄清）

早期文档说「记忆是规则提取、不是模型理解」，这条已过时。`src/memory/llm-extract.ts` 用模型提炼记忆（对照已有记忆防重、无候选回哨兵词），并在 `src/dispatch/local-worker.ts` 任务完成时调用：先 `extractWithModel`，失败回落 `autoExtract` 规则提取；还有 dream 整理（24 小时门槛、10 分钟节流、只合并完全重复）。默认开启，无需配置。Muse 的「自动从交互提取偏好」已对齐。

### 邮箱读取与邮件触发（2026-12-01 新增，代码已补）

新增 `email` 手：`email list` / `email read` 走 IMAP（第 1 档只读），`email send` 走 SMTP（第 4 档请示卡，纯文本）。凭据从 `~/.allbot/dot/email.json` 读取，读写分开设；未配置时如实说未配置，密码不进账本参数、日志或仓库。主动监控新增 email 触发器：首次记 UID 基线，新 UID 才派任务，每轮最多 5 封；taskTemplate 支持 `{{uid}}` / `{{subject}}` / `{{from}}` / `{{date}}` 插值。默认关，`config.proactive.enabled=true` 且显式配置 enabled 的 email 触发器才轮询。真邮箱未连，待用户配置凭据后验证（见 [外部依赖待补清单.md](外部依赖待补清单.md)）。

### 网页变化监控（原为 TODO 空壳）

`src/proactive/index.ts` 的 `web_change` 之前是 `// TODO ... return false`，永不触发。现已实现：

- `fetch` 抓 URL（15 秒超时，可注入 `fetchImpl` 供测试），算内容 SHA-256。
- 首次抓取只记基线不触发；后续内容变化才触发，同一版本不重复触发。
- 非 2xx 不触发、不污染基线；哈希写进 `triggers.json`，重启后接着比。
- 测试：`src/proactive/proactive.test.ts` 12/12。

加触发器的方式（在 `~/.allbot/dot/triggers.json` 里，或用 `ProactiveMonitor.add()`）：

```json
{
  "name": "盯着某页面", "type": "web_change", "enabled": true,
  "condition": { "url": "https://example.com/watch" },
  "taskTemplate": "页面内容变了，去看发生了什么", "cooldownSec": 300
}
```

## 二、必须你本人/你的凭据才能补齐（代码层绕不过）

### 1. 飞书建/取消日程权限 ✅ 已开通并真机验证

飞书写权限（`calendar:calendar` / `calendar:event`）已于 2026-12-01 开通并发布版本。真机验证：派 `feishu create` 建测试日程、用 `events` 查到、用 `cancel` 取消，三步全返回 code 0，测试日程已自动取消无残留。建/取消日程仍走第 4 档请示卡，需要你点头。开通步骤留档见 [飞书日历权限开通.md](飞书日历权限开通.md)，以后换应用或重建权限时照做。

### 2. 请示卡推送到手机

现状：桥的推送循环是开着的，走微信 helper（不切桌面）。历史上曾因会话里没有标记拒发，日志原话：

> 当前会话里没有标记「charlie」，没发（避免发错人）

这条日志是旧状态，2026-12-01 真机只读复核已改观（见下）。

这是**故意的防误发设计**：helper 在最近 8 条消息的文本里找 `charlie` 标记（标记即 `config.notify.wechat_marker`，支持 `|` 多候选）。它读消息文本，不读会话名/备注。真机已确认当前会话最近消息命中 `charlie`，helper 会放行；没做真实推送以免打扰你。

要恢复推送，你本人做一件事：在目标微信会话里发一条含 `charlie` 字样的消息，并让微信停在这个会话。
我没有放宽标记匹配，因为那会降低「发错人」的保护。

另外：
- 飞书兜底通道 `notify.feishu_webhook` 为空，没配。
- ds-bot 的 `8797` 对外接口可选、之前有意关着；微信推送不依赖它，所以没有去拉它。
- 我没有做真实推送测试，避免打扰你。

### 3. 语音 ✅ 已改本地免费引擎，不再必须配 key

2026-11-26 首次接入走外部上游（`CHARLIE_VOICE_API_KEY` + `https://www.example.com`），但 key 不在本机、上游也连不上。2026-12-01 按用户决定改为本地免费引擎，不再依赖外部 key/服务器：

- `config.voice.enabled=true` 即启用；没配 key 时 `bridge/server.ts` 自动走 `local-voice.ts`（子进程跑 `build/tools/local-voice.py`）：TTS=edge-tts `zh-CN-XiaoxiaoNeural`，ASR=faster-whisper small int8 CPU。
- 真机端到端通过：TTS 出 17568 字节 mp3，ASR 把该 mp3 识别回「你好，这是本地语音测试。」，端到端 895/895（2026-12-01 最终实测，含本轮工作区改动）。
- 模型从 hf-mirror 下载（约 500MB，已在 `~/.cache/huggingface`）。音色用 `CHARLIE_TTS_VOICE` 覆盖，模型用 `CHARLIE_ASR_MODEL` 覆盖，python 路径用 `CHARLIE_VOICE_PYTHON` 覆盖。
- 优先级：显式注入 > 配了 key 的在线上游 > 本地免费引擎；两边都不行才让前端走浏览器 Web Speech。

原「必须配 key 才能开语音」的说法已作废。

### 4. Stripe / Shopify 商业集成（按用户决定取消，不作差距）

用户 2026-12-01 明确：不用国外购物软件，只用大陆平台。代码里不接国外商户 API，不写空壳假功能。
charlie 现有的「购物」是靠已登录浏览器点击 + 第 4 档强制审批实现的，不是 API 集成。

### 5. 邮箱凭据（待用户配置）

邮箱账号密码/授权码只能用户本人填。`~/.allbot/dot/email.json` 示例只有占位值，真凭据不进仓库。代码层已实现 list/read/send 与邮件触发器，未连真邮箱。见 [外部依赖待补清单.md](外部依赖待补清单.md)。

### 6. 24/7 常驻

Muse 跑云端 VM，关机也在线。charlie 跑在这台电脑，关机即停。架构差异，本机补不了，靠手机随时唤起电脑缓解。

## 三、验收口径

- 代码层补齐以测试为准：主动监控相关测试（`proactive.test.ts` 网页变化 12/12、邮件 12 封连续 tick 全部补派）、全量测试 895/895（2026-12-01 最终实测，含邮箱等本轮工作区改动，已全部计入）、类型检查、S1–S27 门禁。
- 外部依赖项以「你本人完成动作 + 真机验证」为准，代码绿不代表这些能用。
- 不要用 CI 全绿或测试全过当作这些外部项已完成的证据。
- 已真机验证的外部项：飞书写权限（建/查/取消全 code 0）、微信 charlie 标记、本地免费语音（edge-tts + whisper）。待用户配置：邮箱凭据。按用户决定取消：国外商户 API。架构差异不做：24/7 常驻。
