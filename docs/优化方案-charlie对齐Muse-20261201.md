# charlie 对齐 Muse 优化方案（2026-12-01）

## 目标与边界

目标：修掉影响日常稳定性的缺陷，补齐邮箱读取、邮件发送和邮件触发，让 charlie 在功能覆盖上更接近 Muse。

本轮不改模型，不改变本机运行架构，不接国外商户，不开启或测试任何飞书/股票推送，不把真凭据写进仓库。实现由 `hy4flash-free` 子助手完成；测试、类型检查和门禁由工作流按固定命令执行。

基线：HEAD `e8e431f`（`git rev-parse --short HEAD` 实测一致）。干净基线独立复核（`git worktree add /tmp/dot-baseline e8e431f` 后跑 `node build/tools/run-tests.mjs`）为 846 项、845 通过、1 失败（approval-watch 测试中 age=未知），详见 `docs/外部依赖待补清单.md:3`，基线不是全绿；当前工作区同命令复跑为 960/960（含复审修复与真实 Python helper 的本地假 IMAP/SMTP 测试）。TypeScript 检查通过。「六项服务在跑」无法从仓库核验：`build/tools/stack.example.json` 只有 5 个健康端点，仓库内没有生效的 `stack.json`，标为未验证。全历史有效任务完成率 58.3%、近三天 78.4% 只在本方案出现，本轮未复算，标为未验证；两者是不同时间窗，不能直接当成同口径提升。

## 路径约定

本文所有 `src/...` 源码路径都以 `build/dot-core/` 为根，完整前缀是 `build/dot-core/src/`；工具脚本以 `build/tools/` 为根。复核实测：仓库根下 `dispatch/scheduler.ts`、`dispatch/resume.ts`、`runtime/process-adapter.ts`、`hands/index.ts`、`proactive/index.ts` 五个路径不存在，实际都在 `build/dot-core/src/` 对应子目录下。派活时必须用完整路径，否则命令直接失败。其余四个路径（`build/dot-core/src/bridge/server.ts`、`build/tools/stack-ctl.mjs`、`build/tools/keeper-watch.mjs`、`build/tools/runtime-component.mjs`）在仓库根存在。

## P0：修三个稳定性缺陷

### 1. 桥审批拒绝后收口任务

现状（已按源码逐行核对）：`build/dot-core/src/bridge/server.ts:847-852` 的 `handleApprovalAnswer` 只调 `answerApproval`；`build/dot-core/src/bridge/approvals.ts:137-191` 只写 approvals/decisions，不碰任务。`build/dot-core/src/dispatch/scheduler.ts:232-235` 有两处补偿：`sweepResolvedApprovals`（439-467）的 SQL 只筛 `a.status='approved'`，`sweepExpiredApprovals`（469-495）只处理 pending→expired，两处都漏掉 rejected/revoked。缺口只在桥这条路径。

可复用的现有实现：`build/dot-core/src/dispatch/resume.ts:102-123` 已实现 rejected/revoked/expired→cancelTask，`hasOtherOpenApprovals`（45-47）已实现「有其他 pending 就等待」；`build/dot-core/src/bridge/routes.ts:393` 也已调用 `resumeAfterDecision`。

做法：让桥路径也调 `resumeAfterDecision`，并把 rejected/revoked 且任务仍在等待的情况纳入调度器同一轮补偿。不要另写状态机，不要重复造已有函数。保持幂等，已有其他 pending 审批时继续等待，不越权改状态。

验收：新增集成测试，覆盖桥写 rejected 后任务转 cancelled、重复扫描不重复写事件、存在其他 pending 时不收口、approved 路径不回归。

### 2. Windows 停止完整进程树

现状（已核对）：`build/tools/stack-ctl.mjs:70-77` 的 `killGroup` 在 win32 已经用 `spawn("taskkill", ["/PID",pid,"/T","/F"])`，非 Windows 走 `process.kill(-pid,signal)`。真正缺口在没走 `killGroup` 的三处：`stopChild`（118-122）用 `process.kill`、健康超时（193）、`shutdown`（206、209）和 `stop()` 的组件循环（295-299）用 `process.kill(component.pid,"SIGKILL")`。这些路径会让 cmd 启动的服务子进程残留占端口。`alive()`（51-54）已处理 PID 不存在；`taskkill` 用 `stdio:ignore` 且未检查退出码（73），「不把非零退出误判启动失败」当前已成立。

做法：把上面所有停止路径统一改为调用 `killGroup`，不在别处重新实现 `taskkill` 或进程组逻辑。非 Windows 保留现有信号逻辑。PID 不存在按已退出处理，不把 taskkill 的非零退出误判成启动失败。

验收：用 Windows 可观察的父子进程夹具验证子进程退出；非 Windows 用可注入执行器验证命令参数。不得用真实服务做破坏性演练。

### 3. keeper 健康接口不被首次巡检阻塞

现状（已核对）：`build/tools/keeper-watch.mjs:31` 用 `spawnSync(..., timeout:120_000)`，第 45 行在 `server.listen`（第 53 行）之前同步执行，巡检期间 /health 确实无响应。`running` 标志（22、29-32）在同步模型下没有实际并发保护；49-51 行首次巡检前回 503。

做法：先启动健康服务，再用异步 spawn 执行首次巡检。running 状态如实返回 503/200，禁止同一进程重叠巡检，关停时等待或终止在途子进程。异步化后 `shutdown`（54）必须追踪子进程句柄，否则在途巡检会变成孤儿。

验收：注入慢巡检，确认 /health 能立即响应且 running=true；巡检结束后 lastOk 更新；重复触发不产生并发巡检；shutdown 后在途子进程被终止或等待结束。

## P1：补独立执行器边界

`build/tools/runtime-component.mjs` 默认 token 为空串（29 行）：54-57 行只在 token 非空时校验 Bearer，空串等于无鉴权；`/health`（45-49）不在鉴权内，符合探活需要。`build/dot-core/src/runtime/process-adapter.ts:23-24` 的 `chunk.toString("utf8").slice(0,2_000_000)` 是每个 chunk 的截取，不是累计上限，输出缓冲实际上不封顶；spawn（13-35）无超时。

改默认值为 fail-closed：缺 token 时 `/execute` 直接拒绝服务，不再放行空 token。显式传 `--token` 或 `CHARLIE_RUNTIME_TOKEN` 才启用 Bearer 校验；`/health` 继续免鉴权。

超时和输出上限需要一条完整配置链，不能只在适配器里写死：在 `build/dot-core/src/runtime/execution.ts:37-48` 的 `AdapterRequest` 增加 `timeoutMs` 和 `maxOutputBytes` 字段；`ProcessExecutionAdapter` 构造函数接收配置（默认 120 秒 / 2 MiB），`build/tools/runtime-component.mjs` 从命令行参数或环境变量解析后传入。累计 stdout+stderr 超过 2 MiB 时终止子进程并返回 `output_too_large`，超时终止返回 `timeout`。默认继续只监听回环。示例配置 `build/tools/stack.example.json` 的 executor 与 zcode-adapter 段传同一套本地 token；测试覆盖缺失 token、错误 token、超时和输出超限。

## P1：邮箱接入

### 能力范围

- `email list`：按 folder、limit 列出邮件，返回主题、发件人、日期、是否已读。
- `email read`：按 uid 读取正文，纯文本优先；HTML 转成有限长度文本，不执行脚本。
- `email send`：收件人、主题、正文；只做纯文本，不静默群发。
- 新增 `email` 触发器：轮询未读邮件，首次只记基线，新邮件到达才创建任务；冷却期和单轮数量上限防刷屏。

### 实现约束

- 新建 `build/dot-core/src/hands/email.ts`、对应测试和 `build/tools/email.py`。Python 只用标准库 `imaplib`、`smtplib`、`email`。
- 凭据从 `~/.allbot/dot/email.json` 读取，权限尽量按用户目录收紧；示例文件只放占位值。禁止把密码写进日志、账本参数、测试快照或仓库。
- IMAP 读取是第 1 档；SMTP 发送是第 4 档，必须经过现有审批和工人身份链，不允许 helper 自己发。
- helper 每次调用有超时；list/read 限制返回条数字节数；连接失败返回可读错误，不无限重试。
- 邮箱发送与读取分开配置。未配置时工具返回“未配置”，不能假装成功。
- 注册到现有工具表、闸门、Sentinel 和 UI 说明。接入前先读现有手和派发器注册方式，不另起一套调用链。具体要补三处：`build/dot-core/src/hands/index.ts:200-210` 的 `IDENTITY_TRACKED_TOOLS` 加入 `"email"`（第 198 行注释记着漏加 `"files"` 导致 identity_missing 的先例，漏加就永远拿不到 taskId）；`build/dot-core/src/sentinel/index.ts:45-60` 的 `DEFAULT_SENTINEL_POLICY` 加 `email` 项（`check()` 120-127 对未知服务默认全拒，不写进默认策略会被全拒）；以及工具表和闸门注册。

### 邮件触发

- 在 `build/dot-core/src/proactive/index.ts` 中增加 email 类型，与 file/schedule/web_change 并列；状态持久化到现有 triggers 文件。
- 补生产接线（当前 ProactiveMonitor 是死代码）：`grep -rn "proactive" build --include="*.ts" --include="*.mjs" --include="*.json" | grep -v "src/proactive/" | grep -v "\.test\." | grep -v "charlie-dist"` 输出为空，`grep -rn "monitor.start"` 只命中 proactive/index.ts:143-145 自身和测试。必须在生产代码里构造 ProactiveMonitor、调用 `start()` 并提供 `onTrigger`；只加类型不会产生任何任务。
- 先实现 `{{}}` 插值：`proactive/index.ts:42` 注释声称 taskTemplate「支持 {{}} 插值」，但 `grep -rn '{{' build/dot-core/src/proactive build/dot-core/src/dispatch --include="*.ts"` 只命中该注释，taskTemplate 在 178 行原样传给 onTrigger。没有插值，邮件内容进不了任务。
- 首次运行记录已见 UID，不把历史未读邮件一次性派成任务。
- 后续仅对新 UID 触发；每轮默认最多 5 封，模板只放主题、发件人、uid 等必要信息（依赖上一条插值）。
- 默认禁用，用户配置并显式启用后才轮询。测试用 fake mailbox，不连真实邮箱。

## 验证与提交

所有修改先落工作区，不自动提交、不自动推送、不发版。

1. 每项修复配回归测试，子助手只跑自己负责的定向测试。
2. 全部实现完成后由独立评审员逐项复查，重点检查审批状态机、Windows 进程退出、凭据泄露路径、审批绕过。
3. 工作流串行执行全量测试和 TypeScript 检查，禁止并行跑 S1 与全量测试。
4. 再串行执行 S1–S27 离线门禁。`build/tools/accept-phase1.mjs` 支持 `--json` 和 `--only S1,S2`（`--help` 分支在第 18 行，用法字符串在第 19 行），没有 `--exclude`；S13、S23 都是真机依赖项（`build/tools/verify-all.mjs:9、62` 写明「含真机项 S13/S23」），所以显式列出其余项，并加 `--json`：
   `node build/tools/accept-phase1.mjs --json --only S1,S2,S3,S4,S5,S6,S7,S8,S9,S10,S11,S12,S14,S15,S16,S17,S18,S19,S20,S21,S22,S24,S25,S26,S27`
   真机项 S13、S23 单独列为未验证，不混进离线结果。
5. 用临时 HOME 和假邮箱验证安装默认值；不读用户真邮箱，不发测试邮件，不触发推送。
6. 更新功能文档、CHANGELOG 和外部依赖清单，明确哪些已测、哪些仍需用户配置。
7. 输出改动文件、测试结果、未验证项和回滚方法。若门禁失败，修复后重跑，不降低断言。

## 回滚

全部改动保留在工作区，可按文件或提交回退。部署前由主助手确认 diff 和测试结果。运行时若出问题，重启网关与桥加载旧代码；不删除账本、记忆、审批记录或用户邮箱配置。
