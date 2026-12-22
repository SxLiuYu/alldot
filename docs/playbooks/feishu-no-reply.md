# 飞书消息没回

什么时候看这页：用户在飞书发消息，聊天窗没有任何回复（含直答、任务受理、审批卡按钮无反应）。

## 看哪几个文件

- `build/tools/feishu-ws.mjs`（长连接适配器、`im.message.receive_v1`、`card.action.trigger`、`replyText`）
- `build/tools/feishu-message-pipeline.mjs`（`createMessageProcessor`、`createBridgeRequester`）
- `build/tools/feishu-dedupe.mjs`（`FeishuDedupeStore`，默认 `~/.allbot/dot/feishu-dedupe.json`）
- `build/dot-core/src/bridge/routes.ts`（`registerBridgeRoutes`、`POST /dot/bridge/v1/messages` 与 v2 `/messages`）
- `build/dot-core/src/bridge/messages.ts`（`createUnifiedMessageEntry` 幂等，`state/messages-state.json`）
- `build/dot-core/src/bridge/message-router.ts`（`processMessage`）
- `build/dot-core/src/reply/index.ts`（`createReplyService`）
- `build/dot-core/src/bridge/feishu-transport.ts`（`sendText`、`patchCard`）

## 查什么

1. `feishu-ws.mjs` 进程活着吗？日志有没有 `启动长连接` / `长连接已建立`，以及 `回复失败`、`已回复`；先跑 `node build/tools/dot-errors.mjs --hours 6`。
2. 飞书侧能否进到大脑：
   - 看 `~/.allbot/dot/logs/` 里 `[统一消息入口]` 日志或 `feishu-ws` 日志有没有 `POST /messages` 的报错；
   - 桥地址默认 `http://127.0.0.1:8799`（`DOT_BRIDGE_URL` 可覆盖），`bridge-token` 在 `~/.allbot/dot/bridge-token` 是否可读；
   - 选 v2 网关是否可用；`DOT_BRIDGE_API=v1` 可回退到 8799 的 `/bridge/messages`。
3. 幂等/去重是否挡住：`~/.allbot/dot/feishu-dedupe.json` 里对应飞书消息 id 是否已标 done；`~/.allbot/dot/state/messages-state.json` 里对应 `message_id` 是否命中缓存（命中会返回第一次的响应，不重新处理）。
4. 统一入口自身是否返回了错误：`text` 或 `message_id` 为空时返回 400 `bad_text` / `bad_message_id`；直答报错会在日志记 `直答异常` / `直答未成功`，回复走失败说明文案；建任务失败回 `没建成：…`。
5. 审批卡按钮没反应：看 `feishu-ws.mjs` 日志「卡片按钮：… → …」与「卡片已更新」；`POST {bridgeBase}/api/approvals/answer` 是不是 401/409/503（见 `bridge/server.ts` 的 `handleApprovalAnswer` 与 `bridge/approvals.ts` 的 `answerApproval`）。

## 怎么恢复

- `feishu-ws.mjs` 没起或断了：重启该进程，确认日志出现 `长连接已建立`；检查 `channels.feishu.appId/appSecret` 凭据与网络（`feishu-http.ts` 的直连 HTTP）。
- 桥 token 读不到/mismatch：核对 `~/.allbot/dot/bridge-token` 与桥进程使用的同一份文件；token 轮换后 `feishu-ws.mjs` 每次现读即可。
- v2 网关不通：临时用 `DOT_BRIDGE_API=v1` 走 8799 `/bridge/messages`；检查 8799 是否在监听。
- `message_id` 命中了旧的失败响应：让用户重发（新 message_id），或排查第一次处理为什么失败；不要手改 `messages-state.json` 当作修复。
- 去重文件卡住某条消息：`FeishuDedupeStore` 标记在发送成功后保留 7 天；确认进程不是反复崩溃在发送前，修复后让用户重发。
- 直答超时：`reply/index.ts` 有 75 秒单次 / 150 秒总预算；查模型调用或只读查询工具超时日志。

## 何时升级

- `feishu-ws.mjs` 能收到消息、桥返回 200，但 `sendText` 持续失败（权限/限流/网络）。
- 多条不同消息在幂等与去重都正常时仍无回复，且 `dot-errors.mjs` 有持续 `[error]` / `超时`。
- 审批卡按钮回调持续 `bad_value` 或桥 409 与账本状态不一致。
- 带上 `feishu-ws` 日志片段、`dot-errors` 输出、`messages-state.json` 对应条目和桥响应原文找负责同学。
