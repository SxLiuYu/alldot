# 更新日志

本项目遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/) 格式，版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [未发布]

### 新增
- 派活模板：带契约的任务自动追加「只读必要段落、用 rg/sed、禁用 python -c、写完即收工」规矩
- `microcompact_threshold_tokens` 可配置，长任务输入 token 降约 59%（阈值 24000 实测最优）
- 一键安装脚本 `build/tools/setup.mjs --check`，安装前只读体检

### 修复
- 契约禁词收敛：裸的宽泛词（如「占位」）不再误伤「停牌占位价」「SQL 占位符」等正常术语
- exec 手：通配符展开后不丢引号；管道接 `sed -n 'A,Bp'`；cwd 收工作区绝对路径自动折算
- 命令输出上限 6000 → 24000 字符，大文件不再被截断后反复重读
- 模型调用超时/网络错误重试 3 次
- `python -c` 类动作走闸门审批，避免模型用它做只读探测时卡住（任务描述里禁用即可）

### 变更
- 去掉运行代码里硬编码的本机用户名路径，改用 `homedir()`；ds-bot 补丁明确标注「本机专用」

## [0.3.0] - 2026-11-29

自用稳定版标签。

### 新增
- 零动手收工守门：防止模型不调工具就宣布完成
- 一键安装脚本、日报 `--save`
- dogfooding 真实任务链路

### 修复
- `run-dispatcher` 从 `hands/index.ts` 解构不存在的导出导致 files 工具声明残缺
- exec 手改用 `spawn` + 关闭 stdin，根治 `rg` 等程序读 stdin 挂起

> 说明：0.3.0 是自用稳定版标签，不代表对外发布。发布资产与 CI 尚在准备中。
