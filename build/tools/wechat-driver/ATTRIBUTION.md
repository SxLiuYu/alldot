# 署名与来源

本目录的微信零侵入驱动层（`src/vendor/` 下的 `wechat.rs`、`pixels.rs`）
取自 [rockpunkgod/answer-autopilot](https://github.com/rockpunkgod/answer-autopilot)（MIT License），
原始路径 `rust/src/cursor/`。`controls.rs` 为按同文件精简重写（删去 OCR 行结构与相似度匹配），
`layout.rs` 按微信 4.x 界面重写。整体结构与同仓库的 `wecom-driver` 一脉相承。

MIT License 允许复制与修改，保留本声明即可。

标题核对使用的 Windows WinRT OCR（`src/ocr.rs`）与 CLI 结构（`src/main.rs`）为本仓库新增。

实测备忘（2026-12-09，微信 4.x 客户端 Weixin.exe）：
- 主窗口标题「微信」、进程 weixin.exe（3.x 是 wechat.exe，也认）。
- PrintWindow(PW_RENDERFULLCONTENT) 后台截图有效，非前台零激活。
- 界面三段式：左侧图标栏（约 7% 窗宽）+ 会话列表 + 右侧聊天区。
  聊天区与输入框背景同色（250 级），企微那套「纯白连通域」认不出输入框，
  改为「列表背景色切换列找列表右边界」+「横贯聊天区的 1px 分隔线找标题栏/输入框上沿」。
- 侧栏会话列表可后台点击切换会话（PostMessage），列表里没有就滚动翻页找。
- 输入框吃 PostMessage 的 WM_CHAR（实测打入英文正常，回车发送待验证）；
  退格可清空草稿。搜索页（4.x 点击搜索框后的整页结果）未验。
