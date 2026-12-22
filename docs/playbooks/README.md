# 高频症状 playbook

什么时候看这页：用户报「不回了 / 卡住了 / 跑了两遍 / 审批没出」，先按症状进对应一页。每页固定四段：**看哪几个文件 → 查什么 → 怎么恢复 → 何时升级**。链路全景见 [trace-1..5](../traces.md)，术语见根目录 `GLOSSARY.md`。

| 症状 | 一页 | 最可能的根因一句 |
| --- | --- | --- |
| 任务卡住（一直 queued / running / awaiting_approval / paused） | [task-stuck.md](task-stuck.md) | 派发器没起或被锁挡、审批 pending 过期没收口、或工人判停滞落 paused |
| 重复跑（同一件事建了多个任务 / 同一步执行两次） | [duplicate-run.md](duplicate-run.md) | 桥入口 message_id 幂等没命中、插件被注册多份、或审批/触发器没有按 key 去重 |
| 飞书消息没回 | [feishu-no-reply.md](feishu-no-reply.md) | `feishu-ws` 没连上/去重标记卡住、桥路由或统一消息入口超时/报错 |
| 审批没触发 | [approval-not-triggered.md](approval-not-triggered.md) | 判档低于出卡档位、被自动同意/同类免卡吃掉、或推送循环/出口没把审批发出去 |

## READ-DO ① 新增一只手工具

按顺序做，每步做完再做下一步：

1. 先读 `build/dot-core/src/hands/hand.ts` 的 `HandSpec` 和一只现成的手（如 `hands/files.ts` 的 `runFilesHand`），列出这只手要填的差异面：`toolName`、`normalize`、`badActionText`、`prepare`、`gateInput`、`subjectParams`、`snapshotTarget`、`act`。
2. 新建 `build/dot-core/src/hands/<名字>.ts`，导出 `runXxxHand(deps, req, overrides?)`；写动作补 `approvalPolicy`（`auto`/`ask_once`/`always` + `onceKey`）、`approvalCard`、`lockResource`、`validate`，只读动作保持 `snapshotTarget: () => null`。
3. 在 `build/dot-core/src/hands/hand-tool.ts` 按需补工具名/描述/schema（`HandToolSpec` + `createHandTool`）；模型入参到 `HandRequest` 的转换别自己重写，用 `handRequestFrom`。
4. 在 `build/dot-core/index.ts` 用 `addHand("<name>", () => ({ name, description, parameters, run: (req, overrides) => runXxxHand(handDeps, req, overrides) }))` 注册（自动 `api.registerTool(createHandTool(spec), { optional: true })` 并进工人工具表 `handTools`）。
5. 若这只手有只读动作要给直答挂查询工具：在 `build/dot-core/src/hands/catalog.ts` 的 `HAND_CATALOG` 加一条 `HandCatalogEntry`（`readOnlyActions`、`replyTools`、`createReplyRunners`）；写手 `replyTools` 必须是 `[]`。
6. 过权限：确认 `gate/judge.ts` 的 `judgeTier` 对新工具名/动作能判出正确档位（缺规则在 `gate/policy.ts` 补），写操作会经 `hands/hand.ts` 的 `acquireApproval` → `gate/approval.ts` 的 `createApproval`；需要模型审批的动作声明 `requiresModelJudge`。
7. 接出口：不要自己发飞书/语音消息；审批单、进度、结果交给 `outbox`（`bridge/outbox-host.ts` 的 `submitToOutbox`，事件类型见 `outbox/types.ts` 的 `OutboxEventKind`）。
8. 补文档：确认 `GLOSSARY.md`「手」条用词一致，`docs/README.md` 入口表「手工具注册」仍指向 `hands/catalog.ts` + `hands/hand.ts`；长期保留的手在 `docs/traces.md` trace-2 提到。
9. 跑测试与冒烟：写 `hands/<名字>.test.ts`（闸门、审批、成功、坏动作至少各一条）→ `node build/tools/run-tests.mjs --only hands` → `node build/tools/run-tests.mjs --tsc` → 重启网关后看日志出现 `已接上 <name>`，再发一条会调这只手的消息确认走通。

## READ-DO ② 排查任务卡住 / 重复跑

按顺序做，查到的每条都带任务号记下来：

1. **先查这 3 个文件**：`build/dot-core/src/ledger/schema.ts`（`tasks` / `steps` / `approvals` / `events` / `locks` 的列与状态枚举）、`build/dot-core/src/dispatch/scheduler.ts`（`Dispatcher.tickOnce` 和四个 sweep）、`build/dot-core/src/dispatch/resume.ts`（`resumeAfterDecision`）。
2. 跑只读体检：`node build/tools/ledger-check.mjs --events 10`，看哈希链、未收尾 `steps`、最近恢复报告；退出码 1 就先处理断链或孤儿步骤。
3. 看最近报错：`node build/tools/dot-errors.mjs --hours 24`（网关日志 + `state/notify-errors.jsonl` + 账本 error/fail 事件）。
4. 直接查账本（`~/.allbot/dot/ledger/dot.db`，只读打开）：先查非终态任务 `SELECT id,state,state_reason,source,updated_at FROM tasks WHERE state NOT IN ('done','failed','cancelled') ORDER BY updated_at DESC LIMIT 20;`，再按任务号查 `steps`（有没有 `status='started'` 没收尾）、`approvals`（`status='pending'` 和 `pending_until`）、`events` 最近 30 条、`locks`。
5. **再看这 3 个文件**：`build/dot-core/src/progress/index.ts`（`ProgressTracker` / `classifyProgress` / `PROGRESS_STALL_LIMIT` 判停滞）、`build/dot-core/src/ledger/recover.ts`（重启恢复 `recover` 把无未结束 step 的 running 改回 queued）、`build/dot-core/src/dispatch/wake.ts`（`dispatch-wake` 跨进程唤醒）；查重复再翻 `bridge/messages.ts` 的 `message_id` 幂等（`state/messages-state.json`）和 `build/dot-core/index.ts` 的 `__dotProactiveByLedger` 去重。
6. 按状态分诊：`awaiting_approval` → 看 `approvals` 是否过期/已决未收口，用 `resumeAfterDecision` 或派发器每轮的 `sweepResolvedApprovals`/`sweepExpiredApprovals` 收口；`running` 且没有未结束 step → 重启网关触发 `recover`；`paused` → 调 `POST /dot/bridge/v1/tasks/<id>/resume`（带 `x-dot-bridge-token`，token 在 `~/.allbot/dot/bridge-token`）或先补输入。
7. 判断是否重复跑：同一 `intent` 出现多条 task 时，查 `events` 的 `task_created`、触发器文件 `~/.allbot/dot/triggers.json` 的 `lastFired`、`state/messages-state.json`、`state/push-seen.jsonl`、`outbox/seen.json`；确认只有一个派发器在跑（看 `dispatcher.lock` 与日志是否出现多份插件加载）。
8. 恢复动作：取消多余任务用 `POST /dot/bridge/v1/tasks/<id>/cancel`；要退回上个里程碑用 `rollback/index.ts` 的 `rollbackToMilestone(db, opts)`（会再拍一份快照）；长任务续跑看 `~/.allbot/dot/checkpoints/<taskId>.json` 与 `LongTaskManager.resume(taskId)`；不要手改 `tasks.state`，走桥路由或账本函数。
9. **何时升级**：哈希链断、`recover` 后同一任务反复回 `queued`、同一触发器/同一消息反复建任务、或 `approvals` 有 pending 但 `pending_until` 已过且 `sweepExpiredApprovals` 没动它——带上 `ledger-check` 输出、`dot-errors` 输出和对应 SQL 结果找负责同学。
