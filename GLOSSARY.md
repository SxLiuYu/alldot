# Charlie

个人的唯一大脑：所有入口和肢体都把判断、记忆、审批和任务交给它。

## Language

术语权威表。每个词条按固定分面写：词条 / 唯一含义 / 所属目录 / 同名不同义 / 代码规范名 / scope note / _Avoid_。
码上同名或口语同词但指不同东西的，必须先看「同名不同义」，再决定用哪个。代码路径以 `build/dot-core/` 为根时省略前缀 `build/dot-core/`。

### 名词（15 条）

**大脑**:
Charlie：唯一拥有任务账本、记忆、审批规则和派发逻辑的部分。
- 所属目录：`build/dot-core`（`build/dot-core/src/ledger`、`build/dot-core/src/dispatch`、`build/dot-core/src/gate`、`build/dot-core/src/proactive`、`build/dot-core/src/memory`）
- 同名不同义：模型池（3065 上的模型服务）只是被大脑调用的模型来源，不是大脑；网关是运行载体，不是判断主体
- 代码规范名：`dot-core` 插件（`build/dot-core/package.json` 的 `pluginId: "dot-core"`）；账本 `LedgerDb`、任务 `TaskRow`、派发 `Dispatcher`
- scope note：指判断、账本、审批、派发的归属时用；指模型服务、网关、飞书机器人时不用
_Avoid_: dotd, AllBot, 后端

**肢体**:
接入大脑、替大脑做事或传话的外部组件。
- 所属目录：`build/dot-core/src/hands`（手）、`build/dot-core/src/bridge`（入口适配器）、`build/tools/feishu-ws.mjs`（飞书适配器）、`allbot-src/mobile`（言出）
- 同名不同义：工人会话（`build/dot-core/src/dispatch/local-worker.ts` 里的执行者）是大脑内部干活的执行者，不是肢体
- 代码规范名：`HandSpec`（手）、`UnifiedMessageDeps` 注入的入口适配器
- scope note：泛指入口与手时用；具体到一项能力用「手」，具体到对话端用「入口」
_Avoid_: 分支, 渠道, 端, 四肢

**入口**:
用户和大脑说话的一端。飞书 charlie 机器人和言出都是入口。
- 所属目录：`build/dot-core/src/bridge`（统一消息入口与飞书适配）、`build/tools/feishu-ws.mjs`、`allbot-src/mobile`（言出）
- 同名不同义：`POST /dot/bridge/v1/messages` 是接口路径，不是入口本身
- 代码规范名：`UnifiedMessageBody`、`createMessageRouter`（`build/dot-core/src/bridge/message-router.ts`）；`feishu` 通道（`OUTBOX_CHANNELS.feishu`）
- scope note：指人机对话的一端时用；指 HTTP 路由、工具面时不用
_Avoid_: 机器人, 应用, 客户端

**适配器**:
只做协议转换、消息收发和展示，不持有状态、不自己做判断的入口实现。
- 所属目录：`build/dot-core/src/bridge`（`feishu-transport.ts`、`feishu-card.ts`）、`build/tools/feishu-ws.mjs`
- 同名不同义：`ProcessExecutionAdapter`（`build/dot-core/src/runtime/process-adapter.ts`）是运行时执行适配器，不是入口适配器
- 代码规范名：`feishu-transport.ts` / `feishu-card.ts`（飞书适配）；`feishu-ws.mjs`
- scope note：说入口侧纯转发实现时用；说入口身份时用「入口」，说能力时用「手」
_Avoid_: 小脑, 分流器, 机器人逻辑

**飞书 charlie 机器人**:
Charlie 的飞书入口，纯适配器：收消息、发消息、渲染卡片与附件，不做理解、不存历史、不建任务。
- 所属目录：`build/tools/feishu-ws.mjs`、`build/dot-core/src/bridge`（`feishu-transport.ts`、`feishu-card.ts`）
- 同名不同义：飞书开放平台 API 与卡片回调（`handleApprovalCardAction`）是协议面，不是机器人身份
- 代码规范名：`feishu` 通道（`build/dot-core/src/outbox/types.ts` 的 `OUTBOX_CHANNELS.feishu`）；`feishu-ws.mjs`
- scope note：指飞书聊天里的入口适配器时用；说某次发消息动作时用 `OutboxEvent` / `PushEvent`
_Avoid_: 语音助手, charlie 语音助手, Charlie 项目, charlie 日历

**言出**:
手机上的 App，既是入口又是大脑的手。
- 所属目录：`allbot-src/mobile`（包名 `com.wangzan101.mika`）；Charlie 侧 `build/dot-core/src/hands/phone.ts`、`build/dot-core/src/hands/phone-task.ts`、`build/dot-core/src/reply/phone-query.ts`
- 同名不同义：`mika_*` 工具名是手机侧 MCP 工具，不是言出入口身份
- 代码规范名：`phone`（只读手）、`phone_task`（任务手，`PHONE_TASK_TOOL_NAME`）、`query_phone`（直答只读工具）
- scope note：指手机 App 时用；说具体手机能力时用 `phone` / `phone_task`
_Avoid_: mika, 言出 APK, 内置助手

**本机 MCP**:
电脑上的手：Charlie 的专用手、LocalMCP 总线、本机 ZCode。
- 所属目录：`build/dot-core/src/hands/localmcp.ts`、`build/dot-core/src/agents/zcode`
- 同名不同义：手机言出的 MCP 服务（`build/dot-core/src/phone-mcp.ts`）不是本机 MCP
- 代码规范名：`localmcp` 手（`LOCALMCP_TOOL_NAME = "localmcp"`）；其余本机手在 `build/dot-core/src/hands`
- scope note：指电脑侧工具面时用；单指某一台机器或某一个 MCP 服务时不用
_Avoid_: MCP 服务（单指某一台时）

**LocalMCP**:
本机的工具总线，负责发现和调度本机引擎，不持有任务账本或记忆。
- 所属目录：`build/dot-core/src/hands/localmcp.ts`
- 同名不同义：「本机 MCP」是面向用户的统称，LocalMCP 是其中的总线组件
- 代码规范名：`LOCALMCP_TOOL_NAME`、`LOCALMCP_ACTIONS`（`agents / result / dispatch / cancel`）
- scope note：精确指总线时用；泛指电脑上的手时用「本机 MCP」
_Avoid_: 本地大脑, 第二大脑

**手**:
大脑可调用的一项工具能力，例如读写文件、发消息、操作浏览器、操作手机。
- 所属目录：`build/dot-core/src/hands`（`registry.ts` 的 `HAND_REGISTRY` 单一登记；`tool-names.ts` 是手工具名唯一来源；`catalog.ts` 只做派生汇总；每个 `*.ts` 一个手）
- 同名不同义：`build/dot-core/src/reply/*-query.ts` 与 `query_schedule` 是直答挂的只读查询工具，不是手；`practice` 是练习工具
- 代码规范名：`HandSpec`（`build/dot-core/src/hands/hand.ts`）、`HandRegistration` / `HAND_REGISTRY`（`build/dot-core/src/hands/registry.ts`）、`*_TOOL_NAME`（`build/dot-core/src/hands/tool-names.ts`）、`HAND_CATALOG`（`build/dot-core/src/hands/catalog.ts`，由 `HAND_REGISTRY` 派生）、`DOT_HAND_TOOL_NAMES`
- scope note：指可被执行的能力时用；说模型、skill、插件时不用
_Avoid_: 工具, 技能, 插件

**统一消息入口**:
大脑接收用户一句话的唯一接口。大脑在这里决定直接回答、查数据还是建任务。
- 所属目录：`build/dot-core/src/bridge`（`messages.ts`、`message-router.ts`、`message-entry-types.ts`、`routes.ts`）
- 同名不同义：`POST /dot/bridge/v1/messages` 是接口路径；`UnifiedMessageBody` 是返回体，不是入口概念本身
- 代码规范名：`POST /dot/bridge/v1/messages`、`createMessageRouter`、`UnifiedMessageBody`
- scope note：说「一句话进来后的总入口」时用；说单个入口或直答内部函数时不用
_Avoid_: 直答通道, /reply, 分流器

**直答**:
大脑在统一消息入口内直接给出的回答，不建任务。
- 所属目录：`build/dot-core/src/reply`（`index.ts`）、`build/dot-core/src/say`（说人话改写）
- 同名不同义：`build/dot-core/src/say` 的改写层不是直答本身；`OutboxEvent` 的 `result` / `progress` 推送不是直答
- 代码规范名：`ReplyOutcome` / `ReplyFn` / `createReplyService`（`build/dot-core/src/reply/index.ts`）；`UnifiedMessageBody.kind = "answer"`
- scope note：说入口内不建任务的回答时用；说任务进度 / 结果推送时不用
_Avoid_: 本地快答, 本地智能

**快路径**:
肢体不经过大脑就能做完的确定性动作（例如手机本地闹钟、快捷开关）；做完必须向大脑回报。
- 所属目录：`allbot-src/mobile`（言出端本地执行）
- 同名不同义：大脑的直答（`ReplyOutcome`）经过大脑，不是快路径；`phone` / `phone_task` 是大脑调用的手，不是快路径
- 代码规范名：无统一导出（言出 Kotlin 侧本地执行；Charlie 侧无对应类型）
- scope note：说肢体本地完成且要回报的确定性动作时用；说大脑给出的回答时用「直答」
_Avoid_: 本地智能, 自治

**主动消息**:
大脑自己发起并送到入口的消息：巡检报告、晨报、行情、任务进度与结果、审批卡、提醒。
- 所属目录：`build/dot-core/src/proactive`（触发与监控）、`build/dot-core/src/bridge/push.ts`（推送）、`build/dot-core/src/outbox`（出口事件与统一 seen 键）
- 同名不同义：`ProactiveMonitor` 触发后是建任务（`onTrigger`）；真正发消息走 `PushEvent` / `OutboxEvent`，两层不要混说（`PushEvent` 是 push 生产者视图，`OutboxEvent` 是出口统一事件）
- 代码规范名：`ProactiveMonitor`、`PushEvent`、`OutboxEvent`（`OUTBOX_EVENT_KINDS` 单源 6 种 `kind: progress | result | approval | approval_cleanup | notice | paused`；`card?` 带审批卡 JSON、统一 `key` 全键 `approval:<id>` / `orphan:<id>` / `paused:<id>:<ts>` / `progress:<id>:<bucket>` / `result:<id>[:part:N]`）、`PushSend`、`SeenFileStore` / `normalizeSeenKey`（`outbox/seen-store.ts`，统一落 `push-seen.jsonl` 追加式 JSONL）
- scope note：说大脑主动发出的用户消息时用；说触发器生成任务时用「触发器」
_Avoid_: 推送任务, 定时消息

**审批**:
对写操作与危险动作的放行决定。档位判定、是否自动同意、出卡内容全由大脑负责；入口只渲染卡片和回传用户点击。
- 所属目录：`build/dot-core/src/gate`（档位与模型审批）、`build/dot-core/src/hands/hand.ts`（`ApprovalPolicy`）、`build/dot-core/src/bridge`（`approvals.ts`、`feishu-card.ts`）
- 同名不同义：`HandDeps.notify` 是审批单建好后的通知回调，不是放行决定本身
- 代码规范名：`ApprovalPolicy`、`ApprovalRow`、`buildApprovalCard`、`handleApprovalCardAction`
- scope note：说放行决定时用；说卡片渲染时用 `FeishuCard` / `buildApprovalCard`
_Avoid_: 确认框, 人工审核

**共享记忆**:
所有入口共用的一份长期记忆和近期对话，不按入口各存一份。
- 所属目录：`build/dot-core/src/memory`（长期记忆）、`build/dot-core/src/conversation`（近期对话）
- 同名不同义：言出本机的对话不是共享记忆；飞书旧历史文件（已移除）不是共享记忆
- 代码规范名：`ConversationContextStore`（`build/dot-core/src/bridge/message-entry-types.ts`）、`memory` 模块（`build/dot-core/src/memory/index.ts`）
- scope note：说跨入口共享的一份记忆时用；说某个入口本地缓存 / 日志时不用
_Avoid_: 各端历史, 入口记忆

## 代码层动词与事件

分面命名用「领域·动作·对象·触发源」四段点号（如 `feishu.message.reply` 用户动作 / `bot.reply` 系统动作 / `reply.permission` 权限）。下面三组是代码里最容易撞名的词；每个词都给真实导出名，仓库里没有的名字明确写「无此导出」，不要凭记忆写。

### reply 三义

**回复草稿（brain.reply.draft）**:
`build/dot-core/src/reply` 的直答服务针对一条用户消息生成的候选回答（成功 / 失败两种结果），尚未发送给用户。
- 唯一含义：直答服务内部产物；成功分支的文本是 `ReplyOutcome.reply`
- 所属目录：`build/dot-core/src/reply`（`index.ts`）
- 同名不同义：外发回复（`UnifiedMessageBody` / `OutboxEvent`）、说人话改写（`SayRewrite`）、模型的工具调用结果
- 代码规范名：`ReplyOutcome`、`ReplyInput`、`ReplyFn`、`createReplyService`。仓库没有 `ReplyDraft` 导出
- scope note：说大脑内部生成直答文本时用；说已经发到入口的消息用「外发回复」，说改写用「说人话改写」
- 分面名：`brain.reply.draft`（领域·动作·对象·触发源）
_Avoid_: ReplyDraft（不存在）, text, answer

**外发回复（bridge.reply.outbound）**:
bridge 把统一消息入口的结果或出口事件真正发回入口的那一条消息。
- 唯一含义：入口适配器收到的最终文本 / 卡片；统一消息结果带 `kind: "answer"`，主动外发走 `OutboxEvent`
- 所属目录：`build/dot-core/src/bridge`（`message-router.ts`、`message-entry-types.ts`、`push.ts`）、`build/dot-core/src/outbox`（`types.ts`）
- 同名不同义：`ReplyOutcome`（只是草稿）、`SayRewrite`（只是改写）、`FeishuCard`（只是卡片 JSON）
- 代码规范名：`UnifiedMessageBody`（`text` / `silent` / `kind`）、`PushEvent`、`OutboxEvent`。仓库没有 `OutboundReply` 导出
- scope note：说发给用户的最终文本时用；说大脑内候选答案时用「回复草稿」
- 分面名：`bridge.reply.outbound`（领域·动作·对象·触发源）
_Avoid_: OutboundReply（不存在）, 回复草稿

**说人话改写（say.rewrite.text）**:
`build/dot-core/src/say` 把内部账本 / 闸门生成的机器文本改写成用户可读中文的改写层；失败原样返回，不判档、不记账。
- 唯一含义：保真改写函数；数字、路径、编号原样保留，超长才截断并保留结论
- 所属目录：`build/dot-core/src/say`（`index.ts`）
- 同名不同义：回复草稿（`ReplyOutcome`）、外发回复（`UnifiedMessageBody`）、模型审批提示词（`build/dot-core/src/gate`）
- 代码规范名：`SayRewrite`、`SayComplete`、`SayRewriteOptions`、`rewrite()`、`createSayRewriter()`、`fidelityIssues()`。仓库没有 `Say` 类型导出
- scope note：说对内部文本做保真改写时用；说模型直接回答时用 `ReplyOutcome`
- 分面名：`say.rewrite.text`（领域·动作·对象·触发源）
_Avoid_: Say（不存在）, 翻译器

### notify 四义

**审批通知回调（hand.approval.notify）**:
手在创建审批单后通知入口 / 推送层的回调，只接收 `approvalId`，返回是否通知成功。
- 唯一含义：审批单落库后的通知钩子，不负责推送内容格式
- 所属目录：`build/dot-core/src/hands`（`hand.ts`、`builtin.ts`）
- 同名不同义：天猫精灵手动作 `notify`（主动播报）；主动消息推送（`PushEvent`）；系统提示（`OutboxEventKind = "notice"`）；飞书卡片渲染
- 代码规范名：`HandDeps.notify`、`BuiltinHookDeps.notify`（`(approvalId: string) => Promise<{ ok: boolean; detail: string }>`）。仓库没有 `HandNotify` 类型导出
- scope note：说手拿审批单后触发通知时用；说真正把消息发出去时用 `PushSend` / `OutboxEvent`
- 分面名：`hand.approval.notify`（领域·动作·对象·触发源）
_Avoid_: HandNotify（不存在）, 推送

**主动监控触发（proactive.trigger.fire）**:
`ProactiveMonitor` 轮询触发器命中后调 `onTrigger`，由大脑建任务；不是直接往入口推文本。
- 唯一含义：触发器从配置到命中并派任务的过程
- 所属目录：`build/dot-core/src/proactive`（`index.ts`、`heartbeat.ts`、`install-triggers.ts`）
- 同名不同义：`PushEvent` / `OutboxEvent`（真正推送）、`Trigger`（触发器配置）、`SourceEventStore`（来源事件记录）
- 代码规范名：`ProactiveMonitor`、`Trigger`（`type: "file_change" | "schedule" | "web_change" | "email"`）、`onTrigger(trigger, sourceEvents?)`。仓库没有 `ProactivePush` 导出
- scope note：说触发器轮询与派任务时用；说用户收到消息时用「主动消息」
- 分面名：`proactive.trigger.fire`（领域·动作·对象·触发源）
_Avoid_: ProactivePush（不存在）, 定时消息

**系统提示 / 通知（outbox.notice.system）**:
大脑给用户看的非任务进度类系统文案（失败兜底、生命周期通知），在出口事件里归 `kind: "notice"`；在统一消息入口里是 `UnifiedMessageBody` 的普通 `text`。
- 唯一含义：`OutboxEventKind` 的 `"notice"` 与相关文案构造函数
- 所属目录：`build/dot-core/src/outbox`（`types.ts`）、`build/dot-core/src/bridge`（`message-format.ts`、`push.ts`、`approval-notice.ts`）
- 同名不同义：`ApprovalNotice`（审批文案构造器，不是通用系统提示）、`HandDeps.notify`（回调）、`FeishuCard`（卡片 JSON）
- 代码规范名：`OUTBOX_EVENT_KINDS` 的 `"notice"`（`OutboxEventKind` 由它派生）、`buildFallbackNoticeText()`（`build/dot-core/src/bridge/message-format.ts`）、`approvalLifecycleNotice()`。仓库没有 `SystemNotice` 导出
- scope note：说系统级说明 / 兜底文案时用；说审批单通知时用 `ApprovalNotice`
- 分面名：`outbox.notice.system`（领域·动作·对象·触发源）
_Avoid_: SystemNotice（不存在）, 报错

**飞书卡片渲染（feishu.card.render）**:
把审批单 / 审批结果渲染成飞书卡片 JSON（`FeishuCard`）并解析回调的纯函数层。
- 唯一含义：卡片 JSON 构造、回调值解析与回调响应转换
- 所属目录：`build/dot-core/src/bridge/feishu-card.ts`
- 同名不同义：`PushSend`（发送函数）、`OutboxEvent`（事件记录）、`ApprovalNotice`（文本通知）
- 代码规范名：`FeishuCard`、`buildApprovalCard`、`buildDecisionCard`、`toCardCallbackResponse`、`parseCardActionValue`、`createCardActionHandler`。仓库没有 `CardRender` 导出
- scope note：说卡片 JSON 构造 / 回调解析时用；说发送与展示结果时用 `PushSend`
- 分面名：`feishu.card.render`（领域·动作·对象·触发源）
_Avoid_: CardRender（不存在）, 卡片消息

### schedule 三义

**议程提案（agenda.proposal.plan）**:
`build/dot-core/src/agenda` 从日程来源提取事项后，由纯代码算出的「建不建、何时建」计划（`ScheduleProposal`）。
- 唯一含义：议程规划结果，含 `action`（`create | confirm_time | ignore | already_scheduled`）与候选时间
- 所属目录：`build/dot-core/src/agenda`（`planner.ts`、`store.ts`、`coordinator.ts`）
- 同名不同义：派发器取活循环（`build/dot-core/src/dispatch/scheduler.ts`）、触发器定时条件 `Trigger.type = "schedule"`、直答工具 `query_schedule`（只读查日程）
- 代码规范名：`ScheduleProposal`、`ProposalAction`、`AgendaStore`。仓库没有 `AgendaRule` 导出
- scope note：说日程提取后的建任务计划时用；说派发器调度或触发器定时条件时不用
- 分面名：`agenda.proposal.plan`（领域·动作·对象·触发源）
_Avoid_: AgendaRule（不存在）, 日程规则

**派发器（dispatch.scheduler.tick）**:
`build/dot-core/src/dispatch/scheduler.ts` 的 `Dispatcher` 取活循环：认领 queued 任务、起工人会话、结算；不判档、不批审批。
- 唯一含义：任务派发循环与每轮 tick
- 所属目录：`build/dot-core/src/dispatch/scheduler.ts`
- 同名不同义：议程提案（`build/dot-core/src/agenda`）、触发器定时（`build/dot-core/src/proactive`）、直答查询日程工具 `query_schedule`
- 代码规范名：`Dispatcher`、`DispatcherDeps`、`DispatchVerifyResult`、`USER_CONTROL_PREFIX`。仓库没有 `DispatchScheduler` 导出（文件名叫 `scheduler.ts`）
- scope note：说任务派发循环时用；说日程或触发器时不用
- 分面名：`dispatch.scheduler.tick`（领域·动作·对象·触发源）
_Avoid_: DispatchScheduler（不存在）, 定时器

**定时触发器参数（proactive.trigger.schedule）**:
`Trigger` 中 `type: "schedule"` 的定时条件，目前用 `condition.everyMinutes`（每 N 分钟）表达；由消息命令创建 / 修改。
- 唯一含义：定时触发器配置，不是立即执行
- 所属目录：`build/dot-core/src/proactive/index.ts`（`Trigger` / `TriggerType`）、`build/dot-core/src/bridge/message-commands.ts`（`trigger_create` / `trigger_update`）
- 同名不同义：`query_schedule` 工具（`build/dot-core/src/reply/feishu-schedule.ts`，只读查飞书主日历 `today / tomorrow`，不建触发器）；`ScheduleProposal`（议程提案）；`Dispatcher`
- 代码规范名：`TriggerType` 的 `"schedule"`、`Trigger.condition.everyMinutes`、消息命令 `trigger_create` / `trigger_update`。仓库没有 `AgendaSchedule` 导出
- scope note：说定时触发器配置时用；说查日历工具或议程提案时不用
- 分面名：`proactive.trigger.schedule`（领域·动作·对象·触发源）
_Avoid_: AgendaSchedule（不存在）, 每日任务
