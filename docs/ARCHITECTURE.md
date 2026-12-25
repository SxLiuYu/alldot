# charlie 模块架构（C4 L2 容器图）

什么时候看这页：第一次接手、要找某件事归哪个模块、改动前确认影响面时看。源码根是 `build/dot-core/src/`，下图每个框首行的 `src/<模块>` 都相对这里；测试文件不单独画。根文件（`config.ts`、`config-schema.ts`、`phone-mcp.ts`、`task-declared.ts`、`plugin-api.ts`）和接线入口 `build/dot-core/index.ts` 不属于 29 个模块目录，不画进图。

## 3 条最常用路径

1. **读一条飞书消息**：`bridge/routes.ts` 注册 `POST /dot/bridge/v1/messages` → `bridge/messages.ts` 的 `createUnifiedMessageEntry`（幂等）→ `bridge/message-router.ts` 分流 → 直答 `reply/index.ts` 或建任务 `ledger/` → `dispatch/scheduler.ts` 派发。
2. **加一只手工具**：按 `hands/hand.ts` 的 `HandSpec` 写实现（`hands/*.ts`）→ 注册进 `hands/catalog.ts` 的 `HAND_CATALOG`；写操作过 `gate/` 的 `judgeTier` 判档与 `decideApproval` 审批。
3. **排任务卡住**：`ledger/` 查任务与事件 → `dispatch/scheduler.ts` 的 `Dispatcher` → `progress/index.ts` 判进度 / 卡住 → `rollback/` 回滚或 `longtask/` 续跑。

## 模块图

```mermaid
flowchart LR
  subgraph ENTRY["入口与出口"]
    bridge["src/bridge<br/>入口适配：统一消息入口、飞书路由、推送循环、审批卡<br/>POST /dot/bridge/v1/messages · createUnifiedMessageEntry · registerBridgeRoutes · startPushLoop<br/>→ GLOSSARY#统一消息入口 · ADR-0003"]
    outbox["src/outbox<br/>出口事件存储与按通道发送（progress / result / approval / notice）<br/>createOutbox · OutboxEvent · OUTBOX_CHANNELS<br/>→ GLOSSARY#主动消息"]
  end

  subgraph CORE["大脑核心"]
    ledger["src/ledger<br/>SQLite 任务账本，唯一写入口（任务 / 步骤 / 事件 / 审批 / 快照）<br/>openLedger · createTask · claimTask · appendEvent<br/>→ GLOSSARY#大脑 · ADR-0001"]
    gate["src/gate<br/>六档闸门、审批状态机、模型裁判<br/>judgeTier · createApproval · decideApproval · runModelJudge<br/>→ GLOSSARY#审批 · ADR-0005"]
    dispatch["src/dispatch<br/>派发器取活循环、工人会话、派发后结算、审批后续<br/>Dispatcher · settleTask · resumeAfterDecision<br/>→ GLOSSARY#派发器"]
    proactive["src/proactive<br/>触发器轮询（文件 / 定时 / 网页 / 邮件）与来源事件<br/>ProactiveMonitor · Trigger · onTrigger<br/>→ GLOSSARY#主动监控触发"]
    agenda["src/agenda<br/>日程来源提取与议程提案（建不建、何时建）<br/>plan · runCoordinator · ScheduleProposal<br/>→ GLOSSARY#议程提案"]
    plan["src/plan<br/>任务计划、契约、里程碑与重排<br/>planTask · replan · advanceMilestone<br/>→ GLOSSARY#大脑"]
    progress["src/progress<br/>进度判定与卡住检测<br/>ProgressTracker · classifyProgress<br/>→ GLOSSARY#大脑"]
    drift["src/drift<br/>里程碑漂移判定，检查任务是否跑偏<br/>runDriftCheck · judgeDrift<br/>→ GLOSSARY#大脑"]
    memory["src/memory<br/>长期共享记忆：条目、检索、提炼<br/>MemoryStore · getMemoryStore · buildMemoryContext<br/>→ GLOSSARY#共享记忆"]
    conversation["src/conversation<br/>近期对话存储，共享记忆的短期部分<br/>createConversationStore · getSharedConversationStore<br/>→ GLOSSARY#共享记忆"]
    context["src/context<br/>上下文注入：锚点、自动压缩、回忆检索<br/>createAnchorHook · registerAnchorHook · recall<br/>→ GLOSSARY#共享记忆 · ADR-0002"]
    say["src/say<br/>把内部机器文本改写成用户可读中文<br/>rewrite · createSayRewriter · fidelityIssues<br/>→ GLOSSARY#说人话改写"]
  end

  subgraph LIMBS["手与执行"]
    hands["src/hands<br/>手工具目录与治理：内置手、审批策略、钩子<br/>HAND_CATALOG · HandSpec · createBuiltinGovernor<br/>→ GLOSSARY#手 · ADR-0001"]
    reply["src/reply<br/>直答服务与直答挂的只读查询工具<br/>createReplyService（reply/index.ts）<br/>→ GLOSSARY#直答"]
    runtime["src/runtime<br/>独立执行器适配、审批服务、进程适配器<br/>ApprovalService · ProcessExecutionAdapter<br/>→ GLOSSARY#审批"]
    agents["src/agents<br/>ZCode 委派适配：探测、隔离 home、进程管理<br/>ZCodeBridge · DelegationManager · detectZCode<br/>→ GLOSSARY#本机 MCP · ADR-0001"]
    mcp["src/mcp<br/>MCP 客户端与注册表（HTTP / SSE）<br/>McpHttpClient · McpRegistry · createFetchTransport<br/>→ GLOSSARY#本机 MCP"]
  end

  subgraph SUPPORT["支撑与自维护"]
    fs["src/fs<br/>原子写：文本与 JSON<br/>writeTextAtomic · writeJsonAtomic<br/>→ GLOSSARY#大脑"]
    security["src/security<br/>不可信内容包裹与注入扫描<br/>wrapUntrusted · scanUntrusted<br/>→ GLOSSARY#大脑"]
    sentinel["src/sentinel<br/>工具权限哨兵：服务许可判定<br/>Sentinel · getSentinel<br/>→ GLOSSARY#审批"]
    skills["src/skills<br/>技能索引与技能书检索<br/>searchSkills · findSkill · executeSkillbook<br/>→ GLOSSARY#大脑"]
    selfeval["src/selfeval<br/>失败分类与自评指标<br/>classifyFailure · collectMetrics<br/>→ GLOSSARY#大脑"]
    selfimprove["src/selfimprove<br/>自我改进：提案、补丁生成、部署、健康回看<br/>proposeImprovements · generatePatchForProposal<br/>→ ADR-0006"]
    maintenance["src/maintenance<br/>磁盘与快照清理维护<br/>sweepSnapshotsAsync<br/>→ GLOSSARY#大脑"]
    longtask["src/longtask<br/>长任务检查点与续跑<br/>LongTaskManager · getLongTaskManager<br/>→ GLOSSARY#大脑"]
    rollback["src/rollback<br/>里程碑回滚，恢复文件快照<br/>rollbackToMilestone<br/>→ GLOSSARY#大脑"]
    personalize["src/personalize<br/>用户画像与人格提示段<br/>PersonalizeStore · buildPersonalizePrompt<br/>→ GLOSSARY#共享记忆"]
  end

  bridge -->|建任务 / 查状态| ledger
  bridge -->|直答| reply
  bridge -->|出口事件投递| outbox
  bridge -->|建任务后交派发| dispatch
  reply -->|只读查询工具| ledger
  reply -->|挂只读手| hands
  dispatch -->|执行手| hands
  dispatch -->|调 executor| runtime
  dispatch -->|认领 / 结算| ledger
  dispatch -->|上下文注入| context
  hands -->|写操作判档 / 审批| gate
  gate -->|审批落库| ledger
  proactive -->|触发器命中建任务| ledger
  proactive -->|日程提案| agenda
  agenda -->|写日程事项| ledger
  runtime -->|审批判定| gate
  context -->|读任务与记忆锚点| ledger
  selfimprove -->|提案与补丁记录| ledger
```

校验：改动本页后跑 `node build/tools/check-docs.mjs`（末尾调用 `build/tools/check-architecture.mjs`）。节点首行必须是 `src/<模块目录>`；`build/dot-core/src/` 下的 29 个顶层目录（排除隐藏目录）缺节点、或节点指向不存在的目录，都会报 ERROR。
