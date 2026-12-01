# 更新日志

本项目遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/) 格式，版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [未发布]

### 新增
- 本地免费语音引擎：TTS 用 edge-tts、ASR 用 faster-whisper small（本机 CPU，hf-mirror 下载模型），无需 API key 或外部服务器；`config.voice.enabled=true` 即启用，没配 key 时自动回落本地，浏览器 Web Speech 仍是最后兜底
- 主动监控 `web_change` 触发器：之前是 TODO 空壳永不触发，现实现 fetch + SHA-256 内容对比（首次记基线、变化才触发、非 2xx 不改基线、哈希持久化），12 条测试
- 文档 `docs/对标Muse待补项现状.md`：分清「代码已补」和「必须用户凭据/本人操作」，避免把测试全绿当成外部项已完成
- 运维工具 `build/tools/approval-watch.mjs`：只读巡检当前卡住的审批（等待时长/关联任务状态/是否过 pending_until），支持 `--overdue` / `--json` / `--fail-if-pending`
- 桥只读接口 `GET /dot/bridge/v1/self-improve`：暴露自我优化状态（开关/今日处置/最近提案）
- 运维工具 `build/tools/recheck-contract.mjs`：重验「活干完但结算判错」的任务并合法转 done，支持 `--dry`
- CI 纳入 S1–S27 离线门禁（排除真机偶发项 S23），防 S24/S27 这类长期腐化

### 修复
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
