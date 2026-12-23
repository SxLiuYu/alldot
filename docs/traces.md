# 端到端 trace（5 条）

什么时候看这页：第一次接手要改某条主链路前，先按这里从头到尾走一遍，确认每一步的文件、入口和契约。源码根是 `build/dot-core/src/`；工具脚本在 `build/tools/`。模块地图见 [ARCHITECTURE.md](ARCHITECTURE.md)，术语见根目录 `GLOSSARY.md`，架构决策见 [adr/](adr/README.md)。

每跳写三样：**文件**、**暴露边界**（其他模块能碰到的入口）、**契约**（输入输出与不变量）。术语与 `GLOSSARY.md` 一致。

---

## trace-1 读一条飞书消息（含审批卡按钮回传分支）

什么时候看这条：飞书发消息没回、直答和建任务分流不对、或用户点审批卡按钮没反应时。

### 主链路：消息进来 → 回一条 text

| # | 文件 | 暴露边界 | 契约 |
| --- | --- | --- | --- |
| 1 | `build/tools/feishu-ws.mjs` | `im.message.receive_v1` → `messageRunner.handle(data)`；`card.action.trigger` → `handleCardAction(data)` | 飞书长连接**只做适配**：去重（`FeishuDedupeStore`，默认 `~/.allbot/dot/feishu-dedupe.json`）、调一次统一消息入口、把返回的 `text` 用 `sendText` 发回；不存历史、不解析命令、不分流。入口地址由 `feishu-message-pipeline.mjs` 的 `createBridgeRequester` / `createMessageProcessor` 拼，默认 v2 `/dot/bridge/v2/messages`，`DOT_BRIDGE_API=v1` 时回退。 |
| 2 | `build/dot-core/src/bridge/routes.ts` | `createBridgeRouteHandler(deps)` / `registerBridgeRoutes(...)`；`POST /dot/bridge/v1/messages`（以及 v2 `POST /dot/bridge/v2/messages`） | 先 `checkAuth`（`x-dot-bridge-token`，token 文件默认 `~/.allbot/dot/bridge-token`），再 `messagesEntry.handle(body)`，原样返回 `{ status, body }`。`messagesEntry` 由 `createUnifiedMessageEntry({ db, reply, conversation, invoke: invokeInternal, statePath, persona })` 构造（routes.ts 内有内部路由复用）。 |
| 3 | `build/dot-core/src/bridge/messages.ts` | `createUnifiedMessageEntry(deps).handle(rawBody)` | 必填 `text`（非空）和 `message_id`（≤512 字）；可选 `channel`（默认 `"feishu"`）、`user_id`、`session_id`、`attachments`。**幂等**：同一 `message_id` 命中 `state/messages-state.json`（默认 `<dot>/state/messages-state.json`）或 in-flight Promise 时直接返回第一次的响应，不重复调直答/写账本。 |
| 4 | `build/dot-core/src/bridge/message-router.ts` | `createMessageRouter(deps).processMessage(input)` | 顺序固定：① 设置/状态/个性化命令（`parseFeishuCommand`、`parseProfileCommand`）→ `kind: "command"`；② 状态秒回 `statusText` → `kind: "answer"`；③ 否定/纠正/纯告知护栏 → 直答文案；④ 动作句（`wantsActionTask`）→ 建任务；⑤ 确定性问句 `detectDirectQuestion` → 短路直答；⑥ 否则调 `deps.reply(...)`（`reply/index.ts` 的 `createReplyService` 产出的 `ReplyFn`）；⑦ 直答回复带 `【要办】`（`isTaskHandoffReply`）或直答失败但本身是动作句 → 建任务。成功直答会追加一轮 `conversation`（近期对话）；结果一律折成 `{ ok, kind: "answer" \| "command" \| "task", text?, silent?, task_id? }`。 |
| 5 | `build/dot-core/src/bridge/message-router.ts` → `routes.ts` → `ledger/records.ts` | `createTaskFromText` 调 `deps.invoke({ method: "POST", path: "/tasks", body: { intent, source_ref } })`；routes 的 `handleCreateTask` → `createTask(db, { intent, source, source_ref, ... })` | 任务只经 `ledger/records.ts` 的 `createTask` 落账，`tasks.state = 'queued'`，返回 `{ task_id, summary }`（HTTP 201）；`source_ref` 带 `via / channel / user_id / session_id / attachments`。飞书通道受理回执 `{ text: "", silent: true }`，语音通道（`VOICE_VIA`）回一句短确认。建完 `deps.onWorkQueued?.()` → `index.ts` 的 `wakeDispatcher` → `Dispatcher.wake()`。 |
| 6 | `build/dot-core/src/dispatch/scheduler.ts` | `Dispatcher.tickOnce()` / `start()` | 只认领 `queued` 的任务：`claimTask`（`ledger/records.ts`，事务内先抢 `ledger/locks.ts` 的 `task:<id>` 锁，再 `queued → running`；`source === 'delegate'` 的子任务永不被派发器领）。派发器进程级单实例由 `index.ts` 的 `dispatcher.lock` + `Dispatcher.start()` 内存注册表兜底。 |
| 7 | `build/dot-core/src/bridge/feishu-transport.ts` | `sendText(chatId, text, opts)` | 飞书开放平台直连发送；`feishu-ws.mjs` 的 `replyText` 拿统一入口返回的 `body.text` 调它，成功后 `FeishuDedupeStore` 标 done，三次失败才释放占位让飞书重投。 |

### 回传分支：用户点审批卡按钮

| # | 文件 | 暴露边界 | 契约 |
| --- | --- | --- | --- |
| A1 | `build/tools/feishu-ws.mjs` | `card.action.trigger` → `handleCardAction(data)`（由 `feishu-card.ts` 的 `createCardActionHandler({ bridgeBase, readToken, by: "feishu", updateCard: patchCard })` 产出） | `bridgeBase` 默认 `http://127.0.0.1:8799`（`DOT_BRIDGE_URL` 可覆盖）；token 每次从 `~/.allbot/dot/bridge-token` 现读，不写日志。 |
| A2 | `build/dot-core/src/bridge/feishu-card.ts` | `createCardActionHandler(ctx)` → `handleApprovalCardAction({ value, bridgeBase, token, by })` → `parseCardActionValue` → `answerApprovalViaBridge(...)` | `action.value` 需解析成 `CardActionValue { approvalId, decision: "agree" \| "reject" }`，认不出直接回 `bad_value` 结果卡，不动账本。发起 `POST {bridgeBase}/api/approvals/answer`，头 `x-dot-bridge-token`，体 `{ id, answer, by }`。 |
| A3 | `build/dot-core/src/bridge/server.ts` → `bridge/approvals.ts` | `POST /api/approvals/answer` → `handleApprovalAnswer`；本地落账走 `answerApproval(ledgerPath, id, answer, now, ttl, decidedBy)` | 先尝试转发网关审批 decide；兜底 `answerLocally`：`answerApproval` 检查批单存在、状态必须 `pending`（`already_decided` 返回 409 不重复记账；过期/已作废返回 409 `expired`），过期按 `rejected` + `decidedBy: "system"` 记。`decideApproval`（`gate/approval.ts`，条件更新 `WHERE status = 'pending'`）返回 `false` 即别人已决。随后 `recordDecision` 写追溯行、`resumeAfterDecision(db, id)`（`dispatch/resume.ts`）重排/收口任务、`signalDispatcherWake(ledgerPath)`（`dispatch/wake.ts`，写同目录 `dispatch-wake` 文件）。 |
| A4 | `build/dot-core/src/bridge/routes.ts` | `POST /dot/bridge/v1/approvals/:id/decide` → `handleDecide` | 网关侧直连入口：`decideApproval` → `resumeAfterDecision` → `deps.onWorkQueued?.()`；可选 `deps.onApprovalDecided`（自我优化补丁链）。 |
| A5 | `build/dot-core/src/bridge/feishu-card.ts` → `feishu-transport.ts` | `buildDecisionCard(outcome, detail)`、`toCardCallbackResponse(card)`、`patchCard(messageId, card)` | 结果卡先亮原单标题再给结论。`createCardActionHandler` 既调 `updateCard` 刷新原消息，又把结果卡包成 `{ card: { type: "raw", data } }` 返回给飞书（v2 回调不包会被飞书按点击时版本冲回「审批中」）。 |

某一步不动时，先看 `GLOSSARY#统一消息入口` / `GLOSSARY#入口` / `GLOSSARY#直答` / `GLOSSARY#审批`，架构取舍看 `ADR-0003`。操作步骤看 [playbooks/feishu-no-reply.md](playbooks/feishu-no-reply.md) 和 [playbooks/approval-not-triggered.md](playbooks/approval-not-triggered.md)。

---

## trace-2 加一只手工具

什么时候看这条：要新增一只工人手工具，或现有手工具参数不认、判档不对、审批策略不生效时。

| # | 文件 | 暴露边界 | 契约 |
| --- | --- | --- | --- |
| 1 | `build/dot-core/src/hands/tool-names.ts` + `build/dot-core/src/hands/registry.ts` | `*_TOOL_NAME`（手工具名唯一字面量来源）；`HAND_REGISTRY: readonly HandRegistration[]`、`HandRegistration`（`name`/`kind`/`summary`/`description`/`parameters`/`actions`/`readOnlyActions`/`aliases`/`compactable`/`execLike`/`gateTool`/`group`/`reply`/`available`/`createTool`） | 加一只手只改两处：在 `tool-names.ts` 登记 `XXX_TOOL_NAME`，在 `HAND_REGISTRY` 加一个注册对象（名字引用常量，不写字面量）。`DOT_HAND_TOOL_NAMES`、`IDENTITY_TRACKED_TOOLS`、`HAND_CATALOG`、插件 `addHand` 注册、微压缩名单、白话别名表都由注册表派生；**不要**在消费者文件里再写一份手名。 |
| 2 | `build/dot-core/src/hands/hand.ts` | `HandSpec<C>`、`HandDeps`、`HandRequest`、`HandOutcome`、`ApprovalPolicy`、`runHandShell(spec, deps, req, overrides?)` | 单只手的**差异面**都在 `HandSpec`：必填 `toolName`（账本 `steps.tool` / 审批单 `tool`，传注册对象的 `name`）、`normalize(req)`、`badActionText`、`prepare(deps, task, action, req)`、`gateInput(...)`、`subjectParams(...)`、`snapshotTarget(...)`、`act(...)`；可选 `gateTool`、`approvalPolicy`（`auto`/`ask_once`/`always` + `onceKey`）、`forceManualApproval`、`requiresModelJudge`、`deliversToUserOnly`、`approvalMaterials`、`approvalCard`、`validate`、`afterAct`、`lockResource`、`errorCode`、`stepArgs`、`resultArtifact`。壳 `runHandShell` 固定顺序：身份/任务/闸门/审批/写前记账/快照/单例锁/endStep，顺序不因手而异。 |
| 3 | `build/dot-core/src/hands/<名字>.ts` | 导出 `runXxxHand(deps: HandDeps, req: HandRequest, overrides?) => Promise<HandOutcome>`（参照 `hands/files.ts` 的 `runFilesHand`），或像 `hands/feishu.ts` 的 `createFeishuHand` 返回带 `run` 的手对象 | 实现文件只写自己这只手的 `HandSpec` 差异面；工具动作名必须能被 `normalize` 归一，写动作如实给 `snapshotTarget` 与 `approvalCard`。 |
| 4 | `build/dot-core/src/hands/hand-tool.ts` | `HandToolSpec { name, description, parameters, run }`、`createHandTool(spec)`、`handRequestFrom(params, toolCallId?)`、`toolResultFrom(outcome)` | 把 `HandOutcome` 包成 allbot 认识的 `AgentToolLike`；模型入参 → `HandRequest` 的转换和结果序列化都在这里，别在手实现里碰协议形状。 |
| 5 | `build/dot-core/index.ts` | `addHand(name, make)` → `api.registerTool(createHandTool(spec), { optional: true })` 且 `handTools.push(spec)`；随后随 `local-worker` 的 `extraHands: handTools` 进工人工具表 | 注册循环由 `HAND_REGISTRY` 的 `handRegistrations()` 驱动（`available` 不满足的手跳过）；注册失败只少这一件工具，不影响插件加载；工人工具表不经过 allbot 的 optional 白名单过滤。 |
| 6 | `build/dot-core/src/hands/catalog.ts` | `HAND_CATALOG: readonly HandCatalogEntry[]`（由 `HAND_REGISTRY.map(toCatalogEntry)` 派生）；`HandCatalogEntry { name, readOnlyActions, replyTools, createReplyRunners? }`；`listReplyTools` / `clipHands` / `replyToolAllowed` / `createReplyHandsToolRunner` | `HAND_CATALOG` 只登记**直答可挂的只读查询能力**（`readOnlyActions` + `replyTools`）；写手的 `replyTools` 必须是空数组，直答绝不挂写手。被 `reply/index.ts` 引用。 |
| 7 | `build/dot-core/src/gate/index.ts` + `gate/judge.ts` + `gate/approval.ts` + `gate/model-judge.ts` | `judgeTier(input: GateInput): TierVerdict`（六档，`tier` / `reason` / `rule` / `handling` / `sideEffect`）；`createApproval(db, req)`（幂等键 `subjectKey`，活动单复用）；`decideApproval(db, id, decision)`（条件更新 `WHERE status='pending'`）；`runModelJudge(...)` | 写操作由`runHandShell` 调 `judgeTier` 判档：`handling: "ask"` 进入 `acquireApproval`，同任务同类人工批过一次可凭 `askOnceKey`（`ledger.findAskOnceApproval`）免卡；`approvalPolicy.mode` 决定 `auto`/`ask_once`/`always`；`requiresModelJudge` 或 `HandDeps.judgeApproval`（index.ts 注入，底层 `runModelJudge`）在出卡前判，模型没结论就回到出卡。四类敏感数据与 `forceManualApproval` 恒按 `always`。 |
| 8 | `build/dot-core/src/outbox/types.ts` + `bridge/outbox-host.ts` + `outbox/outbox.ts` + `outbox/seen-store.ts` | `OUTBOX_EVENT_KINDS`（单源 6 种 kind：`progress` / `result` / `approval` / `approval_cleanup` / `notice` / `paused`）、`OutboxEvent { kind, channel?, chatId, text, taskId?, key?, userQuote?, pending?, card? }`；`submitToOutbox(event)`；`createOutbox({ sender, config, clock?, store?, seenPath? })`；`SeenFileStore` / `normalizeSeenKey` | 手工具不自己发消息。审批单/结果/进度/paused 由 `bridge/push.ts` 的 `pickPushEvents` 从账本挑出，经 `outboxEventOf` 映射成 `OutboxEvent`（`orphan_approval` → `approval_cleanup`）投到 outbox，经 `OUTBOX_CHANNELS`（feishu/voice/tmall/screen）与 5 秒 `flush` 节拍由 `outbox-host.ts` 发出；`card` 随事件透传，带卡走 `sendCard`，不认卡片的通道回落 `text`。统一 seen 键（`approval:<id>` / `orphan:<id>` / `paused:<id>:<ts>` / `progress:<id>:<bucket>` / `result:<id>[:part:N]`）落 `~/.allbot/dot/state/push-seen.jsonl`（追加式 JSONL，旧 `outbox/seen.json` 启动时幂等迁移）；审批/进度/结果各有去重与折叠开关（`OutboxConfig` 的 `merge`/`dedupe`/`approvalFold`）。 |
| 9 | 文档与测试 | `GLOSSARY.md`「手」条；`docs/README.md` 权威入口表「手工具注册」行；`hands/<名字>.test.ts`、`hands/catalog.test.ts`、`hands/registry.test.ts`、`gate/model-judge-hand.test.ts`；`node build/tools/run-tests.mjs --only hands`、`--tsc` | 文档改动后跑 `node build/tools/check-docs.mjs`；测试至少覆盖：闸门判档、审批出卡/免卡、成功结果、坏动作拒，以及 `registry.test.ts` 的「只加一个注册对象，各派生名单同时出现」。重启后日志应出现 `已接上 <name>`。 |

某一步不动时，先看 `GLOSSARY#手` / `GLOSSARY#审批`，架构取舍看 `ADR-0001`、`ADR-0005`。操作清单看 [playbooks/README.md](playbooks/README.md) 的 READ-DO ①。

---

## trace-3 排任务卡住 / 重复跑

什么时候看这条：任务一直停在 `queued` / `running` / `awaiting_approval` / `paused`，或同一件事被跑了两遍时。

| # | 文件 | 暴露边界 | 契约 |
| --- | --- | --- | --- |
| 1 | `build/dot-core/src/ledger/schema.ts` + 默认库 `~/.allbot/dot/ledger/dot.db` | 表 `tasks` / `steps` / `approvals` / `events` / `locks` / `workers` / `snapshots` / `milestones`；`tasks.state` 枚举 `queued, running, awaiting_approval, paused, done, failed, cancelled` | 账本是唯一事实源（`ADR-0001`）。`approvals` 有唯一部分索引 `uniq_open_approval(subject_key) WHERE status IN ('pending','approved','executing')`；`steps UNIQUE(task_id, seq)`；`events` 是带 `prev_hash`/`hash` 的哈希链。默认路径可被 `DOT_CORE_LEDGER` 覆盖。 |
| 2 | `build/dot-core/src/ledger/records.ts`、`ledger/locks.ts`、`ledger/recover.ts` | `listTasks` / `getTask` / `claimTask` / `createTask` / `findAskOnceApproval`；`acquireLock` / `releaseExpiredLocks` / `locksOfTask`；`recover(db, opts)` / `latestRecoveryReport(db)` | `claimTask` 只接受 `queued`，在事务里抢 `task:<id>` 锁并把 `state` 改 `running`，带 `run_epoch`；`recover` 把「running 但没有未结束 step」的任务改回 `queued` 并写 `task_requeued` 事件，孤儿 step 记入报告。 |
| 3 | `build/dot-core/src/dispatch/scheduler.ts` | `class Dispatcher` 的 `tickOnce()`、`start()`、`wake()`；每轮先 `sweepOrphanedExecuting` / `sweepExpiredApprovals` / `sweepResolvedApprovals` / `sweepApprovedIntents`，再按 `max_concurrent` 认领并起工人 | 进程内单实例（`start()` 内存注册表）＋跨进程文件锁 `dispatcher.lock`（与账本同目录，`index.ts` 里构造）。跨进程唤醒文件 `dispatch-wake`（`dispatch/wake.ts`：`wakeFileFor` / `signalDispatcherWake` / `readWakeStamp`），派发器每 250ms 读一次，变了立刻 `wake()`。到期的 pending 审批按拒绝收口，已决但任务没收口的补 `resumeAfterDecision`。 |
| 4 | `build/dot-core/src/dispatch/resume.ts` | `resumeAfterDecision(db, approvalId)` | 审批有结论后把任务放回队列或收口：还有别的 pending 就先不动；已拒绝/过期则取消或转人工。派发器每轮扫一遍兜底；桥的 `/approvals/:id/decide` 和 `answerLocally` 会直接调用。 |
| 5 | `build/dot-core/src/progress/index.ts` | `ProgressTracker`、`classifyProgress(window, seenRefs)`、`recordProgressCheck(db, input)`；常量 `PROGRESS_CHECK_INTERVAL = 5`、`PROGRESS_STALL_LIMIT = 3` | 工人环里每 5 步 `progressTracker.checkAtStep(step)`，窗口看 `steps.result_ref` 有没有 `seenRefs` 之外的新产物，判出 `advancing \| stalled \| no_data` 并写进度事件；连续 3 个窗口无新产物 → 工人返回 `[needs-input]`，经结算落 `paused`（可救，不是终态）。`zcode-worker.ts` 用同一判据 `classifyProgress` + `recordProgressCheck`。 |
| 6 | `build/dot-core/src/rollback/index.ts`、`longtask/index.ts` | `rollbackToMilestone(db, opts): RollbackResult`；`LongTaskManager`（`getLongTaskManager()`）的 `checkpoint(taskId, patch)` / `listResumable()` / `resume(taskId)` | 回滚按里程碑恢复 `snapshots` 并用 `snapshots`/`artifacts` 写回滚事件（重跑会再拍一份快照）；长任务检查点落 `~/.allbot/dot/checkpoints/<taskId>.json`，`resume` 重置状态为 running 并递增 `resumeCount`（超过 `maxResumes` 不再续）。 |
| 7 | 确认没重复 | `bridge/messages.ts`（`message_id` 幂等，`state/messages-state.json`）；`index.ts` 的 `__dotProactiveByLedger`（同一账本只起一个 `ProactiveMonitor`）；`proactive/index.ts`（`lastFired` + 游标 `commit`）；`ledger/schema.ts` 的 `uniq_open_approval` + `gate/approval.ts` 的 `createApproval` 复用；`dispatch/scheduler.ts` `start()` + `dispatcher.lock`；`claimTask` 的 `locks` 表 | 排重复先看这四处：同一 `message_id` 只处理一次；同一账本只跑一个主动监控/派发器；同一 `subject_key` 只开一张活动审批单；同一任务只能被一个 worker 抢到锁。 |
| 8 | 排查命令 | `node build/tools/ledger-check.mjs --events 10`（哈希链、未收尾 steps、最近恢复报告）；`node build/tools/dot-errors.mjs --hours 24`（日志 + notify 错误 + 账本 error/fail 事件） | `ledger-check` 退出码 0 全过 / 1 断链或有孤儿步骤 / 2 打不开账本。 |

某一步不动时，先看 `GLOSSARY#大脑` / `GLOSSARY#派发器`，架构取舍看 `ADR-0001`。操作步骤看 [playbooks/task-stuck.md](playbooks/task-stuck.md) 和 [playbooks/duplicate-run.md](playbooks/duplicate-run.md)。

---

## trace-4 主动消息触发

什么时候看这条：触发器到点没动静、同一来源重复建任务、主动任务建了但没推到聊天窗时。

| # | 文件 | 暴露边界 | 契约 |
| --- | --- | --- | --- |
| 1 | `build/dot-core/index.ts` | `config.proactive.enabled` 为真且 `paths.ledgerPath` 不在 `globalThis.__dotProactiveByLedger` 时构造 `new ProactiveMonitor(onTrigger, join(paths.dotDir, "triggers.json"), {...})`，然后 `monitor.start(config.proactive.poll_interval_ms)` | 按账本路径做**进程级去重**（同一个网关进程里插件可能被注册多份，否则一个事件会建出 7～10 个重复任务）。触发器文件默认 `~/.allbot/dot/triggers.json`。 |
| 2 | `build/dot-core/src/proactive/index.ts` | `class ProactiveMonitor`：`tick()`、`tickEnabledTriggers()`、`checkCondition(trigger)`、`add/list/stop`；类型 `Trigger`、`TriggerType = "file_change" \| "schedule" \| "web_change" \| "email"`；`interpolateTemplate(template, vars)` | `tick()` 先 `load()` 重读磁盘上的 `triggers.json`，再 `tickEnabledTriggers()`：按 `enabled`、`checkTimeWindow`、`cooldownSec`、`checkCondition` 判定命中；命中先记 `lastFired`，结构化事件逐条走 `onSourceEvent`（议程）或 `onTrigger`，失败的事件下标留在 `failed`，最后 `checked.commit([...failed])` 才推进 UID/网页游标（失败的下轮重试）。 |
| 3 | `build/dot-core/index.ts` 的 `onTrigger` 回调 | 调 `createTask(db, { intent, budget_tokens: null, declared: {...}, source: "proactive", source_ref: { via: "proactive", trigger: trigger.name } })`，随后 `dispatch.wake()` | 主动任务与桥接任务走**同一个**账本入口 `createTask`，`source = 'proactive'`；`declared` 可带 `workspace` / `allowed_tools` / `aux_calls`。`collector === "work_monitor"` 时先跑确定性采集（`proactive/collect.ts`），没新增就返回、不建任务。议程类走 `ingestAgendaSource` 同事务建任务，`onTrigger` 跳过模板路径。 |
| 4 | `build/dot-core/src/dispatch/scheduler.ts` + `dispatch/local-worker.ts` | `Dispatcher.tickOnce()` 认领 `queued` → `running`；工人写 `steps` / `events` / 结论 | 派发、进度、结果全部落账本；主动任务不设 token 预算上限（`budget_tokens: null`）。 |
| 5 | `build/dot-core/src/bridge/push.ts` | `pickPushEvents(ledgerPath, now, ...)`、`startPushLoop(opts)`（在 `bridge/server.ts` 配好 `notify.enabled` 和发送器后启动，`seenPath` 默认 `<dot>/state/push-seen.jsonl`） | 推送循环轮询账本，挑出 `progress` / `result` / `approval` / `orphan_approval` / `paused` 事件，全部经 `outboxEventOf` 统一映射后提交出口（`approval` 带 `card`，`orphan_approval` → `approval_cleanup`）；`key` 一律是统一 seen 全键（`approval:<id>` / `orphan:<id>` / `paused:<id>:<ts>` / `progress:<id>:<bucket>` / `result:<id>[:part:N]`），与出口共用 `outbox/seen-store.ts` 的 `push-seen.jsonl` 落盘去重（跨重启、跨进程）。 |
| 6 | `build/dot-core/src/bridge/outbox-host.ts` + `outbox/outbox.ts` + `outbox/types.ts` + `outbox/seen-store.ts` | `configureOutboxHost({ config, defaultChatId, sender? })`、`submitToOutbox(event)`、`getOutbox()`；`createOutbox({ sender, config, clock?, store?, seenPath? })`；`OUTBOX_EVENT_KINDS`、`OutboxChannel`、`OutboxEventKind`、`SeenFileStore` | 出口事件形状 `{ kind, channel?, chatId, text, taskId?, key?, userQuote?, pending?, card? }`；带 `card` 时出口透传卡片（`outbox-host.ts` 的 `sendFeishuMessage` 走 `sendCard`，不认卡片的通道/降级路径回落 `text`），发送器不 await；`chatId` 为空时用 `defaultChatId`（`config.notify.feishu_app_chat_id`）。`outbox-host.ts` 只在 `inflight` 非空时挂 5 秒节拍 `flush(now)`；审批 / 待决策 `approval_cleanup` / `paused` 按统一 `key` 去重直发（`paused` 不进 `notice` 的 15 分钟正文去重），统一 seen 落 `~/.allbot/dot/state/push-seen.jsonl`（追加式 JSONL，旧 `outbox/seen.json` 启动时迁移）；`merge` 把同一任务进度合并为 20 秒窗口，`approvalFold` 折叠失效卡，`notice` 去重。 |
| 7 | `build/dot-core/src/bridge/feishu-transport.ts` + `build/tools/feishu-ws.mjs` | `sendText(chatId, text, opts)`；`feishu-ws.mjs` 的用户消息处理 | 出口默认通道 `feishu` 经 `sendText` 发到会话（带 `card` 的事件经 `sendCard` 发 interactive 卡片）；`voice` / `tmall` / `screen` 等其他通道由 `createChannelSender` 降级到飞书并带 `OUTBOX_CHANNELS[*].prefix`，卡片不传给降级通道（回落 `text`），不静默丢消息。入口侧 `feishu-ws.mjs` 只做长连接收消息、去重、调统一消息入口与发回 `text`（见 trace-1）。 |

某一步不动时，先看 `GLOSSARY#主动消息` / `GLOSSARY#主动监控触发` / `GLOSSARY#入口`，架构取舍看 `ADR-0003`。操作步骤看 [playbooks/duplicate-run.md](playbooks/duplicate-run.md) 和 [playbooks/feishu-no-reply.md](playbooks/feishu-no-reply.md)。

---

## trace-5 审批出卡（判档 → 落账 → 通知 → 渲染 → 回传）

什么时候看这条：工具写操作该出请示卡却没出、卡发出了点按钮没反应、或批了任务不动时。

**先对齐一个事实**：现在 `HandDeps.notify` 在 `build/dot-core/index.ts` 里注入的实现只写日志并返回 `{ ok: true, detail: "通知转发已停用：审批卡统一从出口发送，本条未产生任何发送" }`，**不负责发卡**。审批通知由 `bridge/push.ts` 的 `pickPushEvents` 从账本挑出后走出口；`buildApprovalCard` 产出的卡片对象放在 `PushEvent.card`，由 `outboxEventOf` 原样搬进 `OutboxEvent.card`，出口带 `card` 时经 `outbox-host.ts` 的 `sendFeishuMessage` 调 `sendCard` 发 interactive 卡片（不认卡片的通道/降级路径回落 `text`）；`bridge/server.ts` 的 `POST /api/approvals/resend` 仍是显式重发未过期请示卡片的入口。

| # | 文件 | 暴露边界 | 契约 |
| --- | --- | --- | --- |
| 1 | `build/dot-core/src/hands/hand.ts` | `runHandShell(spec, deps, req, overrides?)` 内 `judgeTier` → `acquireApproval(...)` → `applyModelJudge(...)`；`ApprovalPolicy` 的 `auto` / `ask_once` / `always` | 判档 `handling: "ask"` 时：先按 `approvalPolicy` 与 `forceManualApproval` 算 `always`/`ask_once`/`auto`；`requiresModelJudge` 或 `deps.judgeApproval` 在出卡前调模型裁判（`runModelJudge`），模型同意才执行，模型要人或没结论就出卡；`createApproval` 用 `subjectKey`（`tool + args`）幂等，活动单复用 `reused: true`；同任务同类人工批过可经 `findAskOnceApproval` 免卡（`askOnceKey`）。需要人批时 `markTaskAwaiting` 把任务置 `awaiting_approval`，若 `acquired.created && deps.notify` 调 `notify(approvalId)`，本次返回 `HandOutcome.code = "awaiting_approval"` 带 `approvalId`（批准后重调同一动作才执行）。 |
| 2 | `build/dot-core/index.ts` | `const notify = async (approvalId: string) => { ... }` 注入到 `HandDeps.notify` | 只记日志，不碰下游通道；返回值 `{ ok: true, detail }`，`runHandShell` 只据此记一条 warn/info。 |
| 3 | `build/dot-core/src/gate/approval.ts` | `createApproval(db, req): GateApprovalResult`、`decideApproval(db, id, decision): boolean`、`readApproval`、`sweepExpired`、`verifyIdempotent` | `createApproval` 内部走 `ledger/records.ts` 建 `approvals` 行（`status='pending'`、`pending_until` 默认 24 小时、`subject_key` 唯一部分索引约束活动单）；`decideApproval` 只改 `pending` 的行，返回 `true` 表示这次真的改了，`false` 表示已决/已过期（幂等）。 |
| 4 | `build/dot-core/src/bridge/push.ts` | `pickPushEvents(...)`（读账本 `listApprovals`，挑未过期审批单）；`startPushLoop(opts)` 在 `bridge/server.ts` 启动 | 审批单生成 `PushEvent { key: "approval:<id>", kind: "approval", text: "想请你点头：…", card: buildApprovalCard({ approvalId, tier, summary, what, proposal? }) }`，带短任务号与一键批准链接；循环按统一 seen 键去重，审批事件提交给 `submitToOutbox` 时经 `outboxEventOf` 变成 `OutboxEvent { kind: "approval", key, channel, chatId: "", text, card }`（`approval-outbox.test.ts` 断言带 `card`、不走旧 `sender`）。 |
| 5 | `build/dot-core/src/bridge/feishu-card.ts` + `feishu-transport.ts` | `buildApprovalCard({ approvalId, tier, summary, what, proposal? }): FeishuCard`；`buildDecisionCard(outcome, detail)`；`toCardCallbackResponse(card)`；`patchCard(messageId, card)` | 卡片 1.0 结构，按钮 `action.value` 为 `{ approvalId, decision }`；`card.action.trigger` 回调响应必须是 `{ card: { type: "raw", data: <卡片JSON> } }`，否则飞书按点击时版本落定把结果卡冲掉。 |
| 6 | `build/dot-core/src/bridge/outbox-host.ts` + `outbox/outbox.ts` + `outbox/seen-store.ts` | `configureOutboxHost({ config, defaultChatId, sender? })`、`submitToOutbox(event)`；`createOutbox` 的 `submit` / `flush` / `dispose`；`SeenFileStore` | `OutboxEvent.kind = "approval"` 按统一 `key`（`approval:<id>`）去重直发并透传 `card`；`paused` 同路径按 `key`（含暂停时刻）去重直发，不进 `notice` 的正文哈希去重；`approval_cleanup` 按批折叠（`pending: true` 的待决策卡不折叠，仍按 `orphan:<id>` 去重）；已发标记统一落 `outbox/seen-store.ts` 的 `push-seen.jsonl`（追加式 JSONL，旧 `outbox/seen.json` 启动迁移）；出口自身不 await 发送，sender 自己记失败。 |
| 7 | `build/dot-core/src/bridge/server.ts` | `POST /api/approvals/answer` → `handleApprovalAnswer`；`POST /api/approvals/resend` → `handleApprovalResend`（未过期且任务未终态的审批单，`buildApprovalCard` → `createFeishuAppBotSender` → `sendCard`） | `/api/approvals/answer` 鉴权 `x-dot-bridge-token`；先转发网关 decide，失败走 `answerLocally`（`bridge/approvals.ts` `answerApproval` → `decideApproval` + `recordDecision` + `resumeAfterDecision` + `signalDispatcherWake`）。`resend` 需要 `appBotSender` 已就绪，否则 503 `push_not_ready`。 |
| 8 | `build/tools/feishu-ws.mjs` + `bridge/feishu-card.ts` | `card.action.trigger` → `createCardActionHandler` → `handleApprovalCardAction` → `parseCardActionValue` → `answerApprovalViaBridge` → `handleApprovalCardAction` → `buildDecisionCard` → `updateCard`（`patchCard`）→ `toCardCallbackResponse` | 回调在 `feishu-ws.mjs` 注册，`by: "feishu"`；`answerApprovalViaBridge` 调 `POST {bridgeBase}/api/approvals/answer`，把桥响应映射成 `CardOutcome`（`agreed`/`rejected`/`already`/`expired`/`error`…）；已决单桥回 409 `already_decided`，这里照实报「不重复记账」。 |
| 9 | `build/dot-core/src/bridge/routes.ts` | `POST /dot/bridge/v1/approvals/:id/decide` → `handleDecide` | 审批落定后 `decideApproval` → `resumeAfterDecision` → `deps.onWorkQueued?.()`（`index.ts` 里是 `wakeDispatcher` → `Dispatcher.wake()`，经 `dispatch-wake` 文件跨进程叫醒派发器）；可选 `deps.onApprovalDecided`（自我优化提案/补丁链）。 |

某一步不动时，先看 `GLOSSARY#审批` / `GLOSSARY#手` / `GLOSSARY#派发器`，架构取舍看 `ADR-0005`、`ADR-0001`。操作步骤看 [playbooks/approval-not-triggered.md](playbooks/approval-not-triggered.md) 和 [playbooks/task-stuck.md](playbooks/task-stuck.md)。
