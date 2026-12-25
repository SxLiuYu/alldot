---
name: Gmail 邮箱（当前受限）
description: gmail google email mail IMAP SMTP proxy 代理 应用专用密码 app password — Gmail 账号可达性、受限现状与启用条件。当前 imap.gmail.com 直连被拦读不了信，smtp 465/587 直连 TLS 通但发信未实测；127.0.0.1:7890 代理隧道可行但 email.py 尚无代理支持。连不上就说清受限，不许假装能用。
---

# Gmail 邮箱（当前受限）（charlie 本地技能）

## 适用场景

- 用户问「Gmail 里有没有……」「用 Gmail 发一封……」时，先按本技能判断可达性，再回答能不能做。
- 评估「把 Gmail 接进 charlie」要改什么（见「启用条件」）。

**现状（2026-12-09 实测）：读信不可用，发信未验证。** 本技能的任务是把受限说清楚，不是把流程跑通。

## 可达性实测（2026-12-09，本机网络）

| 路径 | 结果 |
|---|---|
| imap.gmail.com:993 直连 | **不通**。TCP 10s 超时，3/3 次；逐 A 记录 74.125.199.109 / 74.125.199.108 各 6s 超时 |
| imap.gmail.com:143 直连 | **不通**。10s 超时——两个 IMAP 入口都进不去，不是只封 993 |
| smtp.gmail.com:465 直连 | TCP 0.2-0.4s + TLSv1.3 成功，banner `220 smtp.gmail.com ESMTP ... - gsmtp` |
| smtp.gmail.com:587 直连 | 明文 banner + EHLO `250-STARTTLS` + STARTTLS 后 TLSv1.3 成功 |
| imap.163.com:993 对照 | 0.14s TLSv1.3 成功——**993 端口本身没被墙**，被拦的是 Gmail |
| 127.0.0.1:7890 HTTP CONNECT 代理 → imap 993 | **通**。`200 Connection established`，隧道内 TLSv1.3，收到 `* OK Gimap ready for requests from 2a11:3:200::20e3 ...`（代理出口走 IPv6） |
| 同代理 → smtp 465/587 | 隧道内 TLSv1.3 均成功 |

旧记忆（12-02）说 IMAP/SMTP 都不通，现在只有 IMAP 仍不通，SMTP 已通。

## 硬规矩（违反即停）

1. **不许假装能读信**。IMAP 直连不通、email.py 又没代理支持（全文件 grep `environ|getenv|proxy` 零命中，email.py:484-487 只有直连 `IMAP4_SSL`/`IMAP4`），list/read 会以 `imap_connect_failed` 告终。用户要读 Gmail 就明说：当前读不了，给出启用条件，别试到一半糊弄过去。
2. **发信收件人必须在 `C:/Users/user/.allbot/dot/tools/mail-allow.json` 白名单里**（格式 `{"allow":["addr@x.y", ...]}`）。不在就停下来出请示卡，不许绕过、不许静默换收件人。
3. **发信走第 4 档请示卡**，且要在卡上注明「SMTP 链路未实测」。第一次发信人工盯全程。
4. **不要用普通账号密码试登录**（防锁）。Gmail 只认开了两步验证后生成的应用专用密码（文档常识，本次 TLS 层探测没登录，未验证）。
5. **不写、不打印账号密码明文**。报错只回异常类型名。

## 标准流程

### 用户要读 Gmail

1. 结论先行：「Gmail 读信当前不可用」。
2. 给出证据（上表：993/143 直连超时，163:993 对照通）。
3. 给出启用条件（见下），问用户要不要排期做，或先用网页版人工查。

### 用户要用 Gmail 发信

1. 先查 `mail-allow.json`，收件人不在名单 → 停，出请示卡写明「收件人不在发信白名单」。
2. 在名单 → 出请示卡：账号（email.json 里 provider=gmail 的账号）、收件人、主题、正文摘要，并注明「SMTP 465 TLS 层已通，登录/发送未实测」。
3. 人批准后走 SMTP 465 SSL（或 587 + STARTTLS）。失败报原始错误类型，不自动重试（重发=重复邮件）。
4. 密码位必须是应用专用密码（配置里该字段 19 位，形如 16 位应用专用密码带 3 个空格分组，真伪未验证）。

### 要让 Gmail 读信可用（启用条件，满足其一）

- (a) 给 build/tools/email.py 加代理支持（HTTP CONNECT 或 SOCKS，走 127.0.0.1:7890）——代理隧道已实测通并收到 Gimap 问候，只差代码不读代理环境变量；
- (b) 换一条不拦 Gmail IMAP 的出口网络。

外加：Gmail 账号侧要开两步验证+应用专用密码（未验证）。启用后本技能的流程再按「标准流程·收信」补全。

## 常见坑

- **587 直接塞 TLS 包**：587 是 STARTTLS（先明文 banner 再升），直接 TLS 握手会报 `WRONG_VERSION_NUMBER`。465 才是隐式 TLS。
- **以为 993 被墙**：对照实验（163:993 0.14s 通）说明端口没封，是 Gmail 域名/IP 被拦。别去改本地防火墙白费劲。
- **代理已有但用不上**：127.0.0.1:7890 在监听（netstat PID 15684），CONNECT 隧道实测能到 Gmail，但 email.py 不读 `https_proxy`/`ALL_PROXY`、不支持 socks——「有代理」不等于「代码走代理」。
- **allow_recipients 空 ≠ 谁都能发**：email.py:847-850 只在账号级 `smtp.allow_recipients` 非空时校验（Gmail 账号当前是空数组=不限），但全局 `mail-allow.json` 是硬闸，两级都要过。
- **把 TLS 探测当登录探测**：本次没登录。「TLS 通」推不出「能发信」，第一次发信必须人工确认。

## 能力边界

当前只能做到 SMTP TLS 层可达性判断和发信尝试（未实测）。IMAP 读信、网页版自动化、Gmail API 都做不了。Gmail 独有功能（标签、过滤器、会话视图）即便接通 IMAP 也不在本技能范围。
