# 文档总入口

冲突以此表为准：同一主题有多份方案 / 交接 / 验收文档时，实现以「唯一权威文件」为准，旧文档只作历史记录。本页只指路，不重抄内容。

| 主题 | 唯一权威文件 | 状态 |
| --- | --- | --- |
| 飞书消息链路 | `build/dot-core/src/bridge/messages.ts`（统一消息入口编排；路由见 `bridge/routes.ts`） | 有效 |
| 手工具注册 | `build/dot-core/src/hands/registry.ts`（`HAND_REGISTRY` / `HandRegistration` 单一登记；工具名字面量唯一来源 `hands/tool-names.ts`；单只手契约见 `hands/hand.ts` 的 `HandSpec`；`hands/catalog.ts` 的 `HAND_CATALOG` 由注册表派生） | 有效 |
| 任务状态 | `build/dot-core/src/ledger/`（`schema.ts` 建表、`types.ts` 状态取值、`db.ts` 唯一写入口 `openLedger`） | 有效 |
| 记忆写入 | `build/dot-core/src/memory/`（`index.ts` 的 `MemoryStore`） | 有效 |
| 审批策略 | `build/dot-core/src/gate/`（`judge.ts` 判档 `judgeTier`、`approval.ts` 审批状态机） | 有效 |
| 主动消息 / 出口事件 | `build/dot-core/src/outbox/`（`types.ts` 的 `OUTBOX_EVENT_KINDS` 单源 kind 与 `OutboxEvent`（`card?` / 统一 `key`）、`outbox.ts` 的 `createOutbox`、`seen-store.ts` 的统一 seen 键与 `push-seen.jsonl` 追加/迁移；推送侧 `bridge/push.ts` 的 `pickPushEvents` / `startPushLoop`（`outboxEventOf` 映射到出口）、`bridge/outbox-host.ts` 的 `submitToOutbox`） | 有效 |
| 触发器 / 主动监控 | `build/dot-core/src/proactive/index.ts`（`ProactiveMonitor`、`Trigger`） | 有效 |
| 派发循环 | `build/dot-core/src/dispatch/scheduler.ts`（`Dispatcher`） | 有效 |
| 直答 | `build/dot-core/src/reply/index.ts`（`createReplyService`） | 有效 |
| 说人话改写 | `build/dot-core/src/say/index.ts`（`createSayRewriter`） | 有效 |
| 近期对话 | `build/dot-core/src/conversation/index.ts`（`createConversationStore`） | 有效 |
| 模块地图 | `docs/ARCHITECTURE.md` | 有效 |
| 术语 | `GLOSSARY.md` | 有效 |
| 架构决策 | `docs/adr/README.md` | 有效 |

- 模块图：先看 [ARCHITECTURE.md](ARCHITECTURE.md)。
- 历史方案 / 验收 / 交接文档：平铺在 [INDEX.md](INDEX.md)（L2 附录，不再逐条维护）。
