# 署名与来源

本目录的企微零侵入驱动层（`src/vendor/` 下的 `wecom.rs`、`pixels.rs`、`layout.rs`）
取自 [rockpunkgod/answer-autopilot](https://github.com/rockpunkgod/answer-autopilot)（MIT License），
原始路径 `rust/src/cursor/`。`controls.rs` 为按同文件精简重写（删去 OCR 行结构与相似度匹配）。

MIT License 允许复制与修改，保留本声明即可。

标题核对使用的 Windows WinRT OCR（`src/ocr.rs`）与 CLI 结构（`src/main.rs`）为本仓库新增。

实测备忘（2026-12-09，企业微信客户端 WXWork.exe）：
- PrintWindow 后台截图有效，窗口自绘、无 UIA 控件树。
- Windows OCR 必须 SoftwareBitmap 转 Bgra8 后识别，否则结果为空。
- OCR 对裁幅尺寸敏感：宽而空的图行检测会崩（先按像素紧裁文字列），
  同一张图不同缩放倍数识别结果不一致（多缩放投票，任一档非空/匹配即采用）。
- 窗口非前台时导航：搜索框能输入但结果面板不渲染，所以导航首选侧栏会话列表
  （后台截图+OCR 找行→PostMessage 点击，可滚动翻页），搜索只作兜底；
  截图遇 PrintWindow 失败才短暂激活，激活后立即还原原前台窗口。
