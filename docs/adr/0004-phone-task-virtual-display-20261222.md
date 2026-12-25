# 手机路线改为 phone_task + 虚拟屏，移除主屏无障碍回退

Status: Accepted
Date: 2026-12-22
Supersedes: `docs/验收-手机操作开箱即用-20261216.md`（5、19–23、44 行）；相关旧口径见 `docs/方案-手机接入上线-评估与落地-20261216.md`（8、32 行）

起因：2026-12-16 的「手机操作开箱即用」把默认路线定为系统无障碍直接操作当前手机主屏：`docs/验收-手机操作开箱即用-20261216.md` 5 行「默认只用系统无障碍服务直接操作当前手机屏幕；只有之前配过内置助手时才走原来的虚拟屏」，19–23 行新增 `AccessibilityPhoneScreen.kt` 并在内置助手未运行时直接返回它，44 行「无障碍模式操作的是当前主屏，会占用屏幕」。同时 `docs/方案-手机接入上线-评估与落地-20261216.md` 8 行把范围限定为只读数据通道（charlie 不能操作手机）。2026-12-17 起改路线：`docs/评估-言出虚拟屏操作-20261217.md` §1 要求恢复为只走内置助手 + `AgentDisplay` 虚拟屏，§2 删除 `AccessibilityPhoneScreen` 与主屏回退；`docs/方案-言出虚拟屏操作-20261217.md` 58 行「不保留主屏无障碍回退，也不提供『没助手时自动切主屏』开关」。charlie 侧新增 `phone_task` 任务手（`build/dot-core/src/hands/phone-task.ts:46` `PHONE_TASK_TOOL_NAME`），写动作走 4 档审批（`docs/交接文档-20261217-手机任务动作上线.md` 7、12、41 行）。

## Considered Options

- 保留主屏无障碍默认路径，内置助手只作可选增强：被否。会占用主屏、内置助手缺失时行为不一致，2026-12-17 明确要求恢复虚拟屏。
- 只保留只读 `phone` 手，不提供手机任务动作：被否。只读数据无法满足「让手机自己把事办完」，已由 `phone_task` 补上。
- 只读核验用 `phone` / `query_phone`，写任务走 `phone_task`，手机内操作只走虚拟屏：选此。

## Consequences

- 言出侧删除主屏无障碍实现与回退；内置助手没运行时返回 `phone_unavailable`，不操作主屏。
- charlie 侧保留 `phone` 只读手（1 档放行），新增 `phone_task`（list/status/wait 只读 1 档；run/answer/steer/cancel 4 档 + 审批 always）。
- 旧验收文档 `docs/验收-手机操作开箱即用-20261216.md` 的主屏无障碍结论作废，正文保留作历史。
