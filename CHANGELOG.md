# 更新日志

本项目遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/) 格式，版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [未发布]

### 新增
- 派活模板：带契约的任务自动追加「只读必要段落、用 rg/sed、禁用 python -c、写完即收工」规矩
- `microcompact_threshold_tokens` 可配置，长任务输入 token 降约 59%（阈值 24000 实测最优）
- 一键安装脚本 `build/tools/setup.mjs --check`，安装前只读体检
- GitHub Actions 自动发版：推 `v*` tag 即编译界面/安装器、打包含便携 Node 24 的分发包并上传 Releases，无需 PAT
- CI 测试 workflow：push/PR 到 main 自动跑全量测试与类型检查

### 修复
- 契约禁词收敛：裸的宽泛词（如「占位」）不再误伤「停牌占位价」「SQL 占位符」等正常术语
- exec 手：通配符展开后不丢引号；管道接 `sed -n 'A,Bp'`；cwd 收工作区绝对路径自动折算
- exec 手新增内置 `rg` 搜索，CI runner 没装 ripgrep 时不再 `spawn ENOENT`
- 命令输出上限 6000 → 24000 字符，大文件不再被截断后反复重读
- 模型调用超时/网络错误重试 3 次
- `python -c` 类动作走闸门审批，避免模型用它做只读探测时卡住（任务描述里禁用即可）
- CI 类型检查：`typeRoots` 改用仓库内 `node_modules/@types`，不再依赖本机路径

### 变更
- 去掉运行代码里硬编码的本机用户名路径，改用 `homedir()`；界面默认工作区、自测用例、心跳路径改用 `USERPROFILE` 动态计算
- ds-bot 补丁明确标注「本机专用」
- 分发包便携 Node 22.12.0 → 24.22.3，README 系统要求统一为 Node 24+

## [0.3.0] - 2026-11-29

自用稳定版标签。

### 新增
- 零动手收工守门：防止模型不调工具就宣布完成
- 一键安装脚本、日报 `--save`
- dogfooding 真实任务链路

### 修复
- `run-dispatcher` 从 `hands/index.ts` 解构不存在的导出导致 files 工具声明残缺
- exec 手改用 `spawn` + 关闭 stdin，根治 `rg` 等程序读 stdin 挂起

> 说明：0.3.0 已在 2026-11-30 发布到 GitHub Releases（`v0.3.0`），含完整分发包、界面 exe、安装器。发布资产由 tag 触发的 Actions 自动生成。
