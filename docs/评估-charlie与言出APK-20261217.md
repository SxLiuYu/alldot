# 评估：charlie 与言出 APK 的手机控制效率（2026-12-17）

只关注「手机上的事做完有多快」。依据：`docs/评估-手机控制效率优化-20261217.md` 的真实账本/手机事件实测、本机当前源码、今天已上线的修复。

## 1. 结论

前一轮已经把 charlie 侧的大头等待压掉了：审批后不再占锁做收尾、派发器有事件驱动唤醒、账本校验增量、afterSettle 移出 tick、auto-plan 误判已收紧、`phone_task wait` 上限提到 45 秒。

还剩两个能直接改的慢点：

1. **言出 APK 的本地快捷命令认不出口语化的 App 名**。实测「打开系统设置页面」走模型循环，最快 1 步 2.48s，走偏时 11 步 21.26s、325k input tokens；而 App 名直接叫「设置」。
2. **charlie 手机任务仍把全部手和长提示词交给模型**。每个手机任务 5 次左右模型调用，每次 input 10.8k–11.5k tokens；任务结束后 `run` 摘要还固定催工人再跟一次 `status/wait`。

今天已完成的改动只动这两处，不碰审批档位、不碰 relay/令牌、不碰安全边界。

## 2. 基线数字（前一轮实测，供本轮对照）

| 指标 | 改前基线 | 前一轮上线后实测 |
|---|---:|---:|
| 点同意 → 新工人发出 `phone_task/run` | 15.17s / 18.10s | 2.51s（另有唤醒热态 0.22s） |
| 点同意 → 任务 done | 21.91s / 46.27s | 10.62s / 10.68s |
| 派发器领任务等待（锁释放 → 新领到） | 7.07–7.71s | 修复后 220ms–2.50s |
| 打开设置（手机侧） | 1 步 2.48s 或 11 步 21.26s | 本轮改 LocalCommands 后待复测 |
| 常见任务直答 | 微信 131.78s 失败 | 修复后 12.3s 成功 |
| 手机任务 `list` | — | 9.69s / 21,795 tokens |
| 手机任务 `run` 打开设置 | — | 33.48s / 44,608 tokens（含 20.8s 人工点审批） |

## 3. 当前源码现状

### 3.1 言出 APK

- 0.1.6（`allbot-src/mobile`，versionCode 7 / versionName 0.1.6；构建副本 `C:/mika-copy`）。
- `core/.../agent/LocalCommands.kt` 在第一次问模型前跑窄命令：打开 App、返回、滚动、点击唯一控件。认不出就交还模型。
- 改前 `resolveApp` 只做精确名/包名/包名末段匹配，`打开系统设置页面` 里的「系统设置页面」匹配不到已装 App「设置」，于是进模型循环。

### 3.2 charlie

- `declaredAllowedTools(task)` 只读 `declared_json.allowed_tools`；没写就返回 null，工人把全部手（practice/recall/skillbook/各只手/delegate/subagent）都给模型。
- 手机任务通常只有 `{"workspace":"..."}`，没写 `allowed_tools`。
- `phone_task` 的 `run` 摘要无论手机任务是否已到终态，都固定追加「接下来用 phone_task status/wait 跟进；需要回答时用 answer。」。
- 安全边界不变：`phone_task` 的 `run/answer/steer/cancel` 仍是 4 档 always 审批；手机上付款/确认/交接本人仍留在手机上。

## 4. 本轮范围与不做什么

做：

- 言出 APK：`LocalCommands` 支持去掉口语后缀/前缀和「系统设置」等别名；只做精确匹配和唯一性校验，不做模糊包含；认不出/同名/失败一律交还模型。
- charlie：手机定向任务没显式写 `allowed_tools` 时自动只给 `phone` / `phone_task`；显式声明优先；点名飞书/电脑等其他服务的任务不收窄。`run` 摘要到终态后不再催跟进。

不做：

- 不改 `phone_task` 写动作 4 档 always 审批。
- 不改公网 relay、令牌、`mika_wait_task` 250ms 轮询。
- 不改手机操作节奏（AUTO/AppPacing）。
- 不在本轮引入本地模型（前一份评估已明确不建议为速度切 Main）。
- 不自动提交、不自动推 GitHub、不自动重启线上服务（等用户明确要求）。
