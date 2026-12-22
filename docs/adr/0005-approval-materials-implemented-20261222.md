# 审批材料附内容以 §10 为准，§9「没做」记录作废

Status: Accepted
Date: 2026-12-22
Supersedes: `docs/优化方案-模型审批员与审批链-20261216.md` §9「没做的」第 1 条（172–173 行）

起因：同一份 `docs/优化方案-模型审批员与审批链-20261216.md` 自相矛盾。§9（143 行起）「没做的：第 8 条『材料附内容』（邮件正文/写入内容前 500 字）没做（本来标为可选）。」（172–173 行）；§10（184 行起）第 10 项却写「审批材料附内容 + 删自产临时文件例句 | `HandSpec.approvalMaterials` 新钩子：files `write` 附写入内容、email `send` 附邮件正文（模型看到的材料里新增『这一步要写或要发送的内容摘录』，前 500 字）」（198 行）。2026-12-22 核对代码：`build/dot-core/src/hands/hand.ts:451` 有 `approvalMaterials?`，`:1027` 调用；`build/dot-core/src/hands/email.ts:687` 实现；`build/dot-core/src/gate/model-judge.ts:60` 有 `MATERIAL_EXCERPT_LIMIT`。已实施，§10 正确。

## Considered Options

- 以 §9 为准，认为没做、后续补做：被否。代码里已存在 `approvalMaterials`。
- 以 §10 为准，判 §9 的「没做」为过期记录：选此，不重复实现。
- 回滚 §10 的实现保持与 §9 一致：被否，没有理由撤掉已上线能力。

## Consequences

- 审批材料附内容按 §10 第 10 项口径生效：files `write` 附写入内容、email `send` 附邮件正文前 500 字（`MATERIAL_EXCERPT_LIMIT`），提示词带「摘录只给前几百字」约束。
- §9 172–173 行「没做的」中第 8 条材料附内容的记录作废；§9 其余内容（提示词未压缩等）仍有效。
