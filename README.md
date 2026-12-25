# Charlie

个人 AI 助手：让 LLM 自己动手处理文件、浏览器、桌面操作等日常任务。

## 功能

- **自动拆解任务** — 一句话描述任务，自动拆成可验收的里程碑逐步执行
- **文件操作** — 读写文件、建目录、整理文件夹
- **浏览器操作** — 打开网页、填表、截图（支持已登录/干净两种模式）
- **桌面操作** — 鼠标键盘自动化（带安全护栏：危险操作需人工审批）
- **任务契约** — 每个任务可以定义约束条件和交付物，系统自动检查是否达标
- **完整审计** — 每步操作记录在账本里，可追溯、可回放
- **看门狗** — 自动检测服务状态，挂了自动重启

## 快速开始

### 1. 安装

两种方式：

**A. 用发布包（推荐）**：到 [Releases](https://github.com/SxLiuYu/charlie/releases) 下载 `charlie-0.3.0-win-x64.zip`，解压后双击 `setup.exe` 按向导装。包里自带便携 Node 24.22.3，不用另装 Node。

**B. 从源码装**：先在本机装好 allbot 本体（要有 `~/.allbot/allbot.json`），克隆本仓库后跑一键初始化。它会备份并改写 allbot.json 成大脑形态、建 dot 配置与练习夹、生成 keeper-start.json，最后给出六组件红绿（需要本机已有 Node 24+）：

```bat
node build\tools\setup.mjs --check   :: 先只读检查
node build\tools\setup.mjs           :: 全量装（幂等）
```

详细说明见 `build/dot-core/安装说明.md`（一键装失败时按手工路径逐项来）。装好之后怎么用（派活、审批、日报、常见卡住点）见 [真实使用指南](docs/真实使用指南.md)。
安装器与界面 exe 的源码在 `build/installer/`、`build/ui/`，推 `v*` tag 时 GitHub Actions 会自动编译并传到 Releases；本地也可按 `build/package/build-dist.ps1` 自行打包。

### 2. 配置模型

Charlie 支持任何 OpenAI 兼容接口：

| 服务商 | API 地址 | 模型名 |
|--------|---------|--------|
| DeepSeek | `https://api.deepseek.com/v1` | `deepseek-chat` |
| OpenAI | `https://api.openai.com/v1` | `gpt-4o-mini` |
| Moonshot | `https://api.moonshot.cn/v1` | `moonshot-v1-8k` |

配置写在 `~/.allbot/allbot.json`：

```json
{
  "models": {
    "providers": {
      "local": {
        "baseUrl": "https://api.deepseek.com/v1",
        "apiKey": "sk-your-key-here",
        "model": "deepseek-chat"
      }
    }
  }
}
```

### 3. 使用

安装后桌面会有快捷方式。双击打开界面，输入任务描述即可。

也可以通过桥 API（MCP 协议）派发任务，适合接入机器人/IM。

### 4. Agent 入口与诊断

给外部 AI Agent 的根级入口见 [SKILL.md](SKILL.md)。两条只读命令（不启停服务、不输出密钥，输出可直接贴聊天或 `--json` 给机器）：

```bash
node build/tools/charlie.mjs status            # 桥 8799、网关、模型三档、手机接入、语音
node build/tools/charlie.mjs doctor            # 分节诊断；有严重问题时退出码 1
node build/tools/charlie.mjs doctor --json     # 机器可读
```

**让我的 AI 安装**：把下面这段发给你的 AI（它支持 Skill 时会自动读 `SKILL.md`）：

> 帮我在本机安装/检查 Charlie：先读仓库根 `SKILL.md`，运行 `node build/tools/charlie.mjs doctor` 记录现状；再按 `README.md` 跑 `node build/tools/setup.mjs --check`（只读），缺什么告诉我，不要自行打印或改动 `~/.allbot/dot/bridge-token`、`allbot.json` 里的密钥；起服务用 `powershell -File build/tools/dot-up.ps1`，最后再跑一次 `doctor` 对比。

**问题反馈模板**（提交 Issue 时请附 `charlie doctor` 输出）：

```text
期望行为：
实际行为：
复现步骤：
请附 doctor 输出（node build/tools/charlie.mjs doctor，已脱敏）：
```

`doctor` 只做只读探测，输出里不含 token / API key / webhook / chatId；若某节读不到会明确写「读不到」或「跳过」，不会编数。

## 架构

```
Charlie
├── dot-core/          核心引擎（TypeScript）
│   ├── dispatch/      任务派发 + 工人循环
│   ├── plan/          任务契约 + 自动拆解
│   ├── hands/         文件/浏览器/桌面手
│   ├── ledger/        审计账本（SQLite）
│   └── bridge/        桥接层（HTTP + MCP）
├── tools/             运维工具（启动/看门狗/清扫）
└── ui/                桌面界面（C# WinForms）
```

**任务契约**（来自 [DesignAnything](https://arxiv.org/abs/2610.24771) 论文）：每个任务可以声明约束（contains/equal/regex/range/exists）和交付物清单，系统自动检查达成率、指导下一步。

## 开发

```bash
# 跑测试
cd build/dot-core
node --test --experimental-strip-types src/**/*.test.ts

# 启动服务
powershell -File build/tools/dot-up.ps1

# 构建分发包
powershell -File build/package/build-dist.ps1

# 编译安装器
powershell -File build/installer/compile-installer.ps1
```

## 系统要求

- Windows 10/11（64 位）
- Node.js 24+（账本用 `node:sqlite`；分发包自带便携版）
- .NET Framework 4.x（安装器用，Windows 自带）
- 一个 OpenAI 兼容的 LLM API

## 离线验收

离线门禁覆盖 S1–S27，不需要网络、模型 API Key、ds-bot、Windows-MCP、Playwright、真实 Chrome 或真 ZCode。要求 Node.js ≥24（账本用 `node:sqlite`）；测试只使用 `node:test`，不需要 `npm install`。

在仓库根目录依次运行：

```bash
node build/tools/run-tests.mjs
node build/tools/accept-phase1.mjs
node build/tools/accept-phase1.mjs --json | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const r=JSON.parse(s);const want=Array.from({length:27},(_,i)=>`S${i+1}`);console.log(JSON.stringify({ok:r.ok,passed:r.passed,skipped:r.skipped,failed:r.failed,count:r.checks.length,covers:want.every(id=>r.checks.some(c=>c.id===id))}))})'
```

JSON 契约为 `{ ok, passed, skipped, failed, checks: [{ id, name, ok, status, evidence, skipped?, platformNote? }] }`；`status` 为 `PASS / SKIP / FAIL`，SKIP 不计入 passed。非 Windows 上的 PowerShell/schtasks 专项由便携 keeper 契约执行器和共享 parity 测试覆盖，S1/S24 会保留平台说明；真 PowerShell 未运行会在报告中明确列为环境边界。真 ZCode 不存在时 S13 与 S23 标 `SKIP`，S14–S22 由 `build/tools/fixtures/zcode-fixture.mjs` 覆盖；fixture 通过不等于真机验证。

类型检查（只检查本期新增运行时与 ZCode 代码及其依赖）：

```bash
node build/tools/run-tests.mjs --tsc
```

冷启动双跑（三条命令各跑两轮，保存完整输出并比较 S 项状态）：

```bash
node build/tools/cold-start-rehearsal.mjs
```

也可使用 `build/dot-core/tsconfig.phase1.json` 只检查本期新增代码及其依赖。

## Agent 能力（移植自 ZCode 开源版）

2026-11-29 起陆续把 [zai-org/ZCode](https://github.com/zai-org/ZCode)（Apache-2.0）的
成熟 agent 能力移植进本机工人，全部按 Charlie 的零依赖架构与治理口径适配：

| 能力 | 模块 | 说明 |
|---|---|---|
| 上下文压缩 | `src/context/autocompact.ts` | auto compact（阈值=窗口−输出预留−buffer，九节结构化摘要）+ microcompact（清旧工具结果保最近 5 组）；估算器对中文校准（CJK 按 1 token） |
| 后台子代理 | `src/dispatch/background-agent.ts` | delegate 支持 `background`：立刻返回派出，终态作为系统通知注入父对话；停滞提醒（15 分钟首报、指数退避、等审批不算无进展）；`subagent_send`/`subagent_stop` 管理 |
| 只读探查代理 | 同上 | delegate 支持 `agent: "explore"`：工具面收窄 + 只读判档，专做检索分析 |
| 记忆提炼与整理 | `src/memory/llm-extract.ts` | 用模型提炼记忆（对照已有清单防重，NOTHING_TO_SAVE 哨兵），规则提取兜底；整理（dream 时机门槛 24h/10min，只合并完全重复） |
| 提示词分节 | `src/context/sections.ts` | 环境块（平台/Shell/cmd.exe 提醒/git 快照）+ 项目指示文件（AGENTS.md，声明优先于默认行为，8KB 截断） |
| 工具目录搜索 | `src/context/tool-search.ts` | 阈值门控（>30 个工具才启用 tool_search）；当前 ~10 个工具，休眠 |
| **注入防御** | `src/security/untrusted.ts` | 外部手（桌面/浏览器/微信/飞书/文件/exec）的结果包 `<untrusted-data>` 数据边界 + 系统级硬规则 + 注入话术侦测（`injection_suspected` 进哈希链账本）；后台子任务结论同样包边界；记忆按「背景数据」声明注入 |

移植产生的上下文事件（`context_compacted` / `context_microcompacted` /
`local_subagent_started` / `local_subagent_completed`）都进哈希链账本。

配套工具：`node build/tools/verify-all.mjs` 一键跑完全量验收（测试/类型/门禁）；
`node build/tools/reload-check.mjs` 只读体检「改了 dot-core 后网关是否还在跑旧代码」（退出码 1 要重启网关）；
`node build/tools/approval-watch.mjs [--overdue] [--json]` 只读巡检当前卡住的审批（等了多久、关联任务状态，`--overdue` 只看过期的，`--fail-if-pending` 有 pending 就退出码 1）；
`node build/tools/daily-report.mjs [--days N] [--json]` 出账本日报（真实使用阶段
的数据面，含注入侦测命中计数）。

渠道与开源：`build/tools/telegram-bridge.mjs` 是 Telegram 渠道适配器（消息 → 桥
/mcp → brain_task/brain_reply，允许名单安全默认）；`node build/tools/pack-governance.mjs`
把治理内核（六档闸门+哈希链账本+审批+快照）组装成可独立发布的包
（`dist/governance-kernel/`，含 README 与冒烟测试）。

## ZCode 工头

Charlie 的 agent 能力是内嵌的：本机工人自带模型循环、工具手、子任务派生与断点续跑；编码工头这一档内嵌 ZCode 引擎（`zcode.cjs`，单文件，裸 node 即可运行）——**不需要安装 ZCode 桌面软件**。

内嵌方式：把 `zcode.cjs` 放进 `build/runtime/zcode/zcode.cjs`（从 ZCode 安装目录 `resources/glm/zcode.cjs` 复制一份即可）。探测顺序：环境变量 `ZCODE_CJS`/`ZCODE_EXE` 显式指定 → 内嵌引擎 → 标准安装路径（`%LOCALAPPDATA%\Programs\ZCode`）。三处都没有时工头自动回落本机子工人，Charlie 其余功能不受影响。

注意：`zcode.cjs` 是 ZCode 的闭源 bundle，自用复制没有问题；对外分发 Charlie 安装包时需遵循其许可，安装器默认不打包这个文件。

`DelegationManager` 把编码里程碑连同目标、声明范围、`done_when`、token/时间预算和验收命令交给 ZCode；`ZCodeBridge` 的 loopback 钩子把 `PreToolUse`、`PermissionRequest`、`PostToolUse` 与 MCP 调用送回 dot-core，由同一个六档闸门、同一张 `steps/approvals/events` 表和同一条哈希链判定与记账。

- 固定 `--mode guarded`、`--output-format stream-json`；危险且不受控的直接网络/桌面工具通过 `--disallowed-tools` 移除。
- 每次运行使用临时 `HOME`/`USERPROFILE`，只只读复制 `~/.zcode/v2` 的必要凭据；不写 `~/.zcode`、`~/.dsh`、`~/.allbot`。
- 第 4 档走现有审批；90 秒内无人应答则任务停在 `awaiting_approval`，批准后从同一 epoch 续跑。第 5 档交人，第 6 档直接拒绝。
- `--resume <sessionId>` 续跑同一里程碑；已成功步骤按 `subject_key` 防重做，usage 用确定性 ID 防重复计费。
- ZCode 不可用或 guarded 进程未起来时，同一委派接口回落到进程内 `local_subagent`；两条路径的最终步骤与里程碑结构一致。
- `charlie_desktop`、`charlie_browser`、`charlie_ledger_query` 通过 MCP 暴露给 ZCode，仍然过闸门、拿锁、记账。

真 ZCode 探测可用 `ZCODE_CJS`、`ZCODE_EXE`、`ZCODE_NODE` 指定；没有二进制时无需任何额外配置。进程与端口由 `stack-ctl.mjs` 统一管理，详见 `docs/运行拓扑与启动顺序.md`。

### 接入 ZCode / 其他 MCP 客户端

桥（8799）暴露了 `POST /mcp`（streamable-http），五个工具 `brain_task / brain_status / brain_answer / brain_cancel / brain_reply`。ZCode 0.18.3 原生支持 `mcp.servers.<name>` 下的 HTTP 服务器配置，不需要本地转接。

**可直接复制的配置片段**——放到 `~/.zcode/cli/config.json` 或工作区 `.zcode/config.json` 的顶层 `mcp.servers` 下（**必须放 `mcp.servers`，不能放顶层 `mcpServers`**，写顶层会被 ZCode 静默丢弃——实测 `serverNames` 里没有 Charlie；改成 `mcp.servers` 后 7 个变 8 个）：

```json
{
  "mcp": {
    "servers": {
      "charlie": {
        "type": "http",
        "url": "http://127.0.0.1:8799/mcp",
        "headers": {
          "Authorization": "Bearer <把 ~/.allbot/dot/bridge-token 的内容原样粘贴在这里>"
        }
      }
    }
  }
}
```

**注意**：
- `headers` 的两种写法 ZCode 都认：上面用对象 `{name: value}`（user config passthrough，`xio` schema 的 `passthrough` 放它过去）；也可以写成 `[{name, value}]` 数组（运行时 `Jhe` schema 严格形状）。上面那个对象形状**能通过 ZCode 0.18.3 的 schema 校验**（已用 `buildZCodeRunConfig` 的 `headers: Record<string,string>` 实测跑通）。
- token 就是 `~/.allbot/dot/bridge-token` 的内容。**泄露这个文件等于交出桥的控制权**——桥是单用户工具，没有二次鉴权。
- 接入后要能看到真账本数据（`brain_task` 派发、`brain_status` 查任务），ZCode 的模式必须是 **`yolo`** 或 **`auto`**；`plan` / `build` / `guarded` 模式会被 ZCode 自己的权限闸门拦下（本轮实测：plan 和 build 都被拒，yolo 正常返回真账本数据）。
- 桥默认只监听 127.0.0.1；要跨机器接入时需 `--host 0.0.0.0` 启动，同时加防火墙规则，**只允许带正确 token 的请求**。

详细的路径陷阱、schema 约束、排查步骤见 `docs/MCP-接入-ZCode.md`。

## 参与开发与安全

- [CONTRIBUTING.md](CONTRIBUTING.md) —— 开发环境、测试命令、提交流程
- [CHANGELOG.md](CHANGELOG.md) —— 版本变化记录
- [SECURITY.md](SECURITY.md) —— 漏洞报告方式与安全边界
- [docs/INDEX.md](docs/INDEX.md) —— 设计与实测文档索引
- [docs/ios-adaptation.md](docs/ios-adaptation.md) —— iPhone 安装 PWA、快捷指令配方与能力边界

## License

[MIT](LICENSE)
