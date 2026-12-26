# Charlie 原生桌面界面（Rust + egui）

用 Rust 重写的 Charlie 桌面界面，替换原来的 WinForms + WebView2 + `page.html`。不启动浏览器内核，不依赖 Node 运行时。

## 构建与运行

```powershell
cd build/ui-rust
cargo build --release     # 首次需要联网拉 crates（可配 HTTPS_PROXY=http://127.0.0.1:7890）
cargo test                # 24 个单测
.\target\release\charlie.exe
.\target\release\charlie.exe --selftest   # 不开窗口，检查账本/网关/桥，PASS/FAIL，全过退出码 0
```

产物：`build/ui-rust/target/release/charlie.exe`（release，约 17 MB，版本 0.3.0）。

## 数据怎么来

- **只读账本**：`~/.allbot/dot/ledger/dot.db`（SQLite，只读 + WAL）。可用 `CHARLIE_DIR`、`CHARLIE_LEDGER` 覆盖。
- **写操作**：本机网关 `http://127.0.0.1:18789/dot/bridge/v2/*`，带 `authorization: Bearer <gatewayToken>` 与 `x-dot-bridge-token`。
- **语音/唤醒**：本机桥 `http://127.0.0.1:8799`（`/api/voice/status`、`/api/voice/speech`、`/api/voice/transcript`、`/api/voice/wake/*`）。
- **语音输入**：winmm `waveIn*` 录 16kHz/单声道/16bit WAV（最长 30 秒），先过能量门（整段 RMS ≥ -40 dBFS 才上传，底噪/静音直接提示「没听到有效语音」不上传），再 POST 到桥 `/api/voice/transcript`（`Content-Type: audio/wav` + `x-voice-filename` + `x-dot-bridge-token`，与 `xiaozhi_limb.py` 同一接口），识别文本填进输入框。全局单飞（同一时刻只允许一个录音/转写请求）；转写 15 秒超时（到点提示「转写超时」并释放单飞，迟到结果按 request id 丢弃，后端 120 秒读超时只作兜底）；录音/识别中按 `Esc` 取消；识别期间输入框被编辑过（draft generation 变化）则不覆盖用户文本，只 toast 提示识别结果。临时 WAV 只落系统 temp 目录，转写后立即删除，启动时和之后每小时清理超过 24 小时的残留 `charlie-voice-*.wav`。离线 fixtures 与 L1 脚本在 `build/tools/voice-e2e/` 和 `build/tools/voice-e2e.mjs`（`node build/tools/voice-e2e.mjs`，只调本机转写接口，不建任务、不发送）。
- **令牌读取**：`~/.allbot/allbot.json` 的 `gateway.auth.token`、`~/.allbot/dot/bridge-token`；只在内存中使用，不打印、不落盘。
- **本窗口状态**：`%LOCALAPPDATA%\charlie\state\prefs.json`、`notices.json`（可用 `CHARLIE_UI_STATE` 覆盖目录）。

## 界面结构（单入口）

- 顶部窄条：Charlie 标志、账本/网关/语音状态点、在跑与今日花费、刷新、通知、设置。
- 中间一条对话流：所有任务都在同一对话框里，按时间正序排列；用户消息在右（蓝底气泡），Charlie 回复在左（深色气泡，状态胶囊 + 结论/进展 + 详情/朗读/叫停/有用没用）。默认显示最近 30 条任务，顶部有「载入更早的 30 条」按钮。
- 审批卡直接插在对话流里（等你批准 + 同意/拒绝）；旧通知仍记在通知页，角标显示未读数。
- 长期目标收成对话流顶部一条可展开的管理条：新建目标、进度、里程碑勾选、简报。
- 底部一个输入框 + 发送按钮；急停、说话（录音输入）、选项（工作区/认真度/自动朗读）收在输入框下方一行；工作区留空时从话里认出文件夹会先弹确认条。
- 右侧抽屉面板（点「设置」打开）：设置 / 审批 / 通知 / 体检 / 记忆 / 权限 六个页签，保留原有全部管理功能，不占主界面。
- 消息详情点「详情」在原地展开：声明、步骤、里程碑、审批记录、最近事件；点开时自动滚到底部。

## 刷新与性能

- 后台 worker 线程：每 4s 查 SQLite（overview/tasks/approvals），30s 查一次 health；数据没变化不推送、不触发重绘。
- 账本 `steps` 没有 task_id 索引，任务列表用一次 `GROUP BY` 汇总步骤数，避免逐行扫表；实测空闲 CPU 约 2.5%（旧版直接轮询约 12%）。
- 只在任务/审批变化、展开详情或 toast 时重绘；无定时轮询重绘。

## 后台线程

一个 worker 线程：每 2.5s 轮询 SQLite（overview/tasks/approvals/health），按命令执行网关/语音桥请求并把结果推回 UI；语音播报在独立线程里合成 mp3 并用 Windows MCI（winmm）同步播放；录音+识别在独立线程（`charlie-mic`）里跑，不阻塞 UI；托盘+全局热键在独立 Win32 消息循环线程（`charlie-tray`）。

## 系统集成（Win32，`system.rs`）

- **单实例**：`Local\CharlieUiSingleInstance` 命名互斥体。第二个实例会把已有窗口唤到前台然后退出（退出码 0）。
- **托盘图标**：自绘 32×32 蓝色 C 图标（窗口图标同款）。关窗只藏到托盘、进程继续后台运行；左键点托盘恢复/前置窗口；右键菜单「显示窗口」「退出」。
- **全局热键**：`Ctrl+Alt+Space` 显示并前置窗口（隐藏或最小化时也能唤出），并聚焦输入框。
- **隐藏时的逻辑**：窗口藏到托盘后 eframe 只跑 `App::logic`，仍会轮询后台更新、处理托盘/热键唤出；显示/隐藏/聚焦通过 `ViewportCommand` + `ShowWindow`/`SetForegroundWindow` 完成。

## 自检（`--selftest`）

不开窗口，依次检查：账本可读且 `overview` 返回正常、网关 `127.0.0.1:18789` TCP 可达、桥 `127.0.0.1:8799` TCP 可达。逐项打印 `PASS`/`FAIL`（只打数字和英文项名，不打印任何令牌），全过退出码 0，否则 1。release 版是 windows 子系统，会自动附到父控制台（`AttachConsole`）输出。

## 还没做的（相对旧 C# 外壳）

- 暂无已知缺口（托盘、关窗藏托盘、全局热键、麦克风语音输入、`--selftest`、单实例均已补齐）。
