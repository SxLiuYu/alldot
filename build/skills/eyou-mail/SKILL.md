---
name: 公司亿邮邮箱收发
description: eyou eYou 亿邮 公司邮箱 corporate mail IMAP SMTP STARTTLS 监管通报 邮件收发 — 公司亿邮邮箱收信、读信、查监管通报与通知。IMAP 143 + STARTTLS、SMTP 25 + STARTTLS，WebMail :32035 兜底。单连接串行、严格限流纪律。账号是配置在 email.json 的公司账号，发信走白名单+审批。
---

# 公司亿邮邮箱收发（charlie 本地技能）

## 适用场景

- 查公司邮箱新邮件、读正文与附件清单（监管通报、公司通知、审批往来）
- 按主题/日期翻历史邮件
- 发信、回信（必须走白名单+审批，见硬规矩）

## 连接方式

| 用途 | 入口 | 说明 |
|---|---|---|
| 收信 IMAP | mail.company.example.com TCP 143 + STARTTLS | 主路径，必须 STARTTLS |
| 发信 SMTP | mail.company.example.com TCP 25 + STARTTLS | 同上 |
| 网页兜底 | https://mail.company.example.com:32035 | 人用浏览器看信/发信，脚本用不上 |

- `993/995/465/587` 被防火墙过滤，不要试。直连即可，不用代理。
- 账号是**配置在 email.json 的公司账号**（provider=company）。不写、不打印账号密码明文。
- 明文 LOGIN（不带 STARTTLS）会被拒，回 `NO ERROR login failed`——这不是密码错，是没升 TLS。

### 现在哪条路能走通（2026-12-09 复核）

- **收信：当前无凭据，先配置**。charlie 邮箱手（build/tools/email.py 的 `_connect_imap`）只有 IMAP4_SSL(993) 和裸 IMAP4(143) 两条路，**没有 IMAP STARTTLS 分支**，裸 143 会撞上面那条明文 LOGIN 被拒。带 STARTTLS 的实现是 eyou-regulatory-mailroom 的 `scripts/eyou_mail.py`，但它的 `read_credentials()`（scripts/eyou_mail.py:61-75）只认 `EYOU_MAIL_USER/EYOU_MAIL_PASSWORD`、`EYOU_PASSWORD_FILE` 和三处 `.eyou_password`（运行目录、技能根、用户主目录，credential_paths() eyou_mail.py:51-58），**不读 email.json**——email.json 里有公司账号也不会自动生效。本机这些环境变量和文件全缺（2026-12-09 复核：echo 为空、三处 ls 均 No such file），直接跑 `mailroom.py status` 在 eyou_mail.py:74 抛「未配置凭据」非零退出（实跑 EXIT=1）。**先配置凭据**：设环境变量 `EYOU_MAIL_USER/EYOU_MAIL_PASSWORD`，或写 `.eyou_password`（第1行账号、第2行密码）。配好前收信只有人工开 WebMail 一条路。
- **发信**：email.json 的公司账号 smtp 段已带 `starttls/tls_insecure/tls_seclevel=0`，email.py 的 SMTP 有 STARTTLS 分支（email.py:820-832），理论上可发；但 email.py → 亿邮 SMTP 这条链路**没实测过**。第一次用先出请示卡人工盯。

## 硬规矩（违反即停）

1. **发信收件人必须在 `C:/Users/user/.allbot/dot/tools/mail-allow.json` 白名单里**（格式 `{"allow":["addr@x.y", ...]}`）。不在就停下来出请示卡，不许绕过、不许静默换收件人、不许先发后补批。
2. **发信一律走第 4 档请示卡**，人点批准才发。SMTP 返回 250 不等于对方收得到，也不等于 Sent 里有副本；确认送达看 250 + message_id。
3. **单连接串行，绝不并发**。所有操作（连接→取数→关闭）复用同一条连接做完，登录间隔 ≥3 秒，轮询 ≥10 分钟一次。约 1 分钟 12 次登录就会触发防暴力破解限流，之后 FETCH 卡 30 秒以上。
4. **失败退避，不换语法硬重试**。限流惩罚期任何 FETCH 都回 `NO parser message-set failed`（连 `1:*` 也拒），这是服务端拒绝，不是命令拼错——等 5-10 分钟。SEARCH 在惩罚期仍正常，可用来确认邮件在。
5. **读信一律 `BODY.PEEK[]`**，否则监管邮件被标已读，台账就乱了。
6. **不写、不打印账号密码明文**。报错只回异常类型名（如 `imap_connect_failed（OSError）`），防止服务器把用户名密码回显进错误。

## 标准流程

### 收信 / 读信（1-3 档，只读直接做）

1. **先配凭据（当前状态：无凭据，直接跑必失败）**。`read_credentials()`（scripts/eyou_mail.py:61-75）只认 `EYOU_MAIL_USER/EYOU_MAIL_PASSWORD`、`EYOU_PASSWORD_FILE` 和三处 `.eyou_password`，**不读 email.json**。本机未配置（2026-12-09 复核），`mailroom.py status` 抛「未配置凭据」（eyou_mail.py:74）。配置二选一：设环境变量 `EYOU_MAIL_USER/EYOU_MAIL_PASSWORD`；或写 `.eyou_password`（第1行账号、第2行密码），放运行目录/技能根/用户主目录其一。别把 email.json 当现成凭据源。
2. 凭据配好后走 mailroom 的 CLI：
   ```bash
   cd C:/Users/user/.agents/skills/eyou-regulatory-mailroom/scripts
   python mailroom.py status        # 连通性自检（1 次 IMAP + 1 次 SMTP，只读）
   python mailroom.py scan --json   # 只看有没有匹配的新邮件
   ```
   （配好凭据后的 status/scan 未实测，第一次跑人工盯。）
3. 读一封：`BODY.PEEK[]` 整段取回后本地挑 Subject/From/Date。不要发 `BODY.PEEK[HEADER.FIELDS (Subject From)]`。
4. 要附件/正文时再取整封，落地到 runs/ 目录留证。
5. charlie email 手的 IMAP STARTTLS 接入后，改走 email 手（见 `_refactor/三个邮箱技能-20261209.md` 的接入方案），本节再更新。

### 发信 / 回信（4 档，必须人批）

1. 先查 `mail-allow.json`：收件人（完整地址，大小写不敏感）必须在 `allow` 里。不在 → 停，出请示卡写明「收件人不在发信白名单」，等用户决定（加名单还是换收件人）。
2. 在 → 出请示卡：账号（配置在 email.json 的公司账号）、收件人、主题、正文摘要。人点批准才发。
3. 发信走 SMTP 25 + STARTTLS（email.py 的 SMTP 分支带 `starttls/tls_insecure/tls_seclevel=0`；mailroom 的 `reply --send` 也行，dry-run 默认，`--send` 要显式给）。
4. 发完报 250 + message_id 给用户；说明 Sent 副本以服务器行为为准，没看到副本不算失败证据也不算成功证据。

### 网页兜底

脚本路不通、限流惩罚中、或要看 WebMail 特有的东西时，告诉用户开 https://mail.company.example.com:32035 人工处理，agent 不代登录。

## 服务器怪癖（全量，改动脚本前必读）

实测细节在 `C:/Users/user/.agents/skills/eyou-regulatory-mailroom/references/eyou-server-quirks.md`，这里是清单：

1. **明文 LOGIN 被拒**：IMAP 不 STARTTLS 直接 LOGIN 回 `NO ERROR login failed`，别当密码错去改密码。
2. **LIST 引号**：imaplib 的 LIST reference 必须传字面 `'""'`；传 `''` 会被拼成缺参数，服务器回 `BAD`。
3. **不认 HEADER.FIELDS**：`BODY.PEEK[HEADER.FIELDS (Subject From)]` 回 `BAD Could not parse data-items`；取 `BODY.PEEK[HEADER]` 再本地挑字段。ENVELOPE / BODYSTRUCTURE / INTERNALDATE 也返回 0 字节，别依赖。
4. **UTF-7 文件夹名**：不支持 UTF8=ACCEPT，中文文件夹名必须 modified UTF-7（如 `&XfJT0ZAB-`），结尾的 `-` 不能省。
5. **SPECIAL-USE 拼写非标准**：`\Draft`（单数）、自造 `\marked`，要用前缀匹配，别按 RFC 精确匹配。
6. **SMTP TLS 只吃静态 RSA-AEAD 套件**：ECDHE 一律 `SSLV3_ALERT_HANDSHAKE_FAILURE`，只接受 `AES256-GCM-SHA384` / `AES128-GCM-SHA256`（2026-10 记录，quirks 文档:50-58）。代码里对 SMTP 压到 TLS1.2 并 set_ciphers，IMAP 侧保持默认 ECDHE。
7. **限流**：约 1 分钟 12 次登录后 FETCH 卡 30 秒以上。单连接复用、`EYOU_MIN_LOGIN_GAP` 默认 3 秒、轮询 ≥10 分钟、失败退避。
8. **限流惩罚期** FETCH 全拒（`NO parser message-set failed`），SEARCH 正常。等 5-10 分钟，不要换语法重试。
9. **读信 BODY.PEEK[]**，否则监管邮件被标已读。
10. **SMTP 250 不等于送达**：确认看 250 + message_id；Sent 副本不可靠。`DATA` 收到 354 之后发 `RSET` 会让连接挂住。
11. **证书链不自洽**：IMAP/SMTP 都 `check_hostname=False` + `CERT_NONE`（只加密不校验 CA），配置里 `tls_insecure=true` 就是为这个。
12. **charlie email.py 无 IMAP STARTTLS**：公司账号走邮箱手收信会撞坑 1，收信走 mailroom 脚本也得先配凭据（见上文「现在哪条路能走通」）。

## 常见坑

- **把限流当网络故障**：FETCH 卡 30 秒+、或回 `parser message-set failed`，先想是不是最近登录太频繁，别加连接重试。
- **拿 250 当送达证明**：用户问「发出去没」要报 message_id，说清 Sent 副本不可靠。
- **读信标已读**：漏了 `BODY.PEEK` 的 `PEEK`，监管邮件已读状态就丢了。
- **明文密码进日志/输出**：helper 输出是 `json.dumps(ensure_ascii=True)` 防 GBK 炸，但凭据字段自己别再打印。
- **用 email 手直接收信**：IMAP STARTTLS 没接，登录必败；别把这个失败解读成账号问题。
- **WebMail 端口当 API**：`:32035` 是网页，脚本用不上。

## 能力边界

只能走 IMAP/SMTP（143/25 STARTTLS）和网页兜底。内网排查/封禁接口、WebMail 自动化做不了。监管通报的解析+回填流程归 eyou-regulatory-mailroom 技能管，本技能管的是收发信本身。
