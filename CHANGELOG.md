# 更新日志

本项目遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/) 格式，版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [未发布]

### 新增
- 自我优化出上机卡前的独立审查：`selfimprove/review.ts` 用干净上下文（只给目标文件、diff、检查结果，不带提案理由和生成推理）再问一次模型，专查「悄悄改行为 / 测试没覆盖 / 投机实现」；`reject` 删 pending 补丁、不出卡，`concerns` 或审查失败照常出卡但标「审查有疑虑」，`pass` 照常
- 子任务失败写记忆：`runDelegate` 的 ZCode 工头失败、本机子工人失败、后台子任务失败都会沉一条 `task` 记忆（brief 120 字 + 原因 200 字，写入前抹掉用户名路径/token/Bearer/sk-），下次同类任务经 `buildMemoryContext` 自动带出；成功不写，写记忆失败不影响父任务
- 只读调研并行上限：新增 `StartQueue`，后台 `agent:"explore"` 默认 3 个并行、最多 8 个排队，超出直接回「排队已满」；排队项轮到时自动启动、照常回通知，`subagent_stop` 能取消排队中的任务；父任务收工时 `releaseAll` 把排队中的全部启动
- 部署后健康回看：部署成功记 doneRate/avgSteps 基线，24 小时后比一次；doneRate 掉 ≥0.10 或 avgSteps 涨 ≥20% 出「建议回滚」tier 3 卡，否则记健康事件；只出卡不自动回滚，回看挂在任务结算后且 24 小时最多一次
- 汇总可靠性第一轮：日报支持完整自然日窗口、done/failed 按 `updated_at` 归属、running/queued 可见、未知事件进 `other_events` 并给 Top5、失败退出码；桥推送改指数退避 + 最多 5 次 + 死信；keeper 增加日报任务探针和 `fix_daily_report` 动作；邮件 `list` 支持 `since/before`，`read` 返回附件元数据
- 邮件日报 `build/tools/mail-digest.mjs`：多账号按完整自然日汇总，账号内 Message-ID 去重、部分账号失败隔离、未读前 N 封用 `read --peek` 取摘要不标已读，支持 JSON/Markdown/落盘
- 总日报 `build/tools/daily-brief.mjs`：复用账本日报和邮件日报，合成一份 `<昨天>.md` 每天落盘；`dot-daily-report` 计划任务已切到它，keeper 继续监控文件存在且非空
- 飞书手新增只读动作 `chats`（列机器人能看到的群/会话）和 `messages`（按时间读某个群的聊天记录，文本提纯、非文本给中文占位），动作别名、参数白名单、1 档只读闸门和权限错误提示同步补齐
- 微信手新增只读动作 `chats`（历史库全部会话，带名称/wxid/条数/最后时间）和 `history`（按会话名 + ISO/秒时间范围读历史消息，带时间戳、发送者、是否本人）；接 `wechat-mcp/dbdecrypt` 解密库，不再受 UI 只能看 15 条的限制
- 微信汇总 `build/tools/wechat-digest.mjs` + `wechat_read.py`：按时间窗口/指定会话汇总本地解密库，Markdown 只列每会话最近 5 条摘要，JSON 保留明细；支持 `--days/--since/--until/--chat/--max-chats/--limit/--snippet/--json/--save`；不点名会话时按窗口活跃度挑会话、窗口内 0 条的空会话不进汇总，全部为空时如实写「窗口内没有新消息」；`limit` 截断标 `truncated` 并在报告里注明「更早的未计入」，不静默少算
- 总日报支持可选微信段：`--wechat` 打开（默认关），顺序固定为任务与花费 → 邮件 → 微信 → 表格；微信读取失败只写失败原因、不影响账本和邮件、不改退出码；`dot-daily-report` 与 `dot-weekly-brief` 两个计划任务参数已加 `--wechat`
- 修复微信历史库会话列表分片覆盖：同一会话的消息分在多个 `message_N.db` 时，`list_conversations` 原来后写分片直接覆盖前面的，条数和最后时间只剩一片，按活跃度挑会话会漏掉实际有消息的会话；改为累加条数、取最大时间（实测量化：同一历史窗口 3 个会话 29 条 → 4 个会话 45 条）
- keeper 安装脚本 `-DailyReport -WeeklyReport` 同时给出时，原来先处理日报就 `exit 0`，周报被静默跳过且回 0；改为两个都跑、任一失败才 exit 1；回读校验补上 `--wechat`，参数丢了会明确报不一致
- 表格来源 `build/tools/table-digest.mjs` + `table_read.py`：CSV/TSV 标准库读取、XLSX/XLSM 用 openpyxl 只读；输出列类型、空值、数字 min/max/avg/sum、文本 Top5 和前 5 行样例，支持 JSON/落盘；行列默认截断 200×50
- 总日报支持可重复 `--table` 接入表格摘要（`--table-max-rows/--table-max-cols` 可调），表格读取失败只写失败原因，不影响账本和邮件
- 总日报增加周报模式 `--period week`：固定 7 个完整自然日，标题“每周总报（start ~ end）”，写 `week-<start>_<end>.md` 和 `weekly-latest.md`，不覆盖日报
- 周报自动任务 `dot-weekly-brief`：每周一 09:00 跑 `daily-brief --period week --save`，`keeper-install.ps1 -WeeklyReport` 可注册/回读；keeper 增加 `weeklyReport` 探针（任务、结果、8 天内、`weekly-latest.md` 非空且新鲜）和 `fix_weekly_report` 动作
- 主动值班闭环完整实现：来源事件结构化出口与去重（第0期）、事项提取与相对日期解析（阶段A）、议程规划/飞书忙闲适配/coordinator/派发 handler 路由/审批续跑/建前查重/网页 diff 归一化（阶段B/C）。默认全关，只有 `config.proactive.agenda.enabled` 且触发器 `agenda.enabled` 才启用；写日历仍走现有第 4 档审批，不自动建日程
- 主动值班闭环补齐五个缺口：邮件正文通过 `email read` 取真原文（list 不标已读）；飞书 `events` 支持 `page_size/page_token` 分页、忙闲适配循环拉全并过滤取消/拒绝；建日程审批卡展示来源/事项/时间/冲突/原文依据/操作六项；Planner 按重叠分钟数分档，完全冲突给两个备选、轻微重叠默认保留原时间写明冲突（`minorOverlapPolicy`/`minorOverlapMinutes` 可配）；网页完整原始正文按 hash 存 artifacts 可取回，截断只影响提取正文
- 主动值班第 1 期阶段 A：`src/agenda/date-parser.ts` 解析“明天下午两点/下周三上午10点”等相对时间，信息不足或非法日期返回待确认；`src/agenda/matter-extractor.ts` 用模型提取事项，代码做 JSON 解析、字段校验、证据绑定和一次重试，正文按不可信数据包装，注入命中只记审计不执行
- 主动值班闭环第 0 期基础设施：`ProactiveMonitor` 增加 `onSourceEvent` 结构化出口（邮件/网页正文、URL、UID、diff），模板路径保留；`SourceEventStore` 把来源事件按 `triggerId+sourceKey+contentHash` 去重，原文按 hash 存 artifacts，写事件带哈希链；账本导出 `queryEvents`/`getEvent`；配置增加 `proactive.agenda`（`autoCreate` 固定 false）。只在 `config.proactive.agenda.enabled` 且触发器 `agenda.enabled` 时启用，默认不改变旧行为
- 邮箱手 `email`：list/read 只读 1 档（IMAP），send 纯文本 4 档请示卡（SMTP）；凭据从 `~/.allbot/dot/email.json` 读写分开设，未配置时如实说未配置，密码不进账本参数/日志/helper 输出
- 邮箱手支持多账号：`email.json` 用 `accounts` + `default`，旧版顶层 `imap`/`smtp` 继续兼容；新增只读动作 `accounts` 列账号，list/read/send 可带 `account`（账号键、provider 或 label），发送审批单绑定账号，避免同一正文换邮箱复用旧批准；双击向导支持增删账号与设置默认
- 邮箱 SMTP 增加 25/587 STARTTLS，给自签/弱证书内网服务器留显式 `tls_insecure` / `tls_seclevel` 开关；默认仍校验证书
- ProactiveMonitor 生产接线（之前是死代码）：默认关，`config.proactive.enabled=true` 才起；新增 email 触发器（首次记 UID 基线、新 UID 才派、每轮最多 5 封）、`{{uid}}/{{subject}}/{{from}}/{{date}}` 插值
- 本地免费语音引擎：TTS 用 edge-tts、ASR 用 faster-whisper small（本机 CPU，hf-mirror 下载模型），无需 API key 或外部服务器；`config.voice.enabled=true` 即启用，没配 key 时自动回落本地，浏览器 Web Speech 仍是最后兜底

- 主动监控 `web_change` 触发器：之前是 TODO 空壳永不触发，现实现 fetch + SHA-256 内容对比（首次记基线、变化才触发、非 2xx 不改基线、哈希持久化），12 条测试
- 文档 `docs/对标Muse待补项现状.md`：分清「代码已补」和「必须用户凭据/本人操作」，避免把测试全绿当成外部项已完成
- 运维工具 `build/tools/approval-watch.mjs`：只读巡检当前卡住的审批（等待时长/关联任务状态/是否过 pending_until），支持 `--overdue` / `--json` / `--fail-if-pending`
- 桥只读接口 `GET /dot/bridge/v1/self-improve`：暴露自我优化状态（开关/今日处置/最近提案）
- 运维工具 `build/tools/recheck-contract.mjs`：重验「活干完但结算判错」的任务并合法转 done，支持 `--dry`
- CI 纳入 S1–S27 离线门禁（排除真机偶发项 S23），防 S24/S27 这类长期腐化

### 修复
- 自我优化部署的回滚失败不再吞成通用 500（2026-12-02 复审）：`deploy.ts` 写盘失败/测试不过两条路径原先无保护调 `restore()`，任一 `writeFileSync` 抛错会穿透 `deployPendingPatch`，跳过 `self_deploy_rollback` 审计事件与具体 `reason`，源码树还可能停在「部分回滚、部分仍是补丁」的混合状态。现在 `restore()` 逐文件 try、永不 throw，返回 `{ok, restored, failed}`；`DeployResult` 加 `rollback` 明细；两处事件补 `backup_dir` / `rollback_ok` / `rollback_failed`；主流程加外层保护，内部未预料异常记 `self_deploy_crashed` 并回 `rule="internal"`；`/deploy` 对崩溃回 500 `deploy_crashed`（其余失败仍 409）。
- 执行性语法从 2 档提到 4 档（2026-12-02 复审）：`node -r/--require/--import/--loader/--experimental-loader <文件>` 与 `python -m <模块>` 都能在启动时执行任意代码，与 `python -c` 等价；旧版 `executableArgMarkers` 没收录这几个旗标，经内置钩子（带 workspace）会被误判成 2 档快照放行，且 exec 的 `snapshotTarget` 固定返回 null 实际不拍快照——等于无审批执行任意代码。现在 `-r` 只给 node/deno/bun、`-m` 只给 python，其余程序（`git commit -m`/`tsc -m`/`ls -r`/`grep -r`）的普通旗标不误伤；`--print` 不加全局（eslint `--print-config` 只读用法保持 2 档）；工作区外 payload 按超范围、无工作区按 workspace_unknown。exec 手账本口径同步：第 2 档的步骤 `snapshot` 写 `unavailable_exec` 而非 `planned`
- explore 只读覆盖到真手：以前判档覆盖只作用于练习手，后台调研子代理调 `exec`/`files` 时仍按普通判档出第 4 档审批卡，卡没人点、子任务挂在 awaiting_approval（2026-12-02 真机一单里两个子任务中招）。`runHandShell` 现在接受单次调用的 judge 覆盖，工人的 explore 子代理对所有手都套 tier ≥ 2 一律 deny，写动作直接以拒绝形式回到子代理；拒绝码用 `read_only` 而不是 `denied`，子代理被拒后能换只读方式继续查，不会硬失败收工
- 后台调研的重复派：跨 run_epoch 对同一父任务同一件调研做去重，两道判据——字符 bigram 相似度 ≥0.6，或路径/文件名/扩展名这类「换了措辞也不变」的硬标识命中（同文件名；同目录 + 同扩展名；同目录 + 同参数）。只靠相似度挡不住整段重写（真机三对重写相似度只有 0.43~0.49，一个 4 调研任务派了 7 个）。反过来，同一批派单套同一个模板、只有目标不同时相似度也会虚高（真机 4 个派单只派出 2 个），所以硬标识明确对不上（不同文件/扩展名/目录）时一律不算重复。已完成的子任务把结论直接回给父模型，不只回「已经派过」；失败/取消的允许重试；上一轮只派 explore 调研时下次请求前最多等 45 秒让终态通知先注入，回执写明「已派出、尚未完成，不要重复派」
- 后台子任务收口：完成/失败/被停时先撤回它要出来的请示卡（后台没人守），再把账本任务落到 done/failed；排队被取消、排队已满、父任务收工丢弃的排队项也落 cancelled。以前只发通知不改状态，真机实测 5 个子任务永远挂在 awaiting_approval
- explore 只读代理的判档不再依赖调用方注入 judge：生产接线没传 judge 时原来整段只读包装不生效，explore 仍会出第 4 档审批卡、甚至走普通写档；现在默认用 `judgeTier`，tier ≥ 2 一律 deny
- keeper 不再把计划任务运行中的 `LastTaskResult=267009`（0x41301）误判成失败：日报/周报都改黄色中性状态「正在运行，本轮不判失败」，不修复、跳过 26 小时/8 天/文件判定；手动补跑命令补齐 `--wechat`（周报还补 `--period week`）
- `keeper-install.ps1` 同时给 `-DailyReport -WeeklyReport` 时不再只改日报就 `exit 0` 静默跳过周报；两个都跑、任一失败才 exit 1，回读校验补 `--wechat`
- 邮件 `list` 改为只取头字段 + BODYSTRUCTURE，不再为每封邮件下载完整正文；附件标记从 BODYSTRUCTURE 识别，缺失时单封回退完整正文，`seen` 仍只认服务器 FLAGS
- keeper 日报探针的 `At` 参数改可空，plan 没给 `now` 时不再因“空值转 DateTime”直接崩；补真实 `-DryRun -Json` 烟雾测试
- 超时测试把子进程 sleep 加到 20 秒、判据放宽到 8 秒，并去掉受 PowerShell OEM 编码影响的中文断言，全量并发下不再误判
- 主动值班失败路径：监控取邮件正文改 `read --peek`，不标已读；UID 与网页基线只在来源事件保存且任务建出后才推进，失败下轮重试；建前查重失败/返回失败时停止创建并转人工确认，查重认出已建事件则按来源标记恢复并留事件。
- 主动值班收尾修复（按收尾方案分步落地）：handler 自己落任务状态并放锁，报告状态与账本一致；审批 failed/executing 副作用不确定时转人工不自动重发；新增 agenda_sources/agenda_proposals 两张业务表与启动恢复扫描；严格 ISO 时间校验（只认带 Z/偏移，拒绝自动滚动）；多事项逐条提案（每事项一个任务）；提取独立预算、usage 入 spend_ledger。全量 960/960
- 桥审批拒绝/失效后任务能收口：手机点「拒绝」原只写 approvals/decisions，任务永远停在 awaiting_approval；现在桥答完调 `resumeAfterDecision`，调度器把 rejected/revoked 并入每轮补偿（幂等、有其他 pending 继续等），不另起状态机
- Windows 停止统一走 `killGroup`（`taskkill /T /F`），健康超时、shutdown、组件循环不再用 `process.kill` 留下占端口的子进程；非 Windows 保留信号逻辑
- keeper `/health` 不再被首次巡检阻塞：先监听再异步 spawn 巡检、不重叠、关停时终止在途子进程；巡检期间 healthy 状态由 body 如实给出
- 独立执行器 `/execute` 改 fail-closed：缺 token 直接 503 `token_not_configured`，配了才校验 Bearer，`/health` 继续免鉴权；超时与 2 MiB 输出上限走完整配置链（`timeoutMs` / `maxOutputBytes`），请求只能调小、不能绕过实例上限，非法值回退配置默认值；超限报 `output_too_large`、超时报 `timeout`
- 邮箱已读状态改从 IMAP `FETCH FLAGS` 读取，不再信 RFC822 头里的伪造 `Flags`；真实 Python helper 用本地假 IMAP 验证 list/read，不连真邮箱
- 邮件触发器整轮巡检互斥，邮件列表不再跨轮共享；邮箱探针失败时记警告且不建基线，恢复后历史未读仍只记基线，不误派任务
- reload-check 改为扫整个 src：目录白名单漏了 proactive/memory/drift 等，改了这些源码会误报「不用重启」、真机继续跑旧代码（覆盖 62→125 个文件）
- 闸门身份钱词表移除裸「结算」：写 `docs/契约结算与重验-速览.md` 这类技术文档不再被误判第 5 档交人，真金流仍有「支付/付款/登录/密码」覆盖
- exec 手内置 sed 支持分号多段 `sed -n '1,30p;200,300p'`，读大文件不再因不支持白耗步数
- exec 手超大输出改为累积前拦下并报 `output_too_large`，不再把 Node 字符串撑爆报 unexpected
- exec 手内置 head/tail 支持 `-c N` 按字节截取：真机 `head -c 400 文件` 不再静默按行数返回，中文边界收敛不吐乱码
- 飞书建/取消日程缺权限时的报错改为可照着做：带出飞书返回的具体 scope 名，给出开放平台路径、发版步骤和验证方法
- 打转收尾自述判定：「现在没做完：已经写出…」这类回顾式完成不再误判失败，真没做成（还差/做不到）照旧拦
- 系统提示词补引导：只读分析代码用 cat/rg/sed，不用 node -e / python -c 动态执行（真机上触发审批或被 dot_self 直接拒）
- 步数过半提醒：纯分析任务不再被误判成「要写文件」而催落盘，改为提醒「材料够就给结论收工」；真机一个分析任务读了 88 步还没停
- microcompact 默认阈值 0 → 24000：新用户装上去直接拿到实测优化（长任务输入降约 59%）
- 契约禁词收敛：纯裸词拼接的正则（如 `待补|待填|占位|TODO`）也收敛，不再误伤「占位符」
- 重验工具补 `--help` 与未知参数报错：敲帮助不再触发全量翻案，未知 `--flag` 直接退出
- 重验工具识别过时禁词误伤：按收敛规则复核文件内容，达标则翻案
- keeper 便携实现读 `keepalive.disk.*_gb` 配置，与 PowerShell 同口径，修 parity 漂移
- S27 方案哈希按 LF 内容计算，加 `.gitattributes` 固定行尾，跨平台一致
- S1 补脱敏合成 fixture（仅工具名、无会话正文），消除 skipped
- 安装器生成的 config 用 `practice.root` 而非旧顶层 `workspace`，新用户装完文件手不再被拒；显式写 microcompact 阈值 24000

### 文档
- 修正三处过时描述：飞书写权限已开通并真机验证（建/查/取消 code 0），不再说「只有读权限 / scope_missing 卡住」；语音改为本地免费引擎（edge-tts + faster-whisper），不再说「必须配 `CHARLIE_VOICE_API_KEY` 才能开」；记忆提炼改为模型为主、规则兜底，不再说「只有规则提取、不是模型理解」。同步 `docs/charlie-features.md`、`docs/对标Muse待补项现状.md`、`docs/手机端与语音接入.md`、`docs/飞书日历权限开通.md`、`docs/外部依赖待补清单.md`
- 补 `docs/真实使用指南.md`（六节）、`docs/契约重验工具.md`、`docs/契约结算与重验-速览.md`、`docs/dogfood-2026-12-01.md`（当晚真机踩坑与修复对照）、`docs/飞书日历权限开通.md`（建/取消日程的权限开通步骤）；INDEX 收录，README 指向
- README 说清源码安装需先装 allbot 本体；补全桥路由清单注释

## [0.3.0] - 2026-11-30

首个发布版本。CI 全绿（812 测试通过、类型检查 0 错），已发布到 GitHub Releases（`v0.3.0`），含完整分发包、界面 exe、安装器。发布资产由推 `v*` tag 触发的 Actions 自动生成。

### 新增
- 派活模板：带契约的任务自动追加「只读必要段落、用 rg/sed、禁用 python -c、写完即收工」规矩
- `microcompact_threshold_tokens` 可配置，长任务输入 token 降约 59%（阈值 24000 实测最优）
- 一键安装脚本 `build/tools/setup.mjs --check`，安装前只读体检
- GitHub Actions 自动发版：推 `v*` tag 即编译界面/安装器、打包含便携 Node 24 的分发包并上传 Releases，无需 PAT
- CI 测试 workflow：push/PR 到 main 自动跑全量测试与类型检查
- 零动手收工守门：防止模型不调工具就宣布完成
- 一键安装脚本、日报 `--save`
- dogfooding 真实任务链路

### 修复
- 契约禁词收敛：裸的宽泛词（如「占位」）不再误伤「停牌占位价」「SQL 占位符」等正常术语
- exec 手：通配符展开后不丢引号；管道接 `sed -n 'A,Bp'`；cwd 收工作区绝对路径自动折算
- exec 手新增内置 `rg` 搜索，CI runner 没装 ripgrep 时不再 `spawn ENOENT`
- 命令输出上限 6000 → 24000 字符，大文件不再被截断后反复重读
- 模型调用超时/网络错误重试 3 次
- `python -c` 类动作走闸门审批，避免模型用它做只读探测时卡住（任务描述里禁用即可）
- CI 类型检查：`typeRoots` 改用仓库内 `node_modules/@types`，不再依赖本机路径
- `run-dispatcher` 从 `hands/index.ts` 解构不存在的导出导致 files 工具声明残缺
- exec 手改用 `spawn` + 关闭 stdin，根治 `rg` 等程序读 stdin 挂起

### 变更
- 去掉运行代码里硬编码的本机用户名路径，改用 `homedir()`；界面默认工作区、自测用例、心跳路径改用 `USERPROFILE` 动态计算
- ds-bot 补丁明确标注「本机专用」
- 分发包便携 Node 22.12.0 → 24.22.3，README 系统要求统一为 Node 24+
