# 方案：把 Agent2API 集成进言出 APK（2026-12-16）

## 结论

把电脑上的 Agent2API 作为言出的内置模型服务商接进来：言出增加「Agent2API」预设，接口类型 OpenAI 兼容，默认地址走公网 `https://relay.example.com/agent2api/v1`（只转发 `/v1/*`，不暴露管理面板）；Agent2API 侧新建一把只允许言出所需模型的专用网关 Key。手机装上新版后，在「配置模型 / 设置 › 模型 › 添加服务商」里点 Agent2API、填一次 Key、测试并保存，就会自动选主模型。Key 不写进 APK 源码、不打印、不提交。

## 一、评估

### Agent2API 是什么

- 本机运行 `D:\APP\Agent2API\agent2api.exe`（v3.6.10），监听 `127.0.0.1:3065`，OpenAI 兼容接口在 `/v1`，当前可用模型 6 个（`deepseek-v4.1-flash`、`minimax-m4`、`sensenova-6-9-flash`、`flash`、`agnes-2.5-flash`、`agnes-3.0-flash`）。
- 鉴权：`/v1/chat/completions` 等模型调用必须带网关 Key（`Authorization: Bearer sk-a2a…`）；`/v1/models` 不带 Key 也能读，带 Key 时按 Key 的模型白名单过滤。
- 实测：用 charlie 现有的本机 Key 调 `deepseek-v4.1-flash` 带 `get_time` 工具，返回 `tool_calls=[get_time]`，说明工具调用可用（0.01 credits）。
- 许可：Agent2API 是 AGPL-3.0。本次只通过 HTTP 接口调用，不复制它的源码进言出（言出是 Apache-2.0），没有许可污染。
- 它的 Android APK / `/m` 是管理面板客户端，不是模型服务；手机端要跑模型只能调电脑或服务器上的网关。

### 言出侧现状

- 已有完整的模型服务商体系：`ProviderPresets` 预设、`ProviderStore` 加密存 Key、`ModelCatalog` 列模型、`ProviderStore.probe` 试调用（要求模型会调用工具）。
- 已有自定义服务商能接 OpenAI 兼容接口，但需要用户自己选「自定义」、填地址和模型名，不算集成。
- 手机访问不到电脑的 `127.0.0.1:3065`；需要公网入口或局域网地址。公网入口已有 `relay.example.com`（Caddy + PC SSH 反向隧道），可以复用。
- 已有自建更新源 `https://relay.example.com/mika/`，新版 APK 可以走同一套主动更新。

### 关键约束

1. 不把网关 Key 打进公开分发的 APK，避免被下载 APK 的人提取后消耗额度。
2. 不把 Agent2API 的管理接口 `/api/*`、`/m`、`/` 暴露到公网，只暴露 `/v1/*`。
3. 公网入口必须带网关 Key 才能调模型；Key 按模型白名单收窄，并设并发上限。
4. 不改动 charlie 现有 `~/.allbot/allbot.json` 的本机 Key，新 Key 独立可撤销。

## 二、实现方案

### 1. 言出 APK

- `ProviderPresets` 增加「Agent2API」预设：`OpenAiCompat`、默认 `https://relay.example.com/agent2api/v1`、能力初值沿用 `caps()`（工具调用开、上下文 64K；看图按模型列表的 `input_modalities` 逐模型覆盖）、`familyTokens=["deepseek"]`（让 `deepseek-v4.1-flash` 优先被试调用）。地址固定为公网入口，Key 必填；需要局域网或 USB 转发地址时用「自定义」。
- 预设排在 DeepSeek 后面第二位，配置模型时一眼能看到；不改变默认第一预设（避免影响既有测试与默认表单）。
- 单元测试覆盖：预设地址/接口/能力、Key 必填、按地址和主机识别预设、README 预设清单同步。
- 版本号 0.1.1 → 0.1.2（versionCode 3），重新构建并上传到自建更新源。

### 2. 公网入口

- PC 侧 `build/tools/tunnel-keepalive.ps1` 的 SSH 隧道增加一条反向转发：`123:18800 -> 本机 127.0.0.1:3065`（原有 `18799 -> 8799` 保留）。探活改为在 123 上检查两个本地端口是否都在监听。
- sx123 的 Caddy 增加 `handle_path /agent2api/*`：
  - 只允许 `/v1/*`（剥掉 `/agent2api` 后判断），其他路径 404；
  - 只允许 GET/POST/OPTIONS，其他 405；
  - 反向代理到 `127.0.0.1:18800`，流式不缓冲；
  - 加 HSTS / nosniff，去掉 Server 头。
- 备份 Caddyfile，`caddy validate` 后 reload；验证 `/agent2api/v1/models` 200、`/agent2api/api/keys` 404。

### 3. Agent2API 专用 Key

- 用现有本机 Key 调 `POST http://127.0.0.1:3065/api/keys` 新建 `yanku-mobile`：
  - `allowedModels`: `deepseek-v4.1-flash`、`minimax-m4`、`agnes-2.5-flash`、`agnes-3.0-flash`
  - `maxConcurrent`: 4
- 明文只写入临时文件 `C:\tmp\agent2api-mika-key.txt` 供本地测试，不写日志、不进仓库、不在聊天里打印；用户从 Agent2API 面板「网关 Key」页复制同名 Key 填进手机。
- 验证：带新 Key 拉 `/v1/models` 只返回白名单模型；带新 Key 调 `/v1/chat/completions` 工具调用成功；不带 Key 返回 401。

## 三、落地方案

1. 先跑言出定向测试与构建，生成 0.1.2 APK。
2. 创建专用 Key 并验证。
3. 更新隧道脚本并重建隧道，验证 123 上 18799/18800 都在监听。
4. 更新 Caddy 配置并 reload，验证公网 `/agent2api/v1/*` 可达、管理路径不可达。
5. 用模拟器安装 0.1.2 APK，走真实 UI 配置 Agent2API、测试保存、发一条聊天并确认模型回复；确认模型列表中只有白名单模型。
6. 上传 0.1.2 APK 与 `update.json` 到 `https://relay.example.com/mika/`，核对大小与 SHA-256。

回滚：

- 言出侧删掉 Agent2API 预设即可恢复旧界面；已配好的服务商是普通 OpenAI 兼容服务商，不受影响。
- 公网侧删除 Caddy `/agent2api/*` 段并 reload，删掉隧道里的 18800 转发。
- Agent2API 面板停用或删除 `yanku-mobile` Key 立即失效。

## 四、两轴审查

按 `code-review` 两轴用并行子代理审本次 5 个改动文件，详见验收文档。

- Standards：硬违规 0。已修 3 项判断项：`familyTokens` 注释例外、预设能力初值改回 `caps()`（看图按模型列表）、注释去掉个人配置细节。保留 2 项判断项：`forHost` 按主机名匹配会覆盖 relay 同主机其他路径；`app/build.gradle.kts` 的 diff 从 0.1.0 起算是因为 0.1.1 版本号改动在本次之前未提交。
- Spec：要求均已实现，无范围蔓延；README 由 `./gradlew :core:updateReadme` 生成，清单同步由既有 `ReadmePresetsTest` / `ReadmeSectionsTest` 覆盖。
- 修订后重跑 `ProviderPresetsTest`、`ModelSetupViewModelTest` 通过，重建 APK 并重新上传。

## 五、未验证项

- 真机（小米 HyperOS）安装 0.1.2 并用手机网络调公网 Agent2API（模拟器只代表 Android 16 环境）。
- Agent2API 面板侧手动复制 Key 的步骤由用户完成；本次不在聊天里展示 Key。
