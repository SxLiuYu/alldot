# 对标 Muse：待补齐项的真实现状

2026-12-01 对照 `docs/muse-features.md` 逐项核查代码后的结论。分清「代码能补」和「必须你本人/你的凭据才能补」，避免把打勾当成真的能用。

## 一、代码层已补齐

### 记忆提炼：模型提炼已接入（澄清）

早期文档说「记忆是规则提取、不是模型理解」，这条已过时。`src/memory/llm-extract.ts` 用模型提炼记忆（对照已有记忆防重、无候选回哨兵词），并在 `src/dispatch/local-worker.ts` 任务完成时调用：先 `extractWithModel`，失败回落 `autoExtract` 规则提取；还有 dream 整理（24 小时门槛、10 分钟节流、只合并完全重复）。默认开启，无需配置。Muse 的「自动从交互提取偏好」已对齐。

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

### 1. 飞书建/取消日程权限

代码写好了，飞书应用目前只有读权限，建/取消被拒（`scope_missing`）。
开通步骤见 [飞书日历权限开通.md](飞书日历权限开通.md)。开完发版即可用，不用改代码。

### 2. 请示卡推送到手机

现状：桥的推送循环是开着的，走微信 helper（不切桌面），但最近全部失败，日志原话：

> 当前会话里没有标记「alldot」，没发（避免发错人）

这是**故意的防误发设计**：helper 只往名字/备注带 `alldot` 标记的微信会话发消息（标记即 `config.notify.wechat_marker`）。当前微信停在别的会话，所以拒发。

要恢复推送，你本人做一件事：在微信里把那个专门的 alldot 会话名或备注改成带 `alldot` 字样，并让它停在那个会话。
我没有放宽标记匹配，因为那会降低「发错人」的保护。

另外：
- 飞书兜底通道 `notify.feishu_webhook` 为空，没配。
- ds-bot 的 `8797` 对外接口可选、之前有意关着；微信推送不依赖它，所以没有去拉它。
- 我没有做真实推送测试，避免打扰你。

### 3. 语音

`src/bridge/voice.ts` 代码齐全（百度 ASR/TTS + Edge/Whisper 兜底），但默认 `enabled=false`，因为缺两样：

- 环境变量 `ALLDOT_VOICE_API_KEY`：当前环境里没有。
- 上游接口 `https://www.sxliuyu.bond`：本机 `curl` 连不上（HTTP 000），域名或服务器要你确认。

两样齐了，把 `config.voice.enabled` 设为 true 即可。没有 key 我不会编一个。

### 4. Stripe / Shopify 商业集成

代码里完全没有，需要真实商户 API 凭据才能接。没有凭据就不写空壳，避免假功能。
alldot 现有的「购物」是靠已登录浏览器点击 + 第 4 档强制审批实现的，不是 API 集成。

### 5. 24/7 常驻

Muse 跑云端 VM，关机也在线。alldot 跑在这台电脑，关机即停。架构差异，本机补不了，靠手机随时唤起电脑缓解。

## 三、验收口径

- 代码层补齐以测试为准：`proactive.test.ts` 12/12、全量测试、类型检查、S1–S27 门禁。
- 外部依赖项以「你本人完成动作 + 真机验证」为准，代码绿不代表这些能用。
- 不要用 CI 全绿或测试全过当作这些外部项已完成的证据。
