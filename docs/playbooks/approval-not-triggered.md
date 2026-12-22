# 审批没触发

什么时候看这页：写操作没有出请示卡、审批卡没推到聊天窗、或点了同意后任务没继续。

## 看哪几个文件

- `build/dot-core/src/gate/judge.ts`（`judgeTier` 六档判定）与 `gate/index.ts`
- `build/dot-core/src/hands/hand.ts`（`runHandShell`、`acquireApproval`、`applyModelJudge`、`ApprovalPolicy`、`forceManualApproval`、`requiresModelJudge`）
- `build/dot-core/src/gate/approval.ts`（`createApproval`、`decideApproval`）
- `build/dot-core/src/gate/model-judge.ts`（`runModelJudge`）
- `build/dot-core/src/ledger/schema.ts`（`approvals` 表、`uniq_open_approval`）
- `build/dot-core/src/bridge/push.ts`（`pickPushEvents`、`startPushLoop`、`buildApprovalCard` 调用点）
- `build/dot-core/src/bridge/feishu-card.ts`（`buildApprovalCard`、`handleApprovalCardAction`）
- `build/dot-core/src/bridge/server.ts`（`POST /api/approvals/answer`、`POST /api/approvals/resend`）
- `build/dot-core/src/bridge/outbox-host.ts` + `outbox/outbox.ts`（出口提交与去重）
- 配置：`build/dot-core/src/config.ts` / `config-schema.ts` 的 `approvals.*`、`notify.*`

## 查什么

1. 账本里有没有审批单：
   - `SELECT id,task_id,tool,status,pending_until,created_at FROM approvals ORDER BY created_at DESC LIMIT 20;`
   - `SELECT id,state,state_reason FROM tasks WHERE id=?;`（应能看到 `awaiting_approval` 或已恢复状态）
   - `SELECT seq,ts,type,payload_json FROM events WHERE task_id=? AND type LIKE 'approval_%' ORDER BY seq DESC LIMIT 20;`
2. 是不是根本不需要出卡：
   - `judgeTier` 判 1～3 档（只读/安全）不会出卡；
   - `config.approvals.auto_approve_max_tier` 覆盖的档位自动同意（默认 0，只能覆盖到配置值）；
   - `approvalPolicy` 为 `ask_once`/`always` 时不自动同意；同任务同类已有过人工批准时 `findAskOnceApproval` 会免卡（`approval_ask_once_reused` 事件）；
   - 动作声明了 `requiresModelJudge` 且模型裁判通过（`model_judge_approved`/自动执行）则不一定出卡；模型裁判超时/没结论会回到出卡。
3. 审批单建了但没推到聊天窗：
   - `config.notify.enabled` 是否为真，`notify.feishu_app_chat_id` 是否配置（出口默认会话）；发送器是否配置成功（`bridge/server.ts` 启动日志「推送已开…」或「推送没开…」）；
   - `~/.allbot/dot/state/push-seen.jsonl` 是否已有 `approval:<id>`（去重后不重发，跨重启生效）；
   - `~/.allbot/dot/outbox/seen.json` 是否有该 key；
   - 重启后需要补发：`POST /api/approvals/resend`（8799 桥，需 `appBotSender` 就绪，否则 503 `push_not_ready`）。
4. 卡发了但点了没反应：看 `feishu-ws.mjs` 日志是否有 `卡片按钮：…`、`卡片已更新`；调 `POST /api/approvals/answer` 的响应是 200 还是 409（`already_decided` / `expired`）/ 401 / 503。
5. 批了但任务不动：看 `resumeAfterDecision`（`dispatch/resume.ts`）结果与 `dispatch-wake` 是否更新、派发器日志是否重排；多张 pending 时任务会等其它 pending 都决完。

## 怎么恢复

- 账本无审批单：先确认动作确实走 `runHandShell` 与 `judgeTier`（不要绕过手直接调工具），再查 `gate/judge.ts` 判档规则与 `hands/hand.ts` 的策略；必要时在 `gate/policy.ts` 补规则或调整手的 `approvalPolicy`，改配置后重启对应进程。
- 审批单存在但没推送：检查 `notify.enabled`、`feishu_app_chat_id` 和发送器配置；`push-seen.jsonl` 里已有 key 的可调 `/api/approvals/resend` 重发卡片；确认 outbox 的 `merge/dedupe/approvalFold` 开关没有把审批折叠掉。
- 过期后无法点：`approvals.pending_until` 已过会按拒绝收口（`approval_expired`），重新发起动作建新单；不要改数据库里的 status。
- 已决但任务没收口：派发器每轮 `sweepResolvedApprovals` 会补 `resumeAfterDecision`；也可调网关 `POST /dot/bridge/v1/approvals/<id>/decide` 或重启网关；`bridge/server.ts` 的 `answerLocally` 落账后会写 `dispatch-wake` 叫醒派发器。
- 模型审批误拦：看 `approvals.model_judge_enabled` / `model_judge_model` 配置与 `gate/model-judge.ts` 日志；模型不可用时按原规则出卡。

## 何时升级

- 动作明明是写操作，`approvals` 表里始终没有记录，且 `judgeTier` 规则与配置都检查过。
- 审批单 created 但 `pickPushEvents` 从不产出审批事件（推送循环没在跑或账本读失败）。
- 同一审批反复卡在 `approved`/`executing` 不收口，或 `approval_execution_orphaned` 反复出现。
- 带上任务与审批 id、`events` 中的 `approval_*` 片段、`dot-errors.mjs` 输出和通知配置（脱敏）找负责同学。
