# OpenHuman 施工单 4 条缺口标为废弃

Status: Accepted
Date: 2026-12-22
Supersedes: `docs/openhuman评估与对照施工单-20261210.md` §四「真缺口」O-1–O-4（76–130 行）

起因：`docs/openhuman评估与对照施工单-20261210.md` §四列了 4 条施工单缺口：O-1 压缩占位符写回取回指引（78 行）、O-2 失败分类四字段（93 行）、O-3 截图不内联（106 行）、O-4 secret 模板（116 行）。文档未标实施状态。2026-12-22 核对代码，4 条均未实施：
- O-1：`build/dot-core/src/context/autocompact.ts:34` 仍是固定常量 `MICROCOMPACT_CLEARED_TOOL_RESULT = "[旧工具结果已清理]"`。
- O-2：`build/dot-core/src` 无 `cause_plain` / `next_action`。
- O-3：`build/dot-core/src/hands/native-desktop.ts:56` 仍把整屏 PNG 以 `{ type: "image", data: base64 }` 内联。
- O-4：无 secret 模板替换实现。

## Considered Options

- 保持「待办」状态：被否。放了 12 天无进展，且期间优先级已转向收敛守门、审批链、phone_task 等；留在待办里会误导。
- 直接标废弃（Abandoned），需要时另开 ADR 重启：选此。
- 立即实施 4 条：不在本轮范围，且 O-4 涉及凭据路径设计，需要单独评审。

## Consequences

- O-1–O-4 不再是待办；`docs/openhuman评估与对照施工单-20261210.md` 正文保留作历史。
- 如果后续重提（例如 O-3 截图体积问题再次出现），应新开 ADR 记录是否做、做到哪一步。
