# 验收：Agent2API 集成进言出 APK（2026-12-16）

## 结论

已完成。言出 0.1.2 内置「Agent2API」模型服务商预设，默认指向公网 `https://relay.example.com/agent2api/v1`；公网只转发 `/v1/*`，管理面板和 `/api/*` 不暴露；Agent2API 新建了专用受限 Key（只允许 4 个模型、并发上限 4）。模拟器（Android 16）上实测：选 Agent2API 预设、填 Key、测试并保存成功，列出 4 个模型，切主模型后聊天由 `deepseek-v4.1-flash` 回复「好」。APK 已上传自建更新源。

## 改动清单

### 言出 APK（`allbot-src/mobile`，未提交）

- `app/.../settings/ProviderPresets.kt`：在 DeepSeek 后面新增 `Agent2API` 预设（`OpenAiCompat`，`https://relay.example.com/agent2api/v1`，能力初值沿用 `caps()`，`familyTokens=["deepseek"]`）。
- `app/.../settings/ProviderPresetsTest.kt`：新增预设断言（地址、接口、能力、Key 必填、按地址/主机识别）。
- `app/build.gradle.kts`：`versionCode=3`、`versionName=0.1.2`。
- `README.md`、`docs/readme/README.zh-CN.md`：由 `./gradlew :core:updateReadme` 重新生成服务商预设清单。
- APK：`C:\mika-copy\app\build\outputs\apk\debug\app-debug.apk`（105,770,918 字节，SHA-256 `9842ecf7fe7f4d5c8d100bdecfe7574f200e7555ea8268aca3c1533e6182de4e`，versionName 0.1.2 / versionCode 3）。

### 公网入口

- `build/tools/tunnel-keepalive.ps1`：SSH 隧道增加 `123:18800 -> 本机 127.0.0.1:3065`，原有 `18799 -> 8799` 保留；探活改为检查 123 上两个端口都在监听。
- sx123 Caddy（备份 `/etc/caddy/Caddyfile.bak-20261216-agent2api`）：`handle_path /agent2api/*` 只允许 `/v1/*`，只允许 GET/POST/OPTIONS，反代 `127.0.0.1:18800`，流式不缓冲，加 HSTS/nosniff、去掉 Server 头。
- 隧道重建后 123 上 `127.0.0.1:18799` 与 `127.0.0.1:18800` 均在监听；`/dot/health` 仍 200。

### Agent2API 专用 Key

- 新建 `yanku-mobile`（id `k1a27f58fc3e4`，掩码 `sk-a2a...95e6`）：
  - `allowedModels`: `deepseek-v4.1-flash`、`minimax-m4`、`agnes-2.5-flash`、`agnes-3.0-flash`
  - `maxConcurrent`: 4
- 明文只临时放在 `C:\tmp\agent2api-mika-key.txt` 供本地测试，测试后已删除；源码和 APK 里均无该 Key（`grep` 0 命中、APK `classes.dex` 0 命中），未写入聊天和仓库。用户从 Agent2API 面板「网关 Key」页复制同名 Key 填进手机。

## 公网验证读数

| 检查 | 结果 |
| --- | --- |
| `GET /agent2api/v1/models` 带专用 Key | 200，只返回 4 个白名单模型 |
| `GET /agent2api/v1/models` 不带 Key | 200，返回 6 个模型（Agent2API 设计如此，只读） |
| `POST /agent2api/v1/chat/completions` 不带 Key | 401 |
| `POST /agent2api/v1/chat/completions` 带 Key + `get_time` 工具 | 200，`tool_calls=[get_time]`，311 total tokens |
| `POST /agent2api/v1/chat/completions` 带 Key + `stream=true` | 200，收到 SSE 数据行和 `[DONE]` |
| `/agent2api/api/keys`、`/agent2api/` | 404 |
| 路径穿越 `/agent2api/v1/%2e%2e/api/keys` 等 4 种 | 全部 404 |
| `POST /agent2api/v1/models` | 405 |
| `https://relay.example.com/mika/update.json` | 200，version 0.1.2，apk_size 105770918，apk_sha256 `sha256:9842ecf7…de4e` 与本地一致 |
| `HEAD https://relay.example.com/mika/mika-0.1.2.apk` | 200，Content-Length 105770918 |
| `https://relay.example.com/dot/health` | 200 |

## 测试读数

| 检查 | 结果 |
| --- | --- |
| `:app:testDebugUnitTest --tests '*ProviderPresetsTest*' --tests '*ModelOptionsTest*' --tests '*ModelsCopyTest*'` | 通过 |
| `:app:testDebugUnitTest --tests '*ProviderPresetsTest*' --tests '*ModelSetupViewModelTest*' --tests '*ReadmePresetsTest*'` | 通过（调整预设顺序后） |
| `:core:test --tests '*ReadmeSectionsTest*'`（经 core 定向/全量） | 通过；core 全量 2941 条中 36 条失败均为 Windows 本机环境类（sandbox 符号链接/`/bin/sh`/文件权限），与本次改动无关 |
| `:app:assembleDebug --offline` | 成功 |
| `aapt2 dump badging` | `com.suoshou.yide` versionCode 3 / versionName 0.1.2 |
| app 全量单元测试 | 1549 条中 74 条失败，均为 Windows 本机环境类（sandbox/符号链接/`/bin/sh`/WebDownloads 等）；与本次改动相关的 ProviderPresetsTest、ModelSetupViewModelTest、ReadmePresetsTest 均通过 |

## 模拟器端到端（Android 16，AVD `mika_test36`）

1. 安装 0.1.2 APK，启动言出。
2. 设置 › 模型 › 添加服务商：预设胶囊里选中 Agent2API（黑色选中态）。
3. 在 API Key 栏填入专用 Key（界面显示为掩码，未打印到日志）。
4. 点「测试并保存」：返回服务商列表，出现 `Agent2API · 已连接 · 4 个模型`。
5. 打开 Agent2API 详情：接口 OpenAI 兼容、地址 `relay.example.com/agent2api/v1`、Key 已保存，列出 4 个模型（`deepseek-v4.1-flash`、`minimax-m4`、`agnes-2.5-flash` 等，带看图/推理标记）。
6. 点 `deepseek-v4.1-flash` → 用作主模型：探测工具调用通过，模型标上「主模型」「轻量模型」。
7. 新对话发送「只回答一个字：好」：回复「好」。
8. 审查修订后重建最终 APK（能力初值改回 `caps()`、更新注释）再安装：旧配置保留，重发「只回答一个字：好」仍回复「好」。
9. 公网 `update.json` 与 `mika-0.1.2.apk` 的 size/SHA-256 已与最终 APK 核对一致。

## 两轴审查

按 Matt Pocock 的 `code-review` 两轴做法，用两个并行子代理分别审 Standards 和 Spec（只审本次 5 个改动文件）。

### Standards 轴

- 硬违规 0；无新增依赖、无密钥写入源码/APK。
- 判断项及处理：
  1. `familyTokens` 原注释写「托管多家模型的不给」，Agent2API 是多模型网关却给了 `deepseek`：已改注释，明确网关可声明优先模型族。
  2. 预设能力初值原来写死 `vision=true / contextTokens=131072`，与「多模型网关按模型定」的约定冲突：已改回 `caps()`，看图由模型列表 `input_modalities` 逐模型覆盖，上下文保守用 64K。
  3. 预设注释里的「给言出建的那把」是个人配置细节：已改为「创建的那把」。
  4. `forHost` 按主机名识别，`relay.example.com` 同时承载 `/dot` 与更新源：判断项，保留现状（自定义地址填成同主机其他路径时会提示切换 Agent2API 预设，不拦着）。
  5. `app/build.gradle.kts` diff 显示 `0.1.0 → 0.1.2`：因为 0.1.1 的版本号改动在本次之前就未提交；本次实际只做 `0.1.1 → 0.1.2`（versionCode 2 → 3）。
- 基线异味：新增测试里重复了既有全量测试已覆盖的断言，已精简；多模型网关标记未抽字段，接受为单预设的注释约定。

### Spec 轴

- 要求均已实现：`OpenAiCompat`、公网地址、Key 必填、地址不可改、排在 DeepSeek 后第二位、默认第一预设未变。
- 规格里的「README 预设清单同步」由既有的 `ReadmePresetsTest` + `ReadmeSectionsTest` 覆盖，不是新增测试；README 两处是用 `./gradlew :core:updateReadme` 生成，不是手改。
- `familyTokens` 与既有注释冲突已按上条修订。
- 无范围蔓延；`forHost` 主机级匹配为已知判断项。

修订后重跑 `ProviderPresetsTest`、`ModelSetupViewModelTest` 通过，重建 APK 并重新上传核对。

## 未验证项

1. 真机（小米 HyperOS）安装 0.1.2 并用自己的移动网络访问公网 Agent2API；模拟器走的是宿主机网络。
2. 真机在 Agent2API 面板复制 `yanku-mobile` Key 并粘贴的步骤由用户完成（聊天里不展示 Key）。
3. 从 0.1.1 在 App 内点「检查更新」升级到 0.1.2 的界面流程未在模拟器实点；公网清单和 APK 已用 curl 核对。
4. Agent2API 重启或隧道断开后的自动恢复由 keepalive 脚本逻辑覆盖，未做断网演练。
