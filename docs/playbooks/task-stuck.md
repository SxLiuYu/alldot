# 任务卡住

什么时候看这页：任务停在 `queued`、`running`、`awaiting_approval` 或 `paused` 长时间不动。

## 看哪几个文件

- `build/dot-core/src/ledger/schema.ts`（`tasks` / `steps` / `approvals` / `events` / `locks`）
- `build/dot-core/src/dispatch/scheduler.ts`（`Dispatcher.tickOnce`、`sweepOrphanedExecuting`、`sweepExpiredApprovals`、`sweepResolvedApprovals`、`sweepApprovedIntents`）
- `build/dot-core/src/dispatch/resume.ts`（`resumeAfterDecision`）
- `build/dot-core/src/dispatch/local-worker.ts` + `build/dot-core/src/progress/index.ts`（`ProgressTracker.checkAtStep`、`classifyProgress`）
- `build/dot-core/src/ledger/recover.ts`（`recover`、`latestRecoveryReport`）
- `build/dot-core/src/dispatch/wake.ts`（`wakeFileFor` / `signalDispatcherWake`）

## 查什么

1. 跑体检：`node build/tools/ledger-check.mjs --events 10`（哈希链、未收尾步骤、最近恢复报告）。
2. 看报错：`node build/tools/dot-errors.mjs --hours 24`。
3. 查账本 `~/.allbot/dot/ledger/dot.db`（只读打开）：
   - 非终态任务：`SELECT id,state,state_reason,source,updated_at FROM tasks WHERE state NOT IN ('done','failed','cancelled') ORDER BY updated_at DESC LIMIT 20;`
   - 该任务的步骤：`SELECT seq,tool,status,started_at,ended_at,error FROM steps WHERE task_id=? ORDER BY seq;`
   - 该任务的审批：`SELECT id,status,pending_until,decided_at FROM approvals WHERE task_id=? ORDER BY created_at DESC;`
   - 最近事件：`SELECT seq,ts,type,payload_json FROM events WHERE task_id=? ORDER BY seq DESC LIMIT 30;`
   - 锁：`SELECT * FROM locks WHERE task_id=?;`
4. 判断卡在哪一层：
   - `queued` 不动：看派发器日志有没有「api.runtime 不可用 / 派发器没启动 / 没领到（not_queued 或锁被占）」；看 `dispatcher.lock` 和 `dispatch-wake` 文件。
   - `running` 但最后一个 step 是 `started`：工人进程可能没了；查日志与 `recover` 报告。
   - `awaiting_approval`：看 `approvals.status` 是否 `pending`、`pending_until` 是否已过（过期会被派发器按拒绝收口）。
   - `paused`：看 `state_reason` 或最后事件是否为进度停滞 / `needs-input`（`progress/index.ts` 连续 3 个窗口无新产物叫停）。
5. 重复检查：`SELECT id,state,state_reason,source,source_ref FROM tasks WHERE state NOT IN ('done','failed','cancelled') AND id=?;` 确认不是同一 intent 建了多单。

## 怎么恢复

- 审批 pending 且已过期：等 `Dispatcher.sweepExpiredApprovals` 下一轮收口，或直接 `POST /dot/bridge/v1/approvals/<id>/decide` 明确拒绝；已批没动看 `resumeAfterDecision`。
- 审批已决但任务没收口：`POST /dot/bridge/v1/approvals/<id>/decide` 不会重复记账，派发器每轮 `sweepResolvedApprovals` 会补 `resumeAfterDecision`；急的话重启网关或直接用 `bridge/server.ts` 的 `/api/approvals/answer` 触发本地落账 + `signalDispatcherWake`。
- `queued` 且没有 worker 领：确认网关里只有一个插件实例在跑派发器、`config.dispatch.enabled` 为真、`dispatcher.lock` 与 `dispatch-wake` 不在坏路径；重启网关让 `recover` 跑一遍。
- `paused` 等输入：补输入后 `POST /dot/bridge/v1/tasks/<id>/resume`（头 `x-dot-bridge-token`，token 在 `~/.allbot/dot/bridge-token`）。
- 需要退回里程碑：用 `rollback/index.ts` 的 `rollbackToMilestone(db, opts)`（按快照恢复并记账）；长任务续跑看 `~/.allbot/dot/checkpoints/<taskId>.json` 与 `LongTaskManager.resume(taskId)`。
- 不要手改 SQL 改 `tasks.state`，一律走账本函数或桥路由。

## 何时升级

- `ledger-check` 显示哈希链断（退出码 1 且 `chain BROKEN`）或反复出现孤儿步骤。
- 重启 / `recover` 后任务仍反复回到 `queued` 或反复失败。
- 审批表有已过期 `pending` 但派发器多轮未收口，或 `events` 里同一任务反复 `needs-input`。
- 带上 `ledger-check` 输出、`dot-errors` 输出和任务号对应的四段查询结果找负责同学。
