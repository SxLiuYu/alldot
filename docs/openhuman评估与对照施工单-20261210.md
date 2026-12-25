# OpenHuman 评估与对照施工单（2026-12-10）

> ⚠️ 本条已由 [ADR-0006](adr/0006-openhuman-gaps-abandoned-20261222.md) 替代，正文保留作历史。

结论：**OpenHuman 是同路人，不是可复用的部件。charlie 已经把它的主机制做了七成，真缺口只有 4 条，都小。**
GPL-3.0 + Rust/Tauri，代码不能进 charlie，只抄做法。

查证方式：GitHub API（`api.github.com/repos/tinyhumansai/openhuman`）+ 官方 GitBook 七页
（readme、agent-harness、approval-gate、memory、token-compression、platform、performance、
ios-companion、browser-and-computer）。`raw.githubusercontent.com` 本机不通，走 API 与 GitBook。
charlie 一侧的结论全部来自本轮实际读源码，不是记忆。

---

## 一、事实

| 项 | 值 |
|---|---|
| 仓库 | `tinyhumansai/openhuman` |
| star / fork | 43,110 / 4,253 |
| 许可 | **GPL-3.0**（传染，不能链进 charlie 的 exe） |
| 语言 | Rust（内核）+ Tauri v2（壳）+ React |
| 建仓 / 最后推 | 2026-02-18 / 2026-12-10 |
| 仓库大小 | 455,703 KB |
| 自述 | 最便宜的 agent harness，$10 VPS 上 500 个 agent |
| 存储 | CortexDB（可托管，也可自建），记忆默认依赖云 |
| 平台 | macOS / Windows x64 / Linux 有安装包；iOS 伴侣是实验性开发者预览，无 Android |

它和 12-10 评估的 microsoft/FreeHand 是两个相反的答案：FreeHand 说不要预设、全交给模型
（200 词提示 + 单 bash 工具）；OpenHuman 把检查点、熔断、压缩、审批全做成字段级机制。
**OpenHuman 这一侧和 charlie 同路，而且自测数据、字段设计都更细，值得当参照。**

---

## 二、它比 charlie 细的地方（抄做法，不抄代码）

1. **上下文压缩留句柄**：工具结果进模型前先压（七类：Json/Diff/Html/Search/Code/Log/Text），
   压不小就原样放行（"never makes things bigger"）；有损压缩且原文超约 500 token 时，原文进 CCR
   缓存，正文尾部留 `⟦tj:<hash>⟧`。模型用 `juice_find` / `juice_extract` / `juice_summarize` /
   `juice_retrieve` 四个只读工具按需取回。
2. **失败分九类**：`ClassifiedFailure { class, category, cause_plain, next_action, recoverable }`。
   class 九种（MissingPermission/MissingApp/ServiceUnavailable/BadCredentials/BlockedByPolicy/
   ModelConnection/Timeout/Denied/ApprovalExpired），category 映射四种 UI 状态。
3. **用量回灌模型**：每轮发 `turn_cost` 事件（`input_tokens/output_tokens/cached_input_tokens/
   cost_usd/context_window/context_tokens`），并在消耗到 **50% 和 80%** 调用预算时主动告诉模型
   还剩几次。撞上限不崩，优雅暂停带 `hit_cap` 与检查点。
4. **元素按引用定位**：`@s8f3k2p9:e1` 绑定生成它的快照，元素变了报 **stale-reference**，不用坐标。
   桌面走无障碍树，不抢焦点不碰剪贴板；截图不内联返回，给句柄分块读。
5. **secret 模板**：标记为 secret 的值不进模型，只以 `${name}` 出现，本地填入。
6. **强制审批不受开关影响**：浏览器 click/fill/type/press/select/check 无论策略开不开都挂起等人，
   且不给「Always allow」。审批挂起 10 分钟超时即**拒绝**（失败关闭）。
7. **journal 事件 ID 重启稳定**：`{run_id}-evt-{offset}`，落盘前过 RedactingSink 脱敏，
   支持迟到附着回放。

它的自测数据（可作参照，不是我们的指标）：macOS 单进程 500 agent 边际 RSS 1,770 KiB/agent、
稳定 RSS 1,393 MiB；Linux cgroup 2 GiB 下 500 agent 边际 3.35 MiB、0 次 oom。冷启动单轮 102 ms。
剥离后最小二进制 51 MiB。

---

## 三、charlie 已经有的（别重复造）

逐条核过源码，以下都已实现，OpenHuman 只是措辞不同：

| OpenHuman | charlie 对应 | 位置 |
|---|---|---|
| CCR 缓存 + `juice_retrieve` | artifacts 表按内容哈希存全文，`dot_recall` 按 step_id/artifact/ref 取回，8000 字上限，过期返回「已回收·原因」 | `context/recall.ts`、`context/recall-tool.ts` |
| Jev 分类器预筛工具 | `tool_search`，工具数超 30 才启用（现在休眠） | `context/tool-search.ts` |
| 审批超时失败关闭 | `pending_until` + `expirePendingApprovals()`，默认 30 分钟，scheduler 每轮清 | `gate/approval.ts:103`、`ledger/records.ts:748`、`dispatch/scheduler.ts:579` |
| 验证码/登录/支付交还人手 | `identity_money` 判 tier 5 `human`，「任务停下等人说继续」 | `gate/judge.ts:701` |
| 验证码交接 | 正文命中 `config.browser.captcha.keywords` 即交接 | `hands/browser.ts:15` |
| 熔断 3 次 Nudge / 5 次 Halt | 同错连击 3 次提醒换做法、5 次停手问人（按错误码分别计） | `dispatch/local-worker.ts:1981` |
| 元素引用定位 | desktop 的 click 同时接受 `ref` 与 `x/y` | `hands/desktop.ts:84` |
| 记录可回放 | steps 表 + result_ref + dot_recall；断点续跑已真机验过（run_epoch 1→2） | `ledger/steps.ts` |

---

## 四、真缺口（施工单，按性价比排序）

### O-1　压缩占位符写回取回指引（最小、收益直接）

现状：`context/autocompact.ts:34` 的 `MICROCOMPACT_CLEARED_TOOL_RESULT = "[旧工具结果已清理]"`。
清掉的工具结果只换成这一句，**不告诉模型是哪一步、能不能捞回来**。而 steps 表里 `result_ref`
仍然在，`dot_recall` 本来就能取。模型看到这句话只会重跑一次工具——这正是「邮件正文每封重读」
那类烧 token 的形状。

改法：清理时把该条结果所属的步骤序号写进占位符，例如
`[旧工具结果已清理：全文见 dot_recall step_id=37]`；没有步骤号时退化成 `[旧工具结果已清理]`。
系统提示第 7 条已有 dot_recall 的用法说明，不用改提示词。

验收：
- 单测：构造三轮工具结果，压缩后旧结果的正文里出现 `dot_recall step_id=<n>`，且该 n 能取回原文。
- 真机：跑一单邮件/长输出任务，看 `spend_ledger` 的 input token 相比同形状任务下降。

### O-2　失败分类四字段（界面说人话的前置）

现状：`dispatch/settle.ts:138` 附近有一组「可恢复失败」错误码名单，local-worker 按错误码计连击。
但账本里存的是错误码字符串，界面要自己猜「怎么又不行了」。

改法：照 OpenHuman 的形状加一张映射表，只做四件事——
`class`（九选一）→ `category`（可自动重试 / 需改设置 / 需人确认 / 用户拒绝）→
`cause_plain`（一句人话）→ `next_action`（建议动作）→ `recoverable`。
不改结算逻辑，只加一层翻译；settle 写 `state_reason` 时顺带写这四字段（或写进 detail_json）。

验收：同一批历史失败码过一遍映射，覆盖率 100%（未知码归 `Unknown`/需人确认）；
界面卡片上不再出现裸错误码。

### O-3　截图不内联

现状：`hands/native-desktop.ts:56` 把整屏 PNG 以 `{type:"image", data: base64}` 塞进会话。
图片进历史后每轮重发，且 microcompact 清不掉它（图片不在「旧工具结果」那条路径上）。

改法：截图落盘成文件，回执只给路径与尺寸，模型要看再按需读；或沿用 artifacts + 句柄。
这是 OpenHuman「截图给句柄、分块读」的直译。

验收：跑三张截图的桌面任务，`spend_ledger` 的 input token 不随轮次线性涨。

### O-4　secret 模板（凭据不进模型）

现状：凭据靠「四个文件名白名单 + 写入前脱敏」，值本身仍可能被模型看见。
改法：配置里标 secret 的字段在提示词里只出现 `${name}`，由手在本地替换后再执行。
先只做「提示词侧不出现明文」这一半，替换逻辑复用现有脱敏。

验收：把邮箱密码/桥 token 标成 secret，工人回执和账本里搜不到明文，`${name}` 在 exec/邮件手里能正确展开。

---

## 五、不碰

1. **代码**：GPL-3.0。charlie 分发给用户的 exe 里链 GPL 代码，整个产品都得 GPL。思路抄，代码一行不进。
2. **记忆后端**：它不登录不配 key 就没有记忆，记忆主体在 TinyHumans 托管的 CortexDB。
   用户要数据本地，方向相反。可抄的是「每轮 memory pack + 引用 chip + Explorer/Forget」这个交互形状，
   不是它的云。charlie 真正缺的记忆问题是 12-04 核出来的那条（242 条里 0 条关于用户本人），
   跟换后端无关。
3. **Rust/Tauri 内核**：45 万 KB 仓、几百 crate，搬不动；charlie 的形态（allbot 插件 + C# 壳）
   本来就轻，不必改成单进程高密度模型。

---

## 六、待确认

- `features/ios-companion` 是实验性开发者预览：桌面核心为唯一事实源，手机只是瘦客户端 + 语音入口，
  X25519 配对 + XChaCha20 帧，隧道单帧 64 KB，撤销设备只在本地生效。charlie 手机端已是 WebView 壳 +
  `/dot` 反代，够用，不必照抄。
- Windows 侧它的桌面控制**尚不支持**（只有浏览器走 CDP）；charlie 的 Windows-MCP 桌面手反而更强。
  这一块它没东西可抄。
- 它的审批缺口写在自家文档里：后台挂起没有可决策界面，只能等超时失败，「提供的是审计轨迹，
  不是可用的升级通道」。charlie 的界面审批抽屉正好补上了这个洞——这是 charlie 的强项，别丢。
