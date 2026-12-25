# 不设 token 预算上限，任务不因成本硬停

Status: Accepted
Date: 2026-12-22
Supersedes: `docs/方案-工人自己报状态-20261208.md` 第 3 件「预算刹车」（250–289 行）

起因：2026-12-08 的 `docs/方案-工人自己报状态-20261208.md` 第 3 件「预算刹车」给没声明预算的任务用 `config.budget.tokens` 兜底，重新启用了 `budgetGate` 硬停（257 行表格：硬停 `local-worker.ts:1299` `budgetGate`；274 行「**已修（2026-12-08）**：`budgetGate`……在任务没声明预算时用 `config.budget.tokens` 兜底」）。2026-12-16 用户改口径为不设预算上限（`docs/方案-飞书单入口-像人成本可控彻底解决-20261216.md` 86 行「不设 token 预算上限，不加会让任务停下的新审批」；`docs/架构审计-charlie十二层-20261216.md` 14 行用户原话「不想设置预算，设置预算任务完不成了，影响体验」）。按新口径，`budgetGate` 已在代码里移除：2026-12-22 核对 `build/dot-core/src` 全树 `budgetGate` 0 处。

## Considered Options

- 保留按任务声明的 `budget_tokens` 硬停，只关掉配置兜底：被否。用户不要任何因成本中途停任务的闸。
- 只保留 80% 重排点、去掉硬停：选此。`config.budget.tokens` 仍可作里程碑重排信号，但不终止任务。
- 完全删掉 `budget.tokens` 配置：暂不做。删除配置涉及 schema 与线上配置迁移，本轮只确认口径与去掉硬停。

## Consequences

- 任务不会因 token 花费被停下；成本治理改为不打断任务的办法：确定性采集、结果裁剪、收敛守门（连续无新信息停止工具调用）、`microcompact_threshold_tokens: 24000`。
- 不新增因成本停任务的审批卡。
- `docs/方案-工人自己报状态-20261208.md` 第 3 件「预算刹车」的 12-08 修复记录作废，正文保留作历史。
