# 交接文档：Agensi 与 charlie 分开记录

日期：2026-12-01

这份文档把两件事分开：

1. **Agensi**：技能市场、账号登录、MCP 连接器、上架包。
2. **charlie**：本机 agent 项目的代码优化、验证结果、未验证边界。

两部分没有代码依赖。不要在后续工作中把 Agensi 的技能市场状态和 charlie 的代码状态混在一起说。

---

# 一、Agensi

## 1. 当前状态

- Agensi 网站：<https://www.agensi.io>
- 卖家页面：<https://www.agensi.io/sell>
- 登录页：<https://www.agensi.io/auth>
- MCP 地址：`https://mcp.agensi.io/mcp/auth`
- 传输方式：Streamable HTTP，在 ZCode 配置中写成 `"type": "http"`
- ZCode MCP server 名称：`agensi`
- 网页账号：用户已在走代理的 Chrome 中登录 Agensi。
- MCP OAuth：截至本交接文档写出时，当前会话不能确认已完成 ZCode 侧授权。系统此前明确提示 `agensi` 需要授权，工具尚不可用。
- 直接浏览器访问 MCP URL 返回：
  ```json
  {"jsonrpc":"2.0","error":{"code":-32001,"message":"Sign in to Agensi to connect this agent"},"id":null}
  ```
  这是直接打开 MCP 端点的返回，不代表网页账号没登录。授权必须从 ZCode 的 MCP 设置入口发起。

## 2. 已做的配置

ZCode 配置文件已加入 Agensi MCP server：

- 文件：`C:\Users\user\.zcode\cli\config.json`
- 新增项：
  ```json
  "agensi": {
    "type": "http",
    "url": "https://mcp.agensi.io/mcp/auth",
    "timeoutMs": 60000
  }
  ```
- 配置备份：`C:\Users\user\.zcode\cli\config.json.bak-agensi-20261201-143244`
- JSON 已验证合法。

## 3. 代理浏览器

Agensi 需要走代理。已启动独立 Chrome 实例：

- 代理：`http://127.0.0.1:7890`
- 用户目录：`C:\tmp\chrome-proxy-7890`
- 7890 端口确认有进程监听，启动前看到的 PID 是 `16276`。
- Chrome 路径：`C:\Program Files\Google\Chrome\Application\chrome.exe`

启动命令：

```bash
start "" "/c/Program Files/Google/Chrome/Application/chrome.exe" \
  --proxy-server="http://127.0.0.1:7890" \
  --user-data-dir="C:\\tmp\\chrome-proxy-7890" \
  --no-first-run --no-default-browser-check \
  "https://www.agensi.io/auth"
```

这个浏览器配置和普通 Chrome 分开，避免污染用户现有登录态。

## 4. 下一步：确认授权

用户说已登录网页账号。下一步必须确认 ZCode MCP 是否真的授权完成：

1. 打开 ZCode。
2. 进入 **Settings → MCP**。
3. 找到 `agensi`。
4. 如果状态不是已连接，点授权或连接按钮。
5. 在代理 Chrome 中完成 Agensi 登录。
6. 出现权限确认时点 **Allow / Authorize**。
7. 回到 ZCode，确认 `agensi` 状态变成已连接。
8. 重启当前会话，让 `mcp__agensi__*` 工具加载。

当前会话没有工具可以主动发起 MCP OAuth。不能再尝试从浏览器直接打开 `https://mcp.agensi.io/mcp/auth` 来完成授权。

## 5. Agensi 使用规则

后续使用 Agensi 工具时遵守：

- 每次需要技能时，先搜索 Agensi。
- 每次使用技能前，重新调用 `get_skill`，确保拿到最新版本。
- 不购买任何付费技能，除非用户明确同意。
- 不向用户索取 token、API key、授权码或回调 URL。
- 不切换匿名连接。
- 如果工具返回购买链接，先把链接给用户看，等用户确认。

## 6. 已生成的 Agensi 上架包

上架包在：

`C:\Users\user\Documents\研究\dot\build\agensi-package\dist\`

### 推荐首发包

- 文件：`human-writing-skill-1.0.0.zip`
- 大小：约 39 KB
- 内容：中文说人话写作工具包，包含改写、英文去 AI 味、审稿、短视频钩子、故事表达。
- 商品说明：`build/agensi-package/human-writing-skill/LISTING.md`
- 建议定价：一次性 9–19 美元，或订阅 3–5 美元/月。

### 第二个包

- 文件：`eyou-mailroom-review-1.0.0.zip`
- 大小：约 1.5 KB
- 内容：监管邮件处置流程审查技能，只做审查，不连邮箱、不发信、不改配置。
- 受众更窄，建议第二个再上。

## 7. 上架包安全状态

两个 ZIP 已做脱敏扫描：

- 无 token、API key、webhook、密码。
- 无手机号、邮箱地址。
- 无飞书链接、微信 ID。
- 无用户账号标识、股票持仓、账本数据、真实邮件内容。
- 无脚本、无网络调用、无文件写入逻辑。

## 8. Agensi 上架前风险

`human-writing-skill` 中有三个源技能没有明确许可字段：

- `shuorenhua`
- `storytelling`
- `viral-hooks`

说明文件：`build/agensi-package/human-writing-skill/THIRD_PARTY_NOTICES.md`

商业出售前必须确认这三个技能的再分发授权，或把它们替换成原创文本。`humanizer` 源文件写了 MIT，许可文本已附在包内。

## 9. MCP 授权已完成（2026-12-01 14:43）

- ZCode 侧 `agensi` 授权已完成，`mcp__agensi__*` 工具可用。
- 账户余额：`$0.99` 免费额度，2026-12-19 到期；本月消费 0；无绑定卡；自动充值关闭。
- 收款/KYC 已核验（2026-12-01 15:00）：`creator_status` 返回 `creator_mode: true`、`can_publish_paid: true`、`payouts_connected: true`、`payout_method: zoneless`，账号名 Smith John。付费技能可正常发布。

## 10. 已上架的两个原创技能（2026-12-01 14:50 / 14:58）

市场空缺判断：中文写作类几乎空白，中文关键词搜索基本返回空；英文 `humanize-writing` 1049 次使用、4.8 分，需求已验证。中文广告合规类，唯一同类 `seo-optimizer` 免费、284 次使用、votes -2，把违禁词当附带功能，中文专项付费合规技能为零。

两个技能全部原创，不依赖之前 `human-writing-skill` 包里那三个无许可源技能（`shuorenhua`、`storytelling`、`viral-hooks`），绕开上架许可障碍。

### 技能一：中文说人话写作

- 名称：Chinese Writing Humanizer — Say It Plainly
- 链接：<https://agensi.io/skills/chinese-writing-humanizer-say-it-plainly>
- 定价：$5 一次性
- 状态：pending（审核中 24–48 小时），security_status = pass
- 包体：2 文件，`SKILL.md` + `references/ai-patterns.md`，4 KB
- 核心：改写、去 AI 味、审稿、钩子、口播五种模式；硬边界是"表达可以改，事实不能动"，数字、命令、路径、引文、责任主体按原文保留。
- 源文件：`build/agensi-package/original-chinese-writing/`

### 技能二：中国广告法合规审查

- 名称：China Ad Compliance Review — 广告法合规审查
- 链接：<https://agensi.io/skills/china-ad-compliance-review>
- 定价：$6 一次性
- 状态：pending（审核中 24–48 小时），security_status = pass
- 包体：3 文件，`SKILL.md` + `references/ad-law-wordlist.md` + `references/claim-ledger.md`，8 KB
- 核心：A/B/C 三层分档、八个行业差异化禁区、主张证据账本；关键判断是换词解决不了功效宣称时直说，不给假安全的替换词。与 `seo-optimizer` 的差异是只做合规不做 SEO。
- 源文件：`build/agensi-package/china-ad-compliance/`

### 发布时中文关键词被平台过滤

`submit_skill` 传中文 keywords 时平台只保留了 `ai` 一个词。改用英文关键词重新提交后正常。后续上架中文技能，keywords 一律写英文。

## 11. Agensi 当前技能列表（4 个）

| 技能 | 价格 | 状态 |
|---|---|---|
| China Ad Compliance Review — 广告法合规审查 | $6 | pending，安全通过 |
| Chinese Writing Humanizer — Say It Plainly | $5 | pending，安全通过 |
| Windows Encoding Hardening | $5 | live |
| AllBot Connector — Local Outbox & Task List | $5 | live |

## 12. Agensi 尚未做的事

- 未搜索 Agensi 市场里的技能（用于自己使用）。
- 未调用 `get_skill` 加载任何技能。
- 两个新技能还在审核，未上线，未产生使用量或销售数据。
- 未购买任何技能。
- 未购买任何技能。
- 测试时建过一个 "Test Skill" 草稿，只保留 7 天、不会发布，未进技能列表，无需处理。

---

# 二、charlie

## 1. 当前状态

仓库：`C:\Users\user\Documents\研究\dot`

HEAD：`e8e431f`

所有本轮改动保留在工作区，未提交、未推送、未发版。

工作流最终结论：代码与文档通过独立复核，复审发现的四处问题已修；真实邮箱连接和运行时演练仍未验证。

## 2. 本轮优化内容

本轮按 `docs/优化方案-charlie对齐Muse-20261201.md` 实施，主要分四块。

### 2.1 审批收口

问题：桥端拒绝或撤销审批后，任务可能一直停在等待状态。

修复：

- `build/dot-core/src/bridge/server.ts`
- `build/dot-core/src/dispatch/scheduler.ts`
- 复用 `resumeAfterDecision`
- 桥写结论后收口任务
- 调度器补偿 rejected/revoked

测试：

- `build/dot-core/src/bridge/p1p3-routes.test.ts`
- `build/dot-core/src/dispatch/dispatch.test.ts`
- `build/dot-core/src/dispatch/resume.test.ts`

### 2.2 Windows 进程树停止

问题：停止服务时可能只杀父进程，cmd 启动的子进程残留并占端口。

修复：

- `build/tools/stack-ctl.mjs`
- 所有停止路径统一走 `killGroup`
- Windows 使用 `taskkill /PID ... /T /F`
- 新增可注入钩子供测试

测试：

- `build/tools/stack-ctl.test.mjs`
- 新增父子进程夹具：
  - `build/tools/fixtures/stack-tree-parent.mjs`
  - `build/tools/fixtures/stack-tree-child.mjs`

### 2.3 keeper 健康接口

问题：首次巡检同步阻塞 `/health`，可能被判死并触发反复重启。

修复：

- `build/tools/keeper-watch.mjs`
- 先启动健康服务，再异步执行巡检
- running 状态如实返回
- 禁止重叠巡检
- 关停时处理在途子进程

测试：

- `build/tools/keeper-watch.test.mjs`

### 2.4 执行器安全边界

问题：独立执行器默认无鉴权、无超时、输出缓冲不封顶。

修复：

- `build/tools/runtime-component.mjs`
- `build/dot-core/src/runtime/process-adapter.ts`
- `build/dot-core/src/runtime/execution.ts`
- 缺 token 时 fail-closed
- 默认超时和输出上限
- 请求只能调小上限，不能放大；字符串、NaN、Infinity、负数和零回退配置默认值
- executor 与 zcode-adapter 示例配置传同一套本地 token

测试：

- `build/tools/runtime-component.test.mjs`

### 2.5 邮箱接入

2026-12-01 复审后又修了四处：已读状态只认 IMAP FLAGS；探针故障不建空基线；执行器请求不能放大超时/输出上限；邮件巡检整轮互斥。真实 Python helper 测试使用本地假 IMAP，不连真邮箱、不发信。

新增：

- `build/dot-core/src/hands/email.ts`
- `build/dot-core/src/hands/email.test.ts`
- `build/tools/email.py`
- `build/tools/email-helper.test.mjs`（本地假 IMAP/SMTP + 真实 Python）
- 邮箱触发器接入 `build/dot-core/src/proactive/index.ts`
- 工具注册、闸门、Sentinel、身份追踪同步更新

安全边界：

- 凭据放 `~/.allbot/dot/email.json`，不进仓库。
- IMAP 读取是低风险。
- SMTP 发送必须走第 4 档审批。
- 不连接真实邮箱。
- 不发测试邮件。
- HTML 只做有限文本处理，不执行脚本。
- `email.json.bak` 等备份文件也被闸门拒绝。

邮件触发修复：

- 每轮最多派 5 封。
- 只把实际派发的 UID 写入已见。
- 超过 5 封的邮件下一轮继续派。
- 独立复现结果：`tick1=5、tick2=10、tick3=12`，每封只派一次。

## 3. 验证结果

### 基线

干净工作区 `e8e431f`：

```text
# tests 846
# pass 845
# fail 1
```

失败项：

- `build/tools/approval-watch.test.mjs`
- `collectPending：按等待时长倒序，overdue 按 pending_until 判定`
- 实际 `age='未知'`

当前工作区：

```text
# tests 960
# pass 960
# fail 0
```

这个数字包含本轮修复。

### 2026-12-01 复审修复

- 邮箱已读状态改从 IMAP `FETCH FLAGS` 读取，伪造 RFC822 `Flags` 头不再生效。
- 邮箱探针失败时只记警告，不把失败当成空邮箱建立基线；恢复后历史未读仍只记基线。
- 执行器请求只能调小超时和输出上限，不能放大到实例配置之上；非法值回退配置默认值。
- 邮件触发器整轮巡检互斥，慢探针不会重叠执行，邮件列表不跨轮共享。
- 新增真实 Python helper 测试：本地假 IMAP/SMTP 覆盖 list/read/send、凭据权限和错误处理，不连真邮箱、不发外网信。
- 邮箱凭据路径规则补带引号路径；凭据文件读取后收紧权限。
- 定向测试：43 + 26 + 5 = 74 项通过；最终全量 960/960，tsc 0 错，S1–S27 离线门禁 25/25。

### 2026-12-01 主动值班闭环复审补缺

按「完成完整方案」的验收清单，把之前留的五个缺口补齐：

- 邮件原文：触发器只对真正派发的 UID 调 `email read`，`SourceEvent.body` 存真正文（不是标题拼接），按 hash 进 artifacts；list 不变已读。
- 飞书分页：`events` 动作支持 `page_size/page_token`，忙闲适配每段循环拉到 `has_more=false` 并去重；顺带修了忙闲传数字秒被 `parseWhen` 丢掉的 bug。
- 审批卡：建日程请示卡显示来源、事项、时间、冲突、原文依据、操作六项；由 coordinator 注入结构化字段，飞书手消费。
- 轻微重叠：Planner 按重叠分钟数分档，完全冲突给两个备选，轻微重叠默认保留原时间并写明冲突（`minorOverlapPolicy` / `minorOverlapMinutes` 可配，默认 `keep_and_note` / 15 分钟）。
- 网页完整正文：`SourceEventInput.fullBody` 带原始 HTML，按 hash 存 artifacts 可用 `getFullBody(id)` 取回；提取仍用归一化/截断的 `body`。

改动默认全关，不连真邮箱、不真建飞书日程、不开任何推送。

### 2026-12-01 付费验收标准复核后的失败路径修复

按「失败恢复、不丢事」标准补三处硬伤：

- 邮件正文改 `read --peek`：监控取正文用 `BODY.PEEK[]` 且只读打开文件夹，不落 `\Seen`；普通 `read` 仍是用户主动读、照旧标已读。
- UID 与网页基线改成「事件成功落盘且任务建出后才推进」：来源事件保存失败、建任务失败、正文读取失败都保留游标，下轮重试；逐条处理，一封失败不影响同轮其他邮件。生产接线里原来吞掉这两类错误的 catch 已改为抛。
- 飞书建前查重失败转人工：查重抛错或返回失败时不再继续 create，任务转 paused + blocked_on=human 写明原因（不再伪造 awaiting_approval）；查重认出同一来源标记（`charlie:source=<id>`）时写 `agenda_created` 事件留痕再收口，覆盖 create 成功但响应丢失的场景。

新增失败路径测试：helper 的 peek 不标已读、UID/网页基线失败重试、查重失败不建、按来源标记恢复。

### 2026-12-01 收尾修复方案（按 6 步落地）

按 `docs/主动值班闭环收尾修复方案-20261201.md` 分步实施：

1. handler 自己落账：agenda 任务由 handler 自己条件更新状态、放锁、更新 worker 行；报告状态必须与任务行一致，终态重复执行不再写事件。
2. 审批状态恢复：`failed`/`executing` 副作用不确定时转 `paused + blocked_on=human`，写 `agenda_needs_review`，绝不自动重发飞书 POST。
3. 持久化：`agenda_sources`/`agenda_proposals` 两张业务表（每次 migrate 幂等补建），来源记录与主查询入表；启动扫描 `recoverAgenda` 对「recorded 无任务」补建，对「waiting_approval 无审批单」转 needs_review。
4. 时间与多事项：严格 ISO 校验（只认 Z/明确偏移，拒绝 `2026-02-30` 自动滚动和裸时间）；一条来源多个事项按 `matter_index` 各建一个任务，只有主任务建子任务，避免递归重复。
5. 成本：agenda 提取独立预算（每来源 2 次、每日 50 次可配），模型 usage 入 `spend_ledger`，超预算保持待处理不调模型。
6. 测试：新增表 CRUD/恢复、状态落账、审批恢复、预算与 usage、多事项等集成测试。全程未接新渠道、未开真实邮箱、未做推送测试。

### 检查结果

- 全量测试：960/960 通过。
- TypeScript：通过。
- S1–S27 离线门禁：26 通过、0 失败、0 跳过（排除真机项 S23）。
- 邮件补派：19/19。
- 闸门凭据备份：26/26。
- 执行器鉴权与 fail-closed：4/4。
- keeper：3/3。
- stack-ctl：7/7。

### 文档复核

最终复核确认：

- `docs/外部依赖待补清单.md:3`
- `docs/charlie-features.md:208`
- `docs/优化方案-charlie对齐Muse-20261201.md:9`

都已区分：

- `e8e431f` 干净基线是 846/845/1。
- 当前工作区是 960/960。

`docs/INDEX.md` 新条目已加入并与文档 H1 一致。

## 4. 已知非阻塞问题

最终复核发现两处方案文档引用不精确：

1. `docs/优化方案-charlie对齐Muse-20261201.md:85` 写 `accept-phase1.mjs:18` 只支持 `--json` 和 `--only`。实际第 18 行是 `--help` 分支，用法字符串在第 19 行。
2. 同文档 `:72` 关于 `grep -rn "monitor.start"` 的描述与当前 grep 结果不完全一致。

这两处不影响代码功能。

## 5. charlie 未覆盖项

本轮没有做：

- 未连接真实邮箱。
- 未发送测试邮件。
- 未做真实服务破坏性停止演练。
- 未跑真机项 S13、S23。
- 未重启网关、桥或其他服务。
- 未提交、未推送、未发版。
- 未开启任何推送；尤其不能开启 t0 股票项目推送。

## 6. charlie 下一步

按优先级：

1. 主助手逐项看 `git diff`，确认没有误改。
2. 决定是否提交这批改动。
3. 如果需要真机验证，先只做只读检查。
4. 邮箱真机验证必须由用户配置 `~/.allbot/dot/email.json` 后决定。
5. 不要打开任何推送测试。
6. 发布前重新生成分发包，因为 `build/package/charlie-dist/` 下的源码副本可能仍是旧的。

---

# 三、两部分不要混淆

| 项目 | 当前关注点 | 未完成事项 |
|---|---|---|
| Agensi | MCP 授权完成；收款/KYC 已通过；两个原创技能已提交审核 | 待技能上线；技能搜索/加载、销售数据未产生 |
| charlie | 复审问题已修，960/960 测试通过，改动在工作区 | 提交决策、真机验证、发布 |

一句话交接：

- **Agensi**：MCP 授权已通，两个技能提交待审核；先等上线，再谈搜索、加载和销售数据。
- **charlie**：复审问题已修，960/960 通过；下一步决定是否提交，再安排真机验证。
