# herdr-core 与 alma-relay 评估（2026-12-08）

结论：**herdr-core 有一条值得抄的机制，alma-relay 不建议用。** 都不集成。

查证方式：GitHub API 读 README、AGENTS.md、`crates/herdr-core/src/SKILL.md`、`README.zh-CN.md`。
`raw.githubusercontent.com` 本机不通，走 `api.github.com` 的 `Accept: application/vnd.github.raw`。

---

## 一、事实

| 项目 | star | 许可 | 语言 | 建仓 | 最后推 | 仓库大小 |
|---|---|---|---|---|---|---|
| `yetone/herdr-core` | 2 | Apache-2.0 | 无（Rust，仓库未标语言） | 2026-11-01 | 2026-11-01 22:07 | 681 KB |
| `yetone/alma-relay` | 625 | MIT | JavaScript | 2026-10-31 | 2026-12-07 22:55 | 209 KB |

herdr-core 建仓一个月、只推过 35 分钟、2 个 star、0 issue。**它是一次性提交的项目，不是持续维护的。**
维护者署名 `Can (ogulcancelik)`，AGENTS.md 写着「Can approves」才能合。

Alma 主程序闭源，只有 `alma-releases`（758 star，无许可）放下载包。

## 二、herdr-core 是什么

`hc` 是给 coding agent 用的终端运行时。它跑程序，程序在你离开后还活着；你能随时 attach 接管。

它自己画界面（`Core draws nothing`），只从 shell、agent 或你自己的 app 里调。

### 值得抄的一条：状态由程序自己报，不靠猜

> Status comes from the program's OSC 7501 reports: `idle`, `working`, `done`, `blocked`, `error`;
> plain programs report none. **Do not guess status from screen text.**

AGENTS.md 里把这条写成硬规则，还专门防它被「好心」改回去：

> Status comes only from OSC 7501. No screen detection, no agent registry,
> no vendor-specific logic. **This is the one most likely to be helpfully
> added; don't.**

这条对 charlie 有用。charlie 现在判「工人是不是在做事」靠的是账本里的步骤、模型自述、打转检测这些旁证。
herdr 的做法是让被运行的程序通过 OSC 7501 转义序列主动上报自己是 idle / working / done / blocked / error，运行时只记录，不推断。

配套的三条约定：
- 「Every action reports what was observed, never what was assumed.」每个动作报的是观察到的，不是假设的。
- `blocked` 的定义是「需要人（权限或提问）」，这时候 `send` 默认拒绝，要 `--force` 才能发，而且明确说「don't use it to bypass a permission decision」。
- 状态未知就是未知：「A program that does not report status has none.」

### 其他机制（charlie 已有或不需要）

| herdr 机制 | charlie 现状 |
|---|---|
| `hc wait --children all/any` 等子任务不阻塞 | charlie 的 delegate 子任务是阻塞的（记忆已记「delegate 真机派子任务已验但阻塞非并行」）。这条有参考价值，但改造面大。 |
| `hc run --bg` 慢命令丢后台 | charlie 有后台队列 `background-queue.ts` 和 `background-agent.ts` |
| 模板（`hc templates`）给 agent 预置角色 | charlie 有 skills 和 dispatch profile |
| `hc machine add` / `--on box` 远程执行 | charlie 没有。但记忆里 sx123 服务器 11-23 重装后数据取不回、fleet 未重建，远程这条路现在没有目标机器。 |
| `hc --skill` 把手册一次性喂给 agent | charlie 的 ZCode 接入是 MCP，性质不同 |
| `hc keep` 程序丢了起新 shell，**绝不重跑任务** | 这个口径值得记：恢复时不重跑，只给一个新 shell。 |
| 单文件 32 KB 软上限、48 KB 硬上限（读工具在 50 KB 处会停） | charlie 没有这类约束，但这是它自己的工程纪律，不是能力 |

### 它的工程纪律（可作参考，不是能力）

- TDD：「A test first for every required documented behavior. One good test per behavior, not five checking the same thing.」
- 「A few end-to-end tests with real PTYs beat many mocks.」
- 「Deciding code stays separate from IO, so it tests without processes.」
- 「No abstraction before a second real caller, no config for things nobody asked to configure.」
- 「Lean, KISS, always. Fewer lines, fewer files, fewer dependencies.」
- 平台差异只在真不一样的地方分支，收在 `platform/` 里，共享代码里没有 `#[cfg]`。
- 文档行为改了要维护者同意：「Do not change documented behavior silently.」

## 三、alma-relay 是什么

Alma 远程访问的自架中继。桌面 Alma 主动连中继（WSS），手机把请求发给中继，中继转给桌面端。

- HTTP、SSE 流式响应、WebSocket 都转发。
- 默认端到端加密，中继只能看到密文。
- 不写磁盘，碰不到连接码。
- 部署：Cloudflare Workers（免费）或 Docker + Caddy 自动签证书。
- 授权：默认不设密钥时任何人都能开隧道，但连不到你的电脑（要 256 位连接码）；`RELAY_REGISTRATION_KEY` 共享密钥；`RELAY_TOKEN_SECRET` 按人签 HS256 JWT。
- 推送：iOS 要 APNs、Android 要 FCM，**自建中继没法给官方 iOS App 发通知**（Apple 只认签名的开发者团队密钥）。

### 为什么不建议用

1. **它是 Alma 的配套件，绑死 Alma 协议。** 桌面端必须主动连它、说它的协议版本（`RELAY_PROTOCOL` 1/2/3）。charlie 的桥是 8799 本地 HTTP + 桥 token，两套东西接不上。
2. **charlie 已经解决了同一个问题。** 桥 8799 已有双层 token、`/bridge/*` 转发网关、界面 exe 读账本；手机端走桥。要做成手机远程访问，缺的是手机端入口，不是中继。
3. **推送这条路自建走不通。** 官方 iOS App 收不到自建中继的推送。charlie 的飞书/微信推送已经是现成通道。
4. **引入一个 625 star 的第三方服务进用户网络路径。** 用户的铁律是费用、权限、发布、破坏性操作要先问；让流量绕经一个外部服务属于这一类。

## 四、建议

1. **不集成 herdr-core，不集成 alma-relay。** herdr-core 建仓一个月只推过 35 分钟，2 star，不是能依赖的底座。
2. **抄一条口径：状态由程序自己报，不靠猜。** 写进 charlie 的施工记录，作为以后判「工人是不是在做事」的备选方案。现在先不动代码。
3. **抄一条恢复口径：`hc keep` 程序丢了起新 shell，绝不重跑任务。** charlie 的恢复协议（`recovery_report`）值得对照一遍是不是也守住了这条。
4. **不追 herdr 的远程执行。** sx123 那边没有可用目标机器，等有真需求再说。

## 五、没查的

- herdr-core 的实际代码（只有 681 KB，含 vendor 和 submodule，没读 `crates/` 源码）
- `hc` 在 Windows 上的实际表现（README 说 Windows 要 PATH 里有 `sh`，比如 Git for Windows）
- alma-relay 的 `docs/PROTOCOL.md`
- Alma 主程序的能力细节（闭源，只有官网文档）
