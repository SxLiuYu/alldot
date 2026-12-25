---
name: charlie
description: 本机个人 AI 助手 charlie 的只读诊断与接入入口。用 status / doctor 检查桥 8799、网关、模型三档、keeper、配置与账本，排查部署与接入问题。
---

# Charlie Agent 入口

Charlie 是跑在本机 Windows 上的个人 AI 助手：大脑 `dot-core`（TypeScript）由 18789 网关加载，桥服务监听 `127.0.0.1:8799`，SQLite 账本记录任务/步骤/审批，桌面手负责文件、浏览器、桌面操作。

本 Skill 只提供**只读诊断**入口，供外部 Agent 检查环境与排障。所有命令只连本机 127.0.0.1，不启停服务、不写文件、不调用有副作用接口，输出经脱敏（不打印 token、API key、webhook、chatId、请求体）。

## 能做什么 / 不能做什么

**能**：
- 查大脑桥、网关、模型池、MCP 手端口是否在线，以及监听 PID
- 查 keeper 计划任务、配置文件与 token 文件存在性（不输出内容）
- 查手机/语音/远程接入模式、模型三档、账本最近失败任务
- 给出可复制的纯文本诊断，或 `--json` 给机器解析

**不能**（本 CLI 未实现，别猜命令）：
- `start` / `stop` / `restart` / `task` / `reply` / `pair` / `limb`
- 扫码配对、派发任务、审批、改配置、读取 token 或密钥内容

## 命令与期望输出

```sh
node build/tools/charlie.mjs status [--json] [--timeout-ms 3000]
node build/tools/charlie.mjs doctor [--json] [--timeout-ms 3000]
node build/tools/charlie.mjs help
```

`status`：精简输出「桥 8799 在线/不可达」「网关 18789 PID 与大脑在线状态」「模型三档 cheap/balanced/strong」「手机接入模式与开放任务/待批数」「语音 tts/asr/key_present」。

`doctor`：按 7 节输出：
1. 运行环境（Node / OS 版本）
2. 端口与进程（8799 / 18789 / 3065 / 8000 / 8931 / 8932 / 8933 / 8797 的 LISTENING PID）与 `/health` 摘要
3. keeper 与计划任务（`dot-keeper`、`dot-daily-report`、`dot-weekly-brief`、`keeper-start.json` 待填项数）
4. 配置与 token 文件存在性（只列存在/缺失，不输出值）
5. 手机 / 语音 / 远程接入摘要（access.mode、语音、配置开关、模型档位）
6. 可选依赖与桥体检项（local-voice.py、内嵌 zcode.cjs、email.json；桥 `/api/doctor` 各项绿/黄/红）
7. 最近失败任务（账本只读，最多 5 条；打不开账本则说明跳过）

退出码：`0` 无严重问题；`1` 桥不可达或存在严重问题（doctor 约定）；`2` 参数错误。JSON 输出顶层含 `ok`、`severe`、`warnings` 与各节对象。

## 常见错误

| 现象 | 排查 |
|---|---|
| 桥 8799 不可达 | 确认服务在跑；按 `README.md` 用 `powershell -File build/tools/dot-up.ps1` 起服务（本 CLI 不代劳） |
| `桥 token 未配置` | `~/.allbot/dot/bridge-token` 缺失；找用户补，不要自己生成或打印 |
| `config_error` 非空 | 桥读 `~/.allbot/dot/config.json` 失败，按错误文本核对该文件 |
| `dot-core` 心跳旧 / `needsReload` | 改过源码后网关仍跑旧代码，跑 `node build/tools/reload-check.mjs` 确认 |
| 手机接入 `loopback` | `config.json` 的 `mobile_access.mode` 为 `loopback`，手机连不上；改配置需用户确认 |
| 模型三档全指向同一模型 / `invalid_tiers` 非空 | 看 `docs/真实使用指南.md` 与 `GET /bridge/v2/models` |
| 计划任务未注册 | `build/tools/keeper-install.ps1`（要管理员，默认 dry-run） |
| Node < 24 | 账本用 `node:sqlite`，需 Node 24+；发布包自带便携 Node |

## MCP / 桥入口

桥 `127.0.0.1:8799` 暴露 `POST /mcp`（streamable-http），工具：`brain_task / brain_status / brain_answer / brain_cancel / brain_reply`。只读探测可用 `GET /health`、`GET /api/doctor`、`GET /bridge/v2/models`、`GET /bridge/v2/health`（需 `x-dot-bridge-token`，token 从 `~/.allbot/dot/bridge-token` 读，绝不回显）。

ZCode 等 MCP 客户端配置方法与 schema 陷阱见 `docs/MCP-接入-ZCode.md`，配置片段在 `README.md`「接入 ZCode / 其他 MCP 客户端」一节。桥默认只绑 127.0.0.1，跨机接入需用户明确授权并配防火墙。

## 安装提示词（让我的 AI 安装）

> 帮我在本机安装/检查 Charlie：先读仓库根 `SKILL.md`，运行 `node build/tools/charlie.mjs doctor` 记录现状；再按 `README.md` 跑 `node build/tools/setup.mjs --check`（只读），缺什么告诉我，不要自行打印或改动 `~/.allbot/dot/bridge-token`、`allbot.json` 里的密钥；起服务用 `powershell -File build/tools/dot-up.ps1`，最后再跑一次 `doctor` 对比。

前置：Windows 10/11 x64、Node 24+、本机已装 allbot 本体（`~/.allbot/allbot.json`）、一个 OpenAI 兼容 LLM API。详细安装路径见 `README.md` 与 `build/dot-core/安装说明.md`。

## 问题反馈模板

提交问题时请附 `node build/tools/charlie.mjs doctor` 输出（纯文本或 `--json`），并说明期望行为与实际行为；输出已脱敏，可直接粘贴。
