---
name: 网易163邮箱收发
description: 163 netease 网易 邮箱 email mail IMAP SMTP 授权码 authorization code — email.json 默认账号（163 邮箱）收信、读信、发信前请示。IMAP 993 SSL + 登录后补 IMAP ID 命令，SMTP 465 SSL。收信只读直接做，发信走白名单+审批。
---

# 网易163邮箱收发（charlie 本地技能）

## 适用场景

- 查 163 邮箱新邮件、读正文（GitHub 通知、订阅、注册确认等）
- 按主题/日期翻历史邮件
- 发信、回信（必须走白名单+审批，见硬规矩）

## 连接方式

| 用途 | 入口 | 说明 |
|---|---|---|
| 收信 IMAP | imap.163.com TCP 993 SSL | 直连，不需要代理（2026-12-09 实测 0.14s TLSv1.3） |
| 发信 SMTP | smtp.163.com TCP 465 SSL | 配置在 email.json；**发信链路未实测**（本次只测了收信） |

- 账号是 **email.json 的 default 账号**（provider=163，label「163 邮箱」）。指定账号时用账号键/provider/label/地址任意一种说法都行，代码会归一（build/tools/email.py:126-160）。
- 密码位填的是 **163 客户端授权码**，不是网页登录密码。163 网页设置里开 IMAP/SMTP 服务时生成；关了服务或填登录密码都连不上（来源：163 官方策略+记忆，本次未复验，只确认配置里该字段非空）。

## 硬规矩（违反即停）

1. **发信收件人必须在 `C:/Users/user/.allbot/dot/tools/mail-allow.json` 白名单里**（格式 `{"allow":["addr@x.y", ...]}`）。不在就停下来出请示卡，不许绕过、不许静默换收件人、不许先发后补批。
2. **发信一律走第 4 档请示卡**，人点批准才发。收信是只读第 1 档，直接做。
3. **登录后必须先发 IMAP ID 再 SELECT INBOX**。build/tools/email.py 已按 host 后缀 `.163.com/.126.com` 自动补发 `ID ("name" "charlie" ...)`（email.py:489-496），不要绕开 helper 直接拿裸 imaplib 连。
4. **不写、不打印账号密码/授权码明文**。报错只回异常类型名（如 `imap_connect_failed（OSError）`），防止服务器把用户名密码回显进错误。
5. **只读操作不标已读**。取正文用 `BODY.PEEK[]`。

## 标准流程

### 收信 / 读信（1-3 档，只读直接做）

1. 用 charlie email 手或直接调 helper：
   ```bash
   python -I build/tools/email.py accounts          # 列账号（不连邮箱）
   python -I build/tools/email.py list --limit 20   # 默认账号；--account 可指定
   python -I build/tools/email.py read --uid 159    # 读一封
   ```
2. helper 输出是 `json.dumps(ensure_ascii=True)`，中文主题在 stdout 里是 `\uXXXX` 转义，要再 `json.loads` 一次看原文（这样 Windows GBK 控制台不炸，email.py:784）。
3. `list` 的未读状态字段叫 **`seen`**（来自单独一次 FETCH FLAGS），不是 `unread`。list 主查询只取 HEADER + BODYSTRUCTURE，不下载正文。
4. 2026-12-09 实测全链路通：`list --limit 3` 拿到 uid 161/160/159，登录、IMAP ID、SELECT INBOX、FETCH HEADER 都正常。

### 发信 / 回信（4 档，必须人批）

1. 先查 `mail-allow.json`：收件人（完整地址，大小写不敏感）必须在 `allow` 里。不在 → 停，出请示卡写明「收件人不在发信白名单」，等用户决定。
2. 在 → 出请示卡：账号（163 邮箱）、收件人、主题、正文摘要。人点批准才发。
3. 发信走 SMTP 465 SSL（email.json 的 smtp 段）。**这条链路至今没实测**——第一次发信时人工盯全程，失败按「常见坑」排查，不要自动重发（重发=重复邮件）。

## 常见坑

- **不发 IMAP ID 会 SELECT 失败**：163/126 要求登录后先发 IMAP ID。email.py 注释写「否则 SELECT INBOX 会失败」，本次实测只验了带 ID 的路径通，没做去掉 ID 的对照——所以「不发就必挂」这半是代码注释，不是实测结论。反正 helper 已自动补发，别绕开它。
- **IMAP 没有 STARTTLS 分支**：email.py 的 IMAP 只有 `IMAP4_SSL`(993) 和裸 `IMAP4`(143)（email.py:484-487），中间没有 starttls。163 走 993 隐式 SSL 没问题；遇到只给 STARTTLS 的服务器（如公司亿邮）连不上是正常现象，不是配置错。STARTTLS 只做在 SMTP 侧（25/587 明文 + `starttls:true`，可选 `tls_insecure`/`tls_seclevel` 降级）。
- **中文主题看不懂**：helper 输出 `\uXXXX` 转义是故意的，`json.loads` 一次就有中文，别改 ensure_ascii。
- **报错没原文**：只回异常类型名是故意的（防凭据回显）。看到 `imap_connect_failed（OSError）` 先查网络/服务开关/授权码，别以为代码坏了。
- **数量上限卡两处**：helper `MAX_LIST=50`、默认 `limit=20`（email.py:53-54, 763）；hand 层 `MAX_LIST_LIMIT=50`、整个子进程 20 秒超时（email.ts:41-43）。超时会被 hand 判 timeout 中止，别把 limit 拉满去翻邮箱，用 `--since/--before` 缩范围。
- **同一封读两遍**：账号可以按账号键/provider/label/地址任一说法指定，「公司邮箱」这类中文 label 和地址会归一到同一主题键；不归一的话同一封邮件会被读两遍（2026-12-09 真机踩到）。用 helper 的账号匹配，别自己拼账号名。
- **发信重试**：send 永不自动重试（重发=重复邮件，email.ts:373 附近注释）。失败就停下来报人。

## 能力边界

只支持 IMAP 993 SSL（或裸 143）与 SMTP 465/25/587；没有 IMAP STARTTLS，遇 STARTTLS-only 服务器连不上。网页版、客户端专有功能（如网易闪电邮）做不了。发信 SMTP 465 链路未经实测，第一次用必须人工确认。
