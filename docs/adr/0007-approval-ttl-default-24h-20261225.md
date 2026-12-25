# 审批默认 TTL 固定为 24 小时，自动审批上限硬夹在第 4 档

Status: Accepted
Date: 2026-12-25

起因：贾维斯审查 `BIAN-6`（权限总览与审批默认策略）长期标 🟡，其中一项缺口是「审批 TTL 默认策略待拍板」——代码默认 24 小时、线上 `~/.allbot/dot/config.json` 也是 `approvals.ttl_hours=24`，但没有一份拍板决策记录把它钉死，后续每批审查都会重复标「待拍板」。

## 决策

1. **审批 TTL 默认 24 小时**：`defaultConfig().approvals.ttl_hours = 24`，`parseConfig` 允许范围 1 小时到 30 天。到期未处理的 `pending` 卡由 `expireDueApprovals` 与调度器每轮清理自动置为 `expired`，绝不自动执行已过期动作。
2. **自动审批上限硬夹第 4 档**：`approvals.auto_approve_max_tier` 允许范围 `0..4`（默认 0 = 不自动同意），第 5 档（身份/钱）、第 6 档（不可逆危险）即使配置写大也不自动放行，含义就是交还人手。
3. **模型审批员不绕过硬规则**：`model_judge_enabled` 默认关；开启后也只接管允许交给模型的档位，判不清、超时或判不可逆时回落出审批卡问人，不静默放行。
4. **权限总览只读可查**：本机接口 `GET /bridge/v2/permissions` 汇总当前 `approvals.ttl_hours`、`auto_approve_max_tier`、`data_classes` 与 `sentinel` 状态；桌面设置抽屉的「权限总览」面板只做只读展示，改安全配置仍需显式编辑配置并重启生效。

## 后果与复核点

- 下次贾维斯审查时，`BIAN-6` 的「审批 TTL 默认策略待拍板」子项以本 ADR 关闭，不再需要重复拍板；如需调整默认 TTL 数值，修改本 ADR 状态并新增替代 ADR，同步改 `config.ts` 与 `config-schema.ts`。
