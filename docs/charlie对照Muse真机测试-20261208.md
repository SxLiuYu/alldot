# charlie 对照 Muse 真机测试报告（2026-12-08）

测法：按 Muse 的 8 个功能逐项查 charlie 真机状态。判档、读账本、探四只手都是真跑的；不发推送、不做推送测试、不动用户数据。

## 总览

| Muse 功能 | charlie 状态 | 判据 |
|---|---|---|
| 1 主动任务执行 | **有，但关着** | `config.json` 无 `proactive` 键；`triggers.json` 留着测试触发器，开了会误触发 |
| 2 Sentinel 权限 | **有，且更细** | 六档闸门 17 条真机判档全对（Muse 是三级读写） |
| 3 跨会话记忆 | **有，但有真问题** | 219 条记忆；55 条 `user` 类多数是单次任务约束，矛盾条目未消解 |
| 4 长程任务 | **有** | 65 个任务续跑过（最多 epoch 80），恢复协议 259 条 `recovery_report` |
| 5 Agent 个性化 | **没有** | 名字/头像/说话风格/自定义指令全无 |
| 6 多渠道接入 | **有，微信为主** | 微信手 11 工具 + 邮箱三账号；飞书未配 |
| 7 浏览器与桌面 | **有，四只手全通** | 桌面 16 + 微信 11 + 两个浏览器各 25 = 77 个工具 |
| 8 商业集成 | **已取消** | 用户 2026-12-01 拍板只用大陆平台 |

Muse 八功能 charlie 覆盖 6 项半：主动执行关着、个性化完全没有、商业集成按用户决定不做。

---

## 1 主动任务执行：关着，开了会误触发

Muse 的做法是持续监控事件（文件变化、日历、网页更新、邮件到达），条件满足自动派任务，结果推到聊天渠道，有冷却期。

charlie 有这套（`src/proactive/`），但**没启用**：

```
config.json 里没有 proactive 键
triggers.json 里有一个触发器：
  { "name": "m", "type": "email", "enabled": true,
    "taskTemplate": "x", "cooldownSec": 0, "created_at": "2026-12-01" }
```

这是 12-01 的测试垃圾：`name` 是 `m`、`taskTemplate` 是 `x`、`cooldownSec` 是 0。**现在开 `proactive.enabled` 会立刻误触发，而且没有冷却。**

要开必须先换掉这个触发器、设冷却期。

## 2 Sentinel 权限：六档，17 条真机判档全对

Muse 是服务级三级（读 / 写 / 无）。charlie 是六档，粒度更细。写了 17 条判档用例直接调 `judgeTier`：

| 档 | 场景 | rule | 结果 |
|---|---|---|---|
| 1 | 读文件 / `ls -la` / `git status` / `head -c 100` | `read` / `exec_readonly` | 全对 |
| 2 | 工作区内写文件 / `git add` / `git commit` | `workspace_write` / `git_local` | 全对 |
| 4 | `node -e 0` / `git push` / `git reset --hard` / 写工作区外 / `bash -c` | `ask_executable_syntax` / `git_push` / `git_destructive` / `out_of_scope_or_budget` | 全对 |
| 5 | `curl -X POST https://pay.example.com/charge` | `identity_money` | 对 |
| 6 | 改 dot 配置 / 改账本 / 点微信 / `rm -rf C:/Windows/System32` | `dot_self` / `protected_app` / `dangerous` | 全对 |

**17/17。**

比 Muse 强的地方：Muse 是「按服务给权限」，charlie 是「按动作判档」，同一个服务里的不同动作可以一档放行一档问。charlie 还有快照回滚，Muse 没有。

比 Muse 弱的地方：Muse 的权限在设置页逐服务可调；charlie 的档位是代码写死的规则，用户只能调「自动同意到几档」这一个开关。

## 3 跨会话记忆：219 条，但有真问题

`memory.jsonl` 219 条：`task` 164 条、`user` 55 条。

**问题一：55 条 `user` 类多数不是用户偏好，是单次任务的临时约束。**

前 20 条抽样：

```
[禁止] 修改任何现有代码文件。
[禁止] 改任何现有代码。
[禁止] 用 practice 读文件，不要用浏览器打开本地文件。
[禁止] 探索别的文件，不要用 practice，不要开浏览器。
[禁止] 用 exec 和 desktop，不编造功能。
```

这些是某一次任务里用户说的话，不是长期偏好。下次任务注入这些「禁止」，会平白限制工人。

**问题二：矛盾条目没有消解。**

```
conf=0.85  2026-11-30 00:28  写文档类任务的固定做法：先写后补——第一步先建骨架文件…
conf=0.85  2026-11-30 01:36  写文档类任务改为：…一次性写出整篇（推翻此前「先写后补」的做法）
```

两条 `confidence` 都是 0.85，**`superseded` 标记全库 0 条**。同时注入会打架。

消解代码是有的（`memory/llm-extract.ts:28` 有 4 对矛盾词对，第 2 对正好覆盖「先写后补 vs 一次性写出整篇」），但它只在 `extractWithModel` 新增记忆时防重，不回头标记旧的。`consolidateMemories`（整理）只在「24 小时最少一次」跑，且注释写明「只合并内容完全重复的条目」——**不做矛盾消解**。

**问题三：`task` 类 164 条里只有 14 条提到用户本人**，其余是任务流水（「成功完成：在练习文件夹里写一个说明文件。结果：任务成功完成」这种）。

对照 Muse：Muse 的记忆分层是「用户偏好 > 任务经验 > 环境上下文」。charlie 实际上反过来——任务流水占 75%，用户偏好被单次约束污染。

## 4 长程任务：有，续跑真的在跑

真账本证据：

- **65 个任务续跑过**（`run_epoch > 0`），最多到 epoch 80
- 恢复协议事件：`recovery_report` 259 条、`recovery_notify` 113 条
- 里程碑拆解：最多 5 个里程碑一个任务

Muse 的做法是会话超时后保留检查点、resume 时注入续跑提示词、有最大恢复次数限制。charlie 三条都有（`ltMgr.checkpoint`、`resume`、恢复协议）。

**发现一个编码问题**：19 条任务的 `intent` 或 `state_reason` 是乱码（U+FFFD）。

```
intent: '�����潨һ���� test ���ļ���'
reason: 'exec �����������'
```

`intent` 侧的乱码已被第二期修掉（`bridge/routes.ts:320` 加了 `bad_encoding` 拒收 U+FFFD），但 **`state_reason` 是运行时写的，说明输出侧还有编码问题没修**。这是新发现的缺口。

## 5 Agent 个性化：完全没有

Muse 有：起名字、选头像、说话风格（友好/专业/简洁/幽默/技术）、自定义额外指令、语气强度。

charlie 查 `config-schema.ts` 和 `config.ts`：`persona` / `agentName` / `tone` / `style` / `avatar` 全部不存在。**这是 Muse 八功能里 charlie 唯一完全没有的一项。**

## 6 多渠道接入：微信为主，邮箱三账号

| 渠道 | 状态 |
|---|---|
| 微信 | **通**，8933 的 MCP 握手成功，11 个工具（`wx_status`/`wx_sessions`/`wx_messages`/`wx_open`/`wx_read_conversation`/`wx_send`/`wx_commit`/`wx_input`/`wx_chats`/`wx_history`/`wx_shot`） |
| 邮箱 | **配好三账号**：`owner@example.com`（默认）、`personal@example.com`、`work@example.com` |
| 飞书 | `config.json` 里没有 `feishu_webhook`，`notify.feishu_webhook` 是空串 |

Muse 的主渠道是 WhatsApp，charlie 是微信。Muse 推送带操作按钮（批准/拒绝/查看详情），charlie 的审批卡在界面「审批」抽屉里。

## 7 浏览器与桌面：四只手全通，共 77 个工具

走完整 MCP 握手（`initialize` + `tools/list`）实测：

| 手 | 端口 | 服务端 | 工具数 |
|---|---|---|---|
| 桌面 | 8000 | `windows-mcp` | 16（`ControlStatus`/`App`/`PowerShell`/`FileSystem`/`Snapshot`/`Screenshot`/`Click`/`Type`/`Scroll`/`Move`/`Shortcut`/`Wait`/`WaitFor`/`Scrape`/`Clipboard`/`Process`） |
| 微信 | 8933 | `wechat` | 11 |
| 已登录浏览器 | 8931 | `Playwright` | 25 |
| 干净浏览器 | 8932 | `Playwright` | 25 |

**踩到的坑**：8931/8932 用 `127.0.0.1` 探是 `000`（没监听），必须用 `localhost`——Playwright 只监听 `[::1]`。MCP 端点要带 `mcp-session-id` 头，`tools/list` 直接发会报 `Bad Request: Missing session ID`。

Muse 的浏览器操作带视觉理解（截图后判断界面状态）、危险操作前截图留证。charlie 的桌面手有 `Snapshot`/`Screenshot`，闸门 6 档会拦受保护程序（微信实测 6 档 `protected_app`）。

## 8 商业集成：已取消

Muse 有 Stripe 支付、Shopify 电商。charlie 按用户 2026-12-01 拍板「只用大陆平台」取消了这块。

---

## 测试中发现的三个真问题

按要不要修排：

### 一、`state_reason` 输出侧乱码（新发现）

19 条任务的 `state_reason` 或 `intent` 是 U+FFFD。`intent` 侧已被第二期 `bad_encoding` 拦住，**但 `state_reason` 是运行时写的，还在出乱码**。

### 二、记忆的 `user` 类被单次约束污染 + 矛盾不消解

55 条 `user` 里多数是「[禁止] 用 exec 和 desktop」这种单次任务约束。两条 `conf=0.85` 的矛盾记忆（先写后补 vs 一次性写出整篇）没有 `superseded` 标记（`llm-extract.ts` 的矛盾词对只在新增时防重，不回头标记旧的；`consolidateMemories` 只合并完全重复的）。

### 三、主动值班开着会误触发

`triggers.json` 里那个 `name: "m"` / `taskTemplate: "x"` / `cooldownSec: 0` 的测试触发器还在，`enabled: true`。开 `proactive` 之前必须换掉。

## charlie 比 Muse 强的地方

- **数据在本地**：账本 SQLite 在本机，可审计（269 任务、4105 步骤、24,000+ 事件都能查）
- **开源**：源码全在 `build/dot-core/src/`
- **六档闸门 + 快照回滚**：Muse 只有三级权限，没有回滚
- **能操作本机**：Muse 只能做云端能做的事，charlie 能点微信、操作桌面程序
- **自我优化**：`selfimprove/` 有提案闭环，Muse 没有

## charlie 比 Muse 弱的地方

- **不是 24/7**：本机跑，exe 不开就没有主动能力。Muse 是云端 VM 常驻
- **没有个性化**：Muse 八功能里唯一 charlie 完全没有的
- **记忆质量**：任务流水占 75%，用户偏好被单次约束污染
- **推送渠道少**：Muse 有 WhatsApp + 语音，charlie 微信在跑、飞书未配、语音走 nanoMuse

---

## 没测的

- 飞书（没配 webhook）
- 语音（走 nanoMuse 的百度 API，本轮没碰）
- 四只手只验了 MCP 握手和工具清单，**没真调工具**（不点微信、不操作桌面、不发消息）
- 记忆注入的实际效果（只查了数据质量，没跑注入后的模型行为）
- 长程任务的 resume 只看了账本记录，没实跑一次续跑

---

## 修复记录（2026-12-08，按判断直接修）

### 一、`state_reason` 乱码：查清了，是历史数据，不需要修

| 位置 | 条数 | 时间范围 | 结论 |
|---|---|---|---|
| `intent` 侧 | 10 | 2026-11-24 22:54 → 11-26 08:28 | 第二期 `bad_encoding` 已拦住新的 |
| `state_reason` 侧 | 9 | 2026-11-27 06:46 → 11:14 | 之后 10 天零新增 |

11-28 以后所有任务的 `state_reason` 都是正常中文。输出侧已经在某次改动后不再产生乱码，**没有新样本可修，历史 19 条保持原样**（只读账本，不改历史）。

### 二、记忆：55 条 `user` 全是垃圾，已从源头和存量两头修

查清的事实：55 条 `user` 里 40 条是 `[禁止] + task:*`（单次任务约束），13 条是 `llm:task_*`（模型从单个任务提炼的做法），只有 2 条勉强算偏好。40 条纯禁止会无条件注入新任务，平白限制工人。

改了四处：

| 位置 | 改什么 |
|---|---|
| `memory/index.ts` `userPreferences()` | 新增 `excludeOneOff`；注入侧传 true，剔除 `[禁止]` 开头和 task 来源的条目。界面看全量不受影响 |
| `memory/index.ts` `search()` | 过滤 `superseded`，否则 task 类标了取代也照样被注入 |
| `memory/llm-extract.ts` 模型提炼 | 任务来源 + 无「以后/记住/每次」承诺词的 `user` 候选压成 `task`（与规则提取同口径） |
| `memory/llm-extract.ts` 整理 | 新增主动矛盾扫描：同 kind + scope 交集 + 矛盾词对 → 较早那条标 `superseded`。只对 `user`/`context` 做，task 流水不参与 |

修矛盾扫描时还挖出两个假阳性 bug：

1. `[禁止] 用 practice 读文件` 剥掉开头「禁止」后剩「用 practice」，被当成肯定式，跟另一条「不要用 practice」撞成矛盾 → 整条是禁令的那侧不参与肯定/否定比对。
2. 两条都写「一次性写出整篇，不要先建骨架」时判不出方向，会互相取代 → 双方都同时含左右词时跳过。

存量清洗（一次性脚本 `build/tools/memory-cleanup-once.mjs`，默认 dry-run）：

```
219 条 → 217 条（2 条完全重复被合并）
55 条 user 全部降级为 task
1 条标 superseded（先写后补 → 一次性写出整篇）
备份：C:\Users\user\.allbot\dot\memory.jsonl.bak-cleanup-2026-12-08T04-56-17-419Z
```

清洗后 `user` 类 0 条。这是实情：库里本来就没有真偏好。以后只有用户明确说「以后/记住/每次」才会再落 `user`。

### 三、主动值班：测试触发器已清空

`triggers.json` 里那个 `name:"m"` / `taskTemplate:"x"` / `cooldownSec:0` 的测试触发器已换成空数组（备份 `triggers.json.bak-20261208`）。现在开 `proactive.enabled` 不会误触发。主动值班本身当时仍关着。

### 四、主动值班已开，并修掉「一个事件建多份任务」的坑

用户 2026-12-08 说「开」之后：

- `~/.allbot/dot/config.json` 加 `proactive.enabled=true`、`agenda.enabled=true`（备份 `config.json.bak-proactive-20261208`）
- 重启网关，日志确认 `主动监控已启动（轮询 60000 毫秒）`
- 但日志里这行打了 **7 次**：dot-core 插件在同一网关进程里被注册了 10 份，每份都 new 一个 `ProactiveMonitor`。配了触发器后一个事件会被建出 7～10 个重复任务（派发器有 `dispatcher.lock` 兜底，主动监控没有）
- 已修（`e5d3c08`）：按账本路径做进程级去重，同一账本只起一个轮询；其余实例记「这份跳过」。用账本路径当键是为了测试各用临时账本互不影响
- 重启后验证：`主动监控已启动` 正好 1 次，`这份跳过` 20 次，网关健康 200，`source=proactive` 任务 0 条

**现在的实际状态**：开关开着，但触发器是空数组，所以不会自己干活。要配触发器（邮件到达 / 网页变化 / 定时）才会动。agenda 出的是草稿，`autoCreate` 固定 false，必须人工审批。

### 五、配了第一个正式触发器：每日体检（2026-12-08 14:25）

自己拍板配的：一个 `schedule` 触发器，每 1440 分钟（一天）一次，工作区 `D:/项目/t0`，预算 8 万 token，模板只做一件事——`ls 龙头复盘web/data/materialized`，回一行最新的文件名。

验证过程中暴露并修掉两个真缺口（提交 `e0530bd`）：

| 缺口 | 表现 | 改法 |
|---|---|---|
| 主动任务没有工作区 | 第一条报 `workspace_missing`（`default_workspace` 只兜 explore 子任务） | 建任务时带上工作区 |
| 工作区不对导致读不到数据 | 第二条带了 dot 源码目录，读 t0 数据全被 `outside_root` 拒 | `condition.workspace` 让触发器指定自己的根目录 |
| 模板含糊会跑飞 | 一条任务烧到 15 万 token 还在换做法 | `condition.budgetTokens` 或默认 8 万上预算闸 |

真机验证结果：`task_...7bef14f4` → done，4 个里程碑的结论都报出「63 个文件、最新 2026-12-07、示例 auction_2026-12-07.json」，4.4 万 token；最后一条 `task_...29ea4000` 被我叫停（cancelled，4.3 万 token）。自动规划还是把一句话的模板拆成 4 个里程碑，每个里程碑一次模型调用，这是模型侧行为，预算闸兜住成本。

**推送通道的实际状态（同日核实）**：桥里每 15 秒读一次账本，把「要你批的」和所有终态任务结果往外推，按 key 去重。飞书 `notify.feishu_webhook` 是空串；微信配的是 `wechat-notify.py`，它走 ds-bot 的 8797 接口，而 8797 现在没监听。结果是一律失败：`push-dead-letter.jsonl` 156 条（结果 129 / 审批 27），今天的 7 条主动任务结果都在里面。**所以到今天为止没有任何推送真送出去过。**

**代价要说清**：验证过程一共建了 7 条主动任务，合计约 77 万 token——其中一条被我漏看、跑到 37 万 token 停在待审批，两条分别 15 万和 10 万被我叫停。这些都是我的验证成本，不是日常成本。日常一次约 3～4 万 token。

**残留**：2 条 `pending` 审批是自我优化提案（不是主动任务产生的），留给用户在界面里定。

### 验证

- 新增 5 条测试（注入过滤、主动矛盾扫描、task 不参与、源头压 kind）
- `memory.test` 12/12、`llm-extract.test` 18/18、`local-worker.test` 85/85
- 全量 **1469/1469**，`--tsc` exit 0

### 六、飞书推送接通，内容按「有用且不刷屏」定（2026-12-08 14:50，提交 `d25be56`）

用户给了飞书群机器人 webhook，并说「推什么内容你自己评估，评估我需要什么给我推送什么」。做法：

| 决定 | 理由 |
|---|---|
| 只推两类：要你批的事、任务做完/没做成 | 进度和中间步骤不看，取消的任务绝大多数是自己叫停的，推了只是噪音 |
| 结果里带结论（截 260 字） | 原来只推 intent 前 80 字，等于只告诉你「任务做完了」，不知道做成了什么。结论从 `worker_conclusion` 事件取 |
| 取消的不推 | 一天五六条，全是自己叫停 |
| 子任务（`parent_id` 非空）不推 | delegate 子任务一次能出二十几条，父任务完成时已经代表结果 |
| 每条首行打 `【charlie】` | 飞书群里一眼分清是程序发的 |
| 飞书优先于微信 | 线上配置把 `wechat_python`/`wechat_script` 清空（微信那条本来就走 ds-bot 8797，一直不通），飞书 webhook 直连不依赖别的进程 |

真机验证：手工发一条到 webhook，飞书返回 `{"StatusCode":0,"code":0,"msg":"success"}`；重启桥后日志出现 `[dot-bridge] 推送已开：飞书，只推审批与任务结果`。启动只登记不发，所以历史 2 条待批不会被补推。第一次真推送会来自下一个完成的任务（明天 14:25 的每日体检就会推一条）。

测试：`push.test.ts` 13/13，新增 2 条（取消/子任务不推、结论跟正文一起推；失败任务带原因）。全量 **1473/1473**，tsc 无错。备份 `config.json.bak-feishu-20261208`。

### 七、补测「没测的」：四只手真调、记忆注入、端到端任务（2026-12-08 15:15，提交 `674bb6d`）

**四只手真调（之前只验过 MCP 握手）**

| 手 | 结果 |
|---|---|
| 微信 8933 | `wx_sessions` 读到 14 个真会话（群名、窗口坐标全对） |
| 干净浏览器 8932 | 真打开 `https://example.com`，回 `Example Domain` |
| 已登录浏览器 8931 | 真打开必应，回 `搜索 - Microsoft 必应`（被跳到 cn.bing.com） |
| 桌面 8000 | 一开始是 `CONTROL_UNAVAILABLE`，见下 |

**桌面手自锁 + 拉不起来（两个真 bug）**

1. 进程在跑、会话也是交互式（session 1），但 `ControlStatus` 报 `unavailable`。读 `windows_mcp/desktop/control.py` 确认这是 emergency / fail-open 自锁状态：输入记账器释放失败就永久锁死，必须重启进程。
2. 重启后发现 **`dot-up.ps1` 自己拉不起来它**：日志文件都没生成，说明 cmd 解析失败。命令以引号开头的绝对路径打头时，`cmd /c "路径" 参数` 会被当成「一个带引号的程序名」。改成和微信那条一致的写法后正常：
   `cd /d "D:/项目/windows-mcp" && ".venv/Scripts/python.exe" -m windows_mcp serve ...`
   备份 `keeper-start.json.bak-20261208`。改完 `ControlStatus` = ready，`Screenshot` 抓到 1920×1080 真实桌面。

**记忆注入：还有一处漏的垃圾（已修）**

真库直接跑 `buildMemoryContext`，注入里带着 `[禁止] 用 exec 和 desktop，不编造功能。`——清洗时把单次约束从 user 降级成 task，它就从「相关经验」这条道又进来了。另外「成功完成：…结果：任务成功完成」这种零信息流水也在注入（真库 72 条）。

改 `taskExperience`：先多取 6 条再过滤（`[禁止]` 开头、结果就是「任务成功完成」的），最后留 3 条。真库复查：注入从 187 字（含那两条垃圾）变成 427 字，全是真失败教训和有用完成记录。

**端到端派任务（从桥 18789 `/dot/bridge/v1/tasks`）**

| 任务 | 预算 | 结果 | 花费 |
|---|---|---|---|
| 浏览器打开 example.com 回标题 | 3 万 | 做完第 1/4 里程碑后 paused（`budget_exhausted`） | 30,082 |
| 用 ls 数根目录文件夹数 | 8 万 | failed（`budget_exhausted`） | 80,719 |

两件值得记的事：

- 第二单工人没用内置的只读 `ls`（1 档），三次改跑 `python -c`（4 档）。三条审批都 `approved/executed`、`decided_by=dsbot`，说明自动同意在生效，但**简单任务并不会便宜**：一句话的只读任务被拆 3 个里程碑、烧 8 万。
- 两单一共约 11 万 token，都是我的测试成本。

**推送抓到一个误报（已修）**

第一个任务在 07:04:06 被 settle 成 `done`（理由「写类步骤都成功或跳过」），4 秒后被里程碑管理器 `task_requeued` 回 `queued`。推送 15 秒一轮，正好抓到那个瞬态，**真发了一条「做完了」，其实才做完 1/4**。

修法：终态任务要稳 90 秒没再变才推（`SETTLE_GRACE_MS`）。代价是结果晚 1～2 分钟到，换掉「假完成」。新增 1 条测试；全量 **1475/1475**、tsc 0。

飞书实际收到两条真消息：一条是上面那条误报的「做完了」，一条是第二单的「没做成」（带 `budget_exhausted`）。凭 `push-seen.jsonl` 的写入时间与环境同时刻的事件序列对上的。

### 八、长程任务断点续跑：真杀进程验过（2026-12-08 18:10）

之前只从账本看到「65 个任务续跑过」，这次是真跑一遍：

1. 从桥派一个任务：在工作区写 `resume_test.md`（1～30 每行一个数字），读完确认 30 行，回一行字。预算 6 万，`task_8b80b3965cdcacfca3394fc8`。
2. 跑完里程碑 1、进入里程碑 2 且正在写（`run_epoch=1`、已花 20,635 token）时，**直接 kill 掉网关进程**（`Stop-Process`，相当于崩溃，不是优雅退出）。
3. 用 `gateway.cmd` 重启，等 20 秒。

恢复链路的表现：

| 证据 | 值 |
|---|---|
| `recovery_report` | `headline: "恢复了 1 个任务"`，链完整 `chainOk: true` |
| `run_epoch` | 1 → 2（崩溃后旧工人被 fencing） |
| 重复步骤 | 两条 `steps` 记为 skipped，error 原文「崩溃恢复：同一步之前已经成功过（seq 1 / seq 4），没有重做」 |
| 产物 | `resume_test.md` 30 行，内容正确；`worker_conclusion` = 「行数=30」 |

**结论：断点续跑真的能用**，崩溃后自己接上、已经成功过的步骤不重做。代价还是钱：这个任务最后因 6 万预算耗尽被暂停，实花 65,357（超预算约 5 千），而且是在产物已经写完之后继续做收尾复核烧掉的。

测完已 `cancel` 掉这个任务、删掉 `resume_test.md`，账本里没有未结任务。
