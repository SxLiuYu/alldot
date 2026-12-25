# 架构决策记录索引

| 编号 | 标题 | 日期 | 状态 | 替代者 |
| --- | --- | --- | --- | --- |
| [ADR-0001](0001-one-brain-limbs-20261218.md) | 一个大脑：charlie 独占判断，飞书 charlie / 言出 / 本机 MCP 只做肢体 | 2026-12-18 | Accepted | — |
| [ADR-0002](0002-no-token-budget-cap-20261222.md) | 不设 token 预算上限，任务不因成本硬停 | 2026-12-22 | Accepted | — |
| [ADR-0003](0003-multi-entry-unified-message-20261222.md) | 多入口 + 统一消息入口，取消「只做飞书单入口」 | 2026-12-22 | Accepted | — |
| [ADR-0004](0004-phone-task-virtual-display-20261222.md) | 手机路线改为 phone_task + 虚拟屏，移除主屏无障碍回退 | 2026-12-22 | Accepted | — |
| [ADR-0005](0005-approval-materials-implemented-20261222.md) | 审批材料附内容以 §10 为准，§9「没做」记录作废 | 2026-12-22 | Accepted | — |
| [ADR-0006](0006-openhuman-gaps-abandoned-20261222.md) | OpenHuman 施工单 4 条缺口标为废弃 | 2026-12-22 | Accepted | — |
| [ADR-0007](0007-approval-ttl-default-24h-20261225.md) | 审批默认 TTL 固定为 24 小时，自动审批上限硬夹在第 4 档 | 2026-12-25 | Accepted | — |

状态取值：`Accepted` / `Superseded` / `Deprecated`。被替代的 ADR 在头部写 `Superseded By: ADR-000x`，并在本表「替代者」列填写新编号。
