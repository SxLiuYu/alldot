# 重复跑

什么时候看这页：同一件事建了多个任务、同一动作执行两次、同一审批出了多张卡。

## 看哪几个文件

- `build/dot-core/src/bridge/messages.ts`（`createUnifiedMessageEntry` 的 `message_id` 幂等，状态文件 `<dot>/state/messages-state.json`）
- `build/dot-core/src/bridge/message-router.ts`（`processMessage` 分流）
- `build/dot-core/src/dispatch/scheduler.ts`（`Dispatcher.start()` 单实例、`claimTask` 锁）
- `build/dot-core/src/ledger/records.ts` + `ledger/locks.ts` + `ledger/schema.ts`（`claimTask`、`acquireLock`、`uniq_open_approval`）
- `build/dot-core/src/gate/approval.ts`（`createApproval` 幂等复用、`verifyIdempotent`）
- `build/dot-core/src/proactive/index.ts` + `build/dot-core/index.ts`（`lastFired`、游标 `commit`、`__dotProactiveByLedger`）
- `build/dot-core/src/bridge/push.ts` + `outbox/outbox.ts`（`push-seen.jsonl`、`outbox/seen.json`）

## 查什么

1. 查是否真有重复任务：
   `SELECT intent, source, COUNT(*) c FROM tasks WHERE created_at >= ? GROUP BY intent, source HAVING c > 1;`（时间窗按报障时间给）
2. 看任务来源：`SELECT id, source, source_ref, state, created_at FROM tasks WHERE intent = ? ORDER BY created_at;`——`source_ref` 里带 `via`、`trigger`、`channel`、`session_id`。
3. 查事件：`SELECT seq,ts,type,payload_json FROM events WHERE type IN ('task_created','task_requeued','proactive_collected') ORDER BY seq DESC LIMIT 30;`
4. 查桥入口幂等：看 `~/.allbot/dot/state/messages-state.json` 里对应 `message_id` 是否写过；`~/.allbot/dot/feishu-dedupe.json` 里同一飞书 message id 是否被重复放行。
5. 查派发/主动监控多实例：日志里是否出现多份 `已注册工具` / `主动监控已启动`；`~/.allbot/dot/dispatcher.lock` 是否被另一个进程持有；`triggers.json` 里对应触发器 `lastFired` 与游标文件 `~/.allbot/dot/state/collector-<trigger-id>.json`。
6. 查审批重复：`SELECT id,task_id,subject_key,status FROM approvals WHERE task_id=?;` 同一 active 审批应被 `uniq_open_approval` 唯一索引挡住。
7. 查推送重复：`~/.allbot/dot/state/push-seen.jsonl` 与 `~/.allbot/dot/outbox/seen.json` 是否缺 key 或不可写；看 `dot-errors.mjs` 里 `notify` 失败。

## 怎么恢复

- 多出来的任务：`POST /dot/bridge/v1/tasks/<id>/cancel`（带桥 token），保留最早一条即可；不要删账本行。
- 同一触发器反复建任务：确认网关里只有一个派发器/主动监控实例；检查 `__dotProactiveByLedger` 去重是否因换了账本路径失效；确认失败事件有没有推进游标（`ProactiveMonitor` 只在 `commit` 时推进 UID/网页游标）。
- 同一消息重复处理：检查 `messages-state.json` 是否可写、`message_id` 是否稳定；飞书 `FeishuDedupeStore` 的条目标记 done 后不会重放，必要时让用户重发或换 message id。
- 同一审批多张卡：活动审批应复用同一张单（`createApproval` 按 `subjectKey` 复用）；若确认是历史脏数据，按审批 id 只保留一张 pending，其余走 `/api/approvals/answer` 或让派发器 `sweepOrphanedExecuting` 收口。
- 同一步执行两次：检查 `locks` 表里该任务锁是否过期或重复持有；`claimTask` 只领 `queued` 并带 `run_epoch`，确认没有绕过派发器直接改 state。

## 何时升级

- 同一来源反复出现重复任务，且 `messages-state.json`、`triggers.json` 游标都正常。
- 网关日志显示同一插件被注册多份（`主动监控已启动` / `派发器已启动` 出现多次）或 `dispatcher.lock` 争用。
- 账本出现两条 `subject_key` 相同的 active 审批（唯一索引失效或库被手改）。
- 带上重复任务列表、各自 `events` 时间线、`state/messages-state.json` 和 `triggers.json` 片段找负责同学。
