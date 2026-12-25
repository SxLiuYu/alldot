# charlie 产品功能文档

> charlie = allbot + ds-bot + ZCode 的合成体。本地优先的个人 AI Agent 系统。
> 代码仓库：`SxLiuYu/charlie`

## 产品定位

charlie 是一个跑在本机的个人 AI 助手。它能操作你的电脑（桌面、浏览器、文件、微信、飞书），自动完成任务，记住你的偏好，并且权限完全在你手里。核心理念：**你的电脑、你的数据、你的控制权。**

## 系统架构

```
用户（浏览器/微信/飞书/命令行）
        │
        ▼
  Bridge (8799)  ←── token 认证
        │
  ┌─────┴──────┐
  │  派发器     │  ←─ SQLite 账本（12 张表，单一写入口）
  │  调度器     │
  └─────┬──────┘
        │
  ┌─────┴──────────────────────────┐
  │  本机工人（local-worker）       │
  │  模型调用 → 工具派发 → 结果回收 │
  └─────┬──────────────────────────┘
        │
  ┌─────┴─────────────────────────────┐
  │  手（Hands）                      │
  │  files / desktop / browser /      │
  │  wechat / feishu / email / practice│
  └───────────────────────────────────┘
```

### 六个常驻服务

| 服务 | 端口 | 用途 |
|---|---|---|
| Gateway | 18789 | allbot 主网关 |
| Bridge | 8799 | 对外 API（MCP 协议） |
| Windows-MCP | 8000 | Windows 桌面控制 |
| Playwright (logged) | 8931 | 已登录浏览器 |
| Playwright (clean) | 8932 | 干净浏览器 |
| WeChat MCP | 8933 | 微信操作 |

## 核心功能

### 1. 任务调度与执行

- **brain_task**：外部通过 MCP 创建任务，自动排队、派发、执行
- **自动拆里程碑**：任务没拆步骤时，用模型自动拆成 3-5 个里程碑
- **断点续跑**：会话超时（默认 600000ms）后保留检查点，用户调 `/tasks/<id>/resume` 时注入续跑提示词（最多 3 次）。续跑只是提示词，不保证自动跳过已完成的步骤；检查点里的 artifacts 当前为空，不要当作中间产物可读
- **超时控制**：默认 2 小时超时，可配置
- **防打转**：同一动作重复 2 次换做法，4 次强制收尾
- **硬失败处理**：权限不足等硬错直接停，不让模型硬试
- **审批收口（2026-12-01）**：桥上点「拒绝/失效」也走与网关同一个 `resumeAfterDecision`，任务转 cancelled；有其他未决审批时继续等。调度器每轮把 rejected/revoked 纳入补偿，幂等不重复写事件
- **停止完整进程树（2026-12-01）**：Windows 停止统一用 `taskkill /T /F`，健康超时、关停、组件循环都走 `killGroup`，不留占端口的子进程；非 Windows 用进程组信号
- **后台只读调研并行（2026-12-02）**：`delegate` 的 `agent:"explore", background:true` 最多 3 个并行、8 个排队；排队项轮到时自动启动，`subagent_stop` 能取消排队项；父任务收工会把排队中的全部启动；子任务终态落账本并撤回后台无人可点的审批卡。explore 的判档覆盖所有手（tier ≥ 2 一律 deny），后台不会为写动作出审批卡。同一父任务里同一件调研跨 epoch 重写也认得出，已完成则直接回结论

### 2. 七只手（Hands）

| 手 | 能力 |
|---|---|
| **files** | 读/写/建/删文件和目录，根目录白名单 |
| **desktop** | 点击/输入/截图/窗口管理，原生 API 优先 |
| **logged_browser** | 已登录浏览器：填表/点击/导航/截图，带登录态 |
| **clean_browser** | 干净浏览器：无痕操作 |
| **wechat** | list/messages/read 读当前会话，chats 列历史库全部会话，history 按会话名 + 时间范围读历史消息（带时间戳/发送者/是否本人），screenshot 截图；send/commit 发消息走请示卡 |
| **feishu** | calendars/events/chats/messages 只读；create 建日程、cancel 取消日程走 4 档请示卡；chats 只列机器人能看到的群，messages 按时间读某个群的消息，文本提纯、图片/文件给中文占位 |
| **email** | accounts 列账号、list 读邮件（支持 folder/limit/unread_only/since/before）、read 读正文和附件清单（默认标已读，`peek=true` 不标），send 发纯文本（4 档请示卡）；支持多账号，可用 `account` 指定账号键/provider/label，不写用默认账号；凭据读 `~/.allbot/dot/email.json`，未配置时如实说未配置 |

### 3. 闸门（Gate）六档安全体系

| 档 | 含义 | 处理 |
|---|---|---|
| 1 | 读操作 | 直接放行 |
| 2 | 工作区内写 | 放行 + 快照 |
| 3 | 浏览器可逆 | 放行 |
| 4 | 有风险 | 请示卡问用户 |
| 5 | 交人手 | 暂停等人 |
| 6 | 禁止 | 直接拒绝 |

自动分类：命令执行、桌面键鼠、提交/支付/登录 → 高档。

### 4. Sentinel 权限系统

按服务粒度控制读/写/exec 三级权限：

```json
{
  "files": { "read": true, "write": true, "exec": false },
  "desktop": { "read": true, "write": true, "exec": false },
  "wechat": { "read": true, "write": true, "exec": false },
  "email": { "read": true, "write": true, "exec": false },
  "exec": { "read": false, "write": false, "exec": true }
}
```

- 16 个默认服务策略（含 2026-12-01 新增的 email）
- 运行时可调（改 `~/.allbot/dot/sentinel.json`）
- 工具派发前强制执行，先于闸门

### 5. 跨会话记忆

- **记忆存储**：`~/.allbot/dot/memory.jsonl`，每条带类型/范围/置信度
- **三类记忆**：用户偏好（user）、任务经验（task）、环境上下文（context）
- **自动注入**：工人开工前，把用户偏好和相关经验拼进系统提示词
- **自动提炼**：任务完成后，先由模型提炼偏好（`src/memory/llm-extract.ts`，对照已有记忆防重、无候选回哨兵词），模型失败才回落到规则提取（「以后/总是/不要」→ user 记忆，任务成败 → task 经验）；另有 dream 整理（24 小时门槛、10 分钟节流、只合并完全重复）。默认开启，无需配置
- **检索**：按 scope 匹配 + 关键词匹配 + 置信度加权排序

### 6. 主动监控（Proactive）

- **四种触发器**：文件变化 / 定时 / 网页变化（web_change 已实现 fetch + SHA-256 对比，首次记基线、变化才触发，非 2xx 不改基线）/ 邮件到达（首次记 UID 基线，新 UID 才触发，每轮最多 5 封）
- **冷却期**：每触发器可设冷却秒数，防重复
- **轮询模式**：每 30 秒检查一次（不用 fs.watch，Windows 上不可靠；实际间隔由 `config.proactive.poll_interval_ms` 定，默认 60 秒）
- **持久化**：触发器存 `~/.allbot/dot/triggers.json`（含网页哈希基线、邮件已见 UID，重启后接着比）
- 触发后自动创建任务走正常执行流程
- **默认关**：`config.proactive.enabled=true` 才起监控；email 触发器还要配好 `~/.allbot/dot/email.json` 才会读邮箱
- **故障不建基线**：邮箱探针失败时只记警告，不把失败当成「没有未读」；恢复后历史未读仍只记基线，不误派任务。整轮巡检互斥，慢探针不会重叠执行或串用邮件列表
- **插值**：taskTemplate 支持 `{{uid}}` / `{{subject}}` / `{{from}}` / `{{date}}`（邮件触发器）

### 7. Agent 个性化

- **名字 + 头像**：默认 Dot 🤖，可改
- **说话风格**：友好 / 专业 / 简洁 / 幽默 / 技术 五选一
- **语气强度**：1（温和）到 5（直接）
- **语言偏好**：中文 / 英文 / 自动
- **自定义指令**：自由文本，注入每次会话
- 配置存 `~/.allbot/dot/profile.json`

### 8. Web 聊天界面

- 暗色主题，现代 UI
- 侧边栏任务列表 + 消息气泡
- 进度指示器、审批卡片
- 自适应输入框
- 路由：`GET /chat`

### 9. DesignAnything 长程任务集成

- **Task Contract**：`parseContract` / `checkContract` / `nextDeliverable`
- **意图-执行图**：步骤 + 产物 + 里程碑绑定
- **确定性控制器**：按合同推进，不跑偏
- **双循环**：工人循环 + 自动规划循环
- **五种约束检查** + 三种交付物追踪

### 10. 自我优化

- 每天 2 条提案，10 分钟执行窗口
- 三路证据：用户反馈事件、好评/差评按钮、执行统计
- `deploy.ts` 自动流程：备份 → 打补丁 → 全量测试 → 回滚或归档
- **独立审查**：出上机卡之前用干净上下文再问一次模型，只查「悄悄改行为 / 测试没覆盖 / 投机实现」；reject 不出卡并删 pending 补丁，concerns 把意见附在卡上
- **部署后健康回看**：部署成功记 doneRate/avgSteps 基线，24 小时后比一次，退步出「建议回滚」卡，不自动回滚
- 改动经审批后生效

### 11. 账本（Ledger）

- SQLite 12 张表，单一写入口
- 任务、步骤、审批、锁、事件、快照全记录
- 哈希链防篡改
- 断电恢复（recover）
- 账本清扫脚本

### 12. 部署与分发

- **安装包**：C# WinForms 安装器（.NET 4.0 兼容）
- **便携版**：`build-dist.ps1` 一键打包
- **Windows exe**：C# WebView2 嵌入式 UI（877 KB 单文件）
- **看门狗**：dot-keeper 每 5 分钟巡检，异常自动重启；首次巡检异步跑，不阻塞 `/health`，关停时终止在途巡检
- **开机自启**：schtasks 注册
- **独立执行器默认拒绝未鉴权执行**：executor `/execute` 缺 token 直接 503（`/health` 探活免鉴权）；超时默认 120 秒、输出上限默认 2 MiB（实例配置是硬上限，请求只能调小，非法值回退默认值）

### 13. 汇总与日报

- **账本日报**：`build/tools/daily-report.mjs` 按完整自然日汇总任务/花费/失败原因/新能力事件，支持 `--json` 和 `--save`。
- **邮件日报**：`build/tools/mail-digest.mjs` 多账号按自然日汇总，账号内按 Message-ID 去重；未读前 N 封用 `read --peek` 取摘要，不标已读；一个账号失败不影响其他账号。
- **微信汇总**：`build/tools/wechat-digest.mjs` 读本地解密库，按时间窗口/指定会话汇总；只列每会话最近 5 条摘要，JSON 保留明细；超过 `--limit` 会标截断并注明「更早的未计入」；没点名会话时只留有消息的会话。
- **总日报**：`build/tools/daily-brief.mjs` 把账本日报、邮件日报和可选微信段（`--wechat`）合成一份 `~/.allbot/dot/reports/<昨天>.md`；`dot-daily-report` 计划任务每天 09:00 跑它，keeper 检查文件存在且非空。
- **周报**：同一条命令加 `--period week`，按 7 个完整自然日汇总，写 `week-<start>_<end>.md` 和 `weekly-latest.md`；`dot-weekly-brief` 每周一 09:00 跑，keeper 检查任务和文件。
- **飞书消息**：`feishu` 手新增 `chats/messages` 两个只读动作；真机接口已通，但应用需要被拉进目标群才会有会话可读。
- **表格摘要**：`build/tools/table-digest.mjs` 读 CSV/TSV/XLSX/XLSM，给列类型、空值、数字 min/max/avg/sum、文本 Top5 和前 5 行样例；默认截断 200 行 × 50 列。总日报可用可重复 `--table` 把表格接进日报。

## 数据文件

| 路径 | 用途 |
|---|---|
| `~/.allbot/dot/memory.jsonl` | 跨会话记忆 |
| `~/.allbot/dot/email.json` | 多邮箱凭据（`accounts` 下每个账号 IMAP 读 / SMTP 发分开设，`default` 指默认账号；helper 读取时收紧权限，示例只有占位值，真凭据不进仓库） |
| `~/.allbot/dot/triggers.json` | 主动监控触发器 |
| `~/.allbot/dot/sentinel.json` | Sentinel 权限策略 |
| `~/.allbot/dot/profile.json` | Agent 个性化配置 |
| `~/.allbot/dot/checkpoints/` | 长程任务检查点 |
| `~/.allbot/dot/bridge-token` | Bridge 认证 token |
| `~/.allbot/allbot.json` | 模型/服务配置 |

## 对比 Muse

| 维度 | Muse | charlie |
|---|---|---|
| 运行环境 | 云端 VM | 本机 |
| 模型 | Muse Spark | 任意 OpenAI 兼容 |
| 交互 | WhatsApp | 浏览器/微信/飞书/命令行 + 手机端（局域网/穿透/中继） |
| 主动监控 | ✅ | ✅ |
| Sentinel 权限 | ✅ | ✅ |
| 跨会话记忆 | ✅ | ✅ |
| 自动提炼偏好 | ✅ | ✅ 模型提炼为主、规则兜底 |
| 长程任务 | ✅ | ✅ |
| 个性化 | ✅ | ✅ |
| 语音交互 | ✅ 语音消息 | ✅ 本地免费：TTS=edge-tts、ASR=faster-whisper（无需 key/外部服务器），浏览器 Web Speech 兜底 |
| 本地操作 | ❌ | ✅ 桌面/文件/浏览器 |
| 购物渠道 | Stripe/Shopify（国外） | 抖音/拼多多/淘宝/京东/外卖，已登录浏览器 + 强制审批；用户 2026-12-01 明确只用大陆平台，不接国外商户 API |
| 开源 | ❌ | ✅ |
| 数据控制 | Meta 托管 | 完全本地 |
| 费用 | $20-100/月 | 模型 API 费用 |

> 手机端、购物渠道是 2026-11-26 补齐的；语音 2026-11-26 首次接入外部上游，2026-12-01 改为本地免费引擎（edge-tts + faster-whisper），不再必须配 key，详见 [手机端与语音接入.md](手机端与语音接入.md)。
> 云端 24/7 常驻是架构差异，本机运行补不了，靠手机随时唤起电脑缓解。
> 2026-12-01 对标核查：网页变化监控、飞书权限引导、待补外部依赖详见 [对标Muse待补项现状.md](对标Muse待补项现状.md) 与 [外部依赖待补清单.md](外部依赖待补清单.md)；飞书写权限、微信 charlie 标记、本地免费语音（edge-tts + whisper）均已真机验证；购物按用户决定只用大陆平台，不接国外商户 API。

## 测试

全套测试 1227/1227 通过（当前工作区 `node build/tools/run-tests.mjs` 本轮实测：1227 pass / 0 fail；含邮箱 helper 本地假 IMAP/SMTP 测试、主动监控生产接线等本轮工作区改动）。干净基线 e8e431f 独立复核（`git worktree add /tmp/dot-baseline e8e431f` 后跑同命令）为 846 项、845 通过、1 失败（approval-watch 测试中 age=未知），不是全绿；2026-11-26 为 615 条全过（历史记录，本轮未复跑）。S1–S27 离线门禁（排除真机项 S13/S23）与类型检查本轮均已复跑通过。
