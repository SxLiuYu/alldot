#!/usr/bin/env python3
"""charlie email helper — IMAP 读取 + SMTP 发送，只用 Python 标准库。

凭据从 ~/.allbot/dot/email.json 读。支持多个邮箱账号，读取和发送分开配置：

    {
      "default": "me@example.com",
      "accounts": {
        "me@example.com": {
          "provider": "example",
          "label": "工作邮箱",
          "imap": {"host": "imap.example.com", "port": 993, "ssl": true,
                   "user": "me@example.com", "password": "...", "folder": "INBOX"},
          "smtp": {"host": "smtp.example.com", "port": 465, "ssl": true,
                   "user": "me@example.com", "password": "...", "from": "me@example.com"}
        }
      }
    }

旧版单账号配置（顶层直接写 imap/smtp）仍然可用，会被当成名为 default 的账号。
--account 可用账号键、provider 或 label；不写就用 default，账号简称有歧义时
会报错并列出可选账号。所有命令只往 stdout 写一行 JSON；失败也是 JSON
（ok=false, error=...），退出码 0。密码不会出现在 JSON、stderr 或异常里。
IMAP 只标记已读（read），不删除、不移动邮件。list 只取头和 FLAGS + BODYSTRUCTURE
（不下载完整正文；附件标记优先用 BODYSTRUCTURE 的精确值，解析不出再按顶层
Content-Type 估；read 从完整邮件算，才是准的），支持 unread_only/folder/limit、
since/before（YYYY-MM-DD，转成 IMAP SINCE/BEFORE）；read 按真 uid 取完整正文并返回附件清单（文件名/大小/类型，不下载附件内容），send 只发纯文本，收件人
白名单来自各账号 smtp.allow_recipients。
SMTP 支持 465 SSL，也支持 25/587 明文端口加 "starttls": true；自签证书的
内网服务器可再加 "tls_insecure": true，弱密钥老服务器可加 "tls_seclevel": 0
（两个都默认关，默认仍校验证书和正常安全级别）。
"""

import argparse
import datetime
import email
import email.header
import email.policy
import email.utils
import errno
import hashlib
import html
import imaplib
import json
import os
import re
import select
import smtplib
import socket
import ssl
import stat
import sys
import tempfile
import time

DEFAULT_CONFIG = os.path.join(os.path.expanduser("~"), ".allbot", "dot", "email.json")


def _env_int(name, default, minimum):
    """读整数环境变量。未设/空串取 default；非数字或小于 minimum 取 minimum。
    解析失败绝不能在导入期抛异常：helper 只往 stdout 写一行 JSON、退出码 0。"""
    raw = os.environ.get(name)
    if raw is None or raw.strip() == "":
        return default
    try:
        value = int(raw.strip())
    except ValueError:
        return minimum
    return value if value >= minimum else minimum


MAX_BODY_CHARS = 20_000
MAX_LIST = 50
DEFAULT_TIMEOUT = 20
# --budget-ms 的下限。小于它就按它处理，不让内层时限短到连收尾都不够。
MIN_BUDGET_MS = 200
# 一次 FETCH 最多取多少封。limit 默认 20、上限 MAX_LIST=50，25 覆盖默认量；
# 50 封最多两次 FETCH。运维开关：真实服务器整批被拒时设 1，回到逐封两段式路径。
LIST_BATCH_SIZE = _env_int("CHARLIE_EMAIL_LIST_BATCH_SIZE", 25, 1)

# list 的批量请求：头字段与 _LIST_FETCH 逐字相同，只在前面加 FLAGS。
# 仍是 BODY.PEEK，不请求 RFC822，list 全程不标已读、不下载正文。
_LIST_FETCH_BATCH = (
    "(FLAGS BODY.PEEK[HEADER.FIELDS (Subject From To Date Message-ID In-Reply-To References Content-Type)] "
    "BODYSTRUCTURE)"
)

# 内层 Deadline 预留给打印 JSON 的时间，不从 I/O 预算里花掉。
OUTPUT_RESERVE_S = 0.2

# C2：直连连不上时改走 HTTP CONNECT 代理。默认指向本机，账号/顶层配置可覆盖或关闭。
DEFAULT_IMAP_PROXY = "http://127.0.0.1:7890"
PROXY_DIRECT_SHARE = 2.0 / 3.0
# C3：整批卡住后留给下一次 helper 的一次性标记。
RETRY_MARKER_TTL_S = 120
RETRY_MARKER_VERSION = 1
RETRY_STATE_DIR_ENV = "CHARLIE_EMAIL_RETRY_STATE_DIR"
_UNSET = object()
_RESPONSE_TYPE_ALLOWLIST = frozenset((
    "OK", "NO", "BAD", "BYE", "PREAUTH", "FETCH", "EXISTS", "RECENT", "FLAGS",
    "CAPABILITY", "SEARCH", "STATUS", "LIST", "LSUB", "NAMESPACE", "EXPUNGE", "CONTINUATION",
))

# 亿邮(eYou) v8.15.2 防暴力限流（eyou-regulatory-mailroom/references/eyou-server-quirks.md）：
# 短时间多次登录/并发开连接，后续 FETCH 会卡 30 秒甚至整体回 NO parser message-set failed。
# 这里的对策照 eyou_mail.py：同一 host 的 IMAP 会话用文件锁串行（绝不并发开连接），
# 两次登录之间至少间隔 MIN_LOGIN_GAP 秒；失败不循环重试（重试在 Node 手里，最多一次）。
MIN_LOGIN_GAP = float(os.environ.get("CHARLIE_EMAIL_MIN_LOGIN_GAP", "3"))
_LOCK_WAIT_SECONDS = 8.0
_LOCK_STALE_SECONDS = 90.0


class EmailError(Exception):
    def __init__(self, code, message, fields=None):
        super().__init__(message)
        self.code = code
        self.fields = dict(fields or {})


class _SessionFailure(EmailError):
    """会话级失败：连接/预算/服务器断开。禁止被逐封 except 吞掉。"""


# 网络步骤的错误上下文。cmd_accounts/cmd_send 不写它，兜底文案保持今天原文。
_CTX = {"action": "", "account": "", "account_label": "", "account_address": "", "step": ""}
# 连接路由、FETCH 诊断、重试标记：不写进 _CTX，只在 _set_ctx 复位。
_ROUTE = None
_DIAG = {}
_ARMED = None
_RETRY = {}

_ACTION_LABELS = {"list": "列邮件", "read": "读邮件"}


def _error_message(fields):
    """邮箱「标签」（地址）动作没成：卡在「步骤」，原因是「原因」。
    地址为空时用账号键；账号键也没有就不打空括号。
    追加句全部由 fields 里实际出现的键推导，不在 catch 里另拼诊断文案。"""
    label = str(fields.get("account_label") or fields.get("account") or "默认账号")
    address = str(fields.get("account_address") or fields.get("account") or "")
    who = "邮箱「%s」" % label + ("（%s）" % address if address else "")
    action = _ACTION_LABELS.get(fields.get("action", ""), fields.get("action", ""))
    message = "%s%s没成：卡在「%s」，原因是「%s」。" % (
        who, action, fields.get("step") or "连接", fields.get("reason") or "程序内部错误",
    )
    mode = fields.get("fetch_mode")
    if mode:
        label_mode = "整批" if mode == "batch" else "单封"
        if fields.get("fetch_issued") is True:
            message += "（取信方式：%s；本次请求卡住前最后响应类型：%s。）" % (
                label_mode, fields.get("last_response_type") or "NONE",
            )
        else:
            message += "（取信方式：%s（请求尚未发出）；本次没有收到任何响应。）" % label_mode
    if "retry_fallback_armed" in fields:
        if fields["retry_fallback_armed"]:
            message += "（已安排下一次重试改用逐封取。）"
        else:
            message += "（未能安排下一次改用逐封重试：临时目录不可写。）"
    if fields.get("retried_with"):
        if fields.get("step") == "取信":
            if mode:
                message += "（上一次整批取信卡住；本次重连重试已改用逐封取。）"
            else:
                message += "（上一次整批取信卡住；本次重连重试已设为逐封取（本次已进入取信步骤，但未发出取信请求）。）"
        else:
            message += "（上一次整批取信卡住；本次重连重试已设为逐封取（本次未走到取信）。）"
    if fields.get("last_connection_route") == "proxy":
        if fields.get("step") == "登录":
            message += "（最后使用的连接方式：代理。）"
        else:
            message += "（直连失败后已尝试代理，代理未能建立可用连接；以上原因是直连时的错误。最后使用的连接方式：代理。）"
    elif fields.get("last_connection_route") == "direct":
        message += "（最后使用的连接方式：直连。）"
    return message


def _ctx_fields(step, reason):
    out = {
        "action": _CTX.get("action", ""),
        "account": _CTX.get("account", ""),
        "account_label": _CTX.get("account_label", ""),
        "account_address": _CTX.get("account_address", ""),
        "step": step,
        "reason": reason,
    }
    if step in ("连接", "登录") and _ROUTE:
        out.update(_ROUTE)
    if step == "取信":
        out.update(_DIAG)
        if _ARMED is not None:
            out["retry_fallback_armed"] = _ARMED
    out.update(_RETRY)
    return out


def _err_ctx(code, reason, step=None, suffix=""):
    """带上下文的结构化网络错误。原因只用固定词，不拼服务器原文。"""
    step = step or _CTX.get("step") or "连接"
    fields = _ctx_fields(step, reason)
    raise EmailError(code, _error_message(fields) + suffix, fields)


def _session_reason(exc):
    if isinstance(exc, socket.timeout):
        return "imap_timeout", "连接超时"
    if isinstance(exc, imaplib.IMAP4.abort):
        return "imap_io_error", "服务器断开连接"
    if isinstance(exc, imaplib.IMAP4.error):
        return "imap_io_error", "服务器断开连接"
    return "imap_io_error", "连接中断"


def _session_failure_from(exc, step=None, reason=None):
    """把 socket/imaplib 异常归一成会话级 imap_timeout / imap_io_error。"""
    code, default_reason = _session_reason(exc)
    step = step or _CTX.get("step") or "取信"
    fields = _ctx_fields(step, reason or default_reason)
    raise _SessionFailure(code, _error_message(fields), fields)


def _tagged_bad(exc, client, step, code, expected_states):
    """服务器 tagged BAD：连接与会话状态没变，按步骤报「服务器拒绝」（不重试）；
    只有 state 变了才算会话断开。abort 在调用处先单独捕获，不会走到这里。"""
    if getattr(client, "state", None) not in expected_states:
        _session_failure_from(exc, step)
    _err_ctx(code, "服务器拒绝", step)


def _deadline_failure(step=None):
    step = step or _CTX.get("step") or "连接"
    fields = _ctx_fields(step, "超过内层时限")
    raise _SessionFailure("imap_timeout", _error_message(fields), fields)


def _set_ctx(action, account_name, account, default_name):
    global _ROUTE, _DIAG, _ARMED, _RETRY
    _CTX.update({"action": action, "step": ""})
    _CTX.update(_account_fields(account_name, account, default_name))
    _ROUTE = None
    _DIAG = {}
    _ARMED = None
    _RETRY = {}


class _Deadline:
    """内层总时限。只在传了 --budget-ms 时创建；全程用 monotonic。"""

    def __init__(self, budget_ms):
        self.end = time.monotonic() + budget_ms / 1000.0

    def usable(self):
        return self.end - time.monotonic() - OUTPUT_RESERVE_S

    def socket_timeout(self, configured):
        return max(0.05, min(configured, self.usable()))


def _parse_budget_ms(raw):
    """读不懂就当没传：stdout 仍是一行 JSON、退出码 0，只往 stderr 写一行提示。"""
    if raw is None:
        return None
    try:
        value = int(str(raw).strip())
    except (TypeError, ValueError):
        print(json.dumps({"warning": "bad_budget_ms"}), file=sys.stderr)
        return None
    return max(MIN_BUDGET_MS, value)


def _begin_step(client, configured_timeout, deadline, step):
    """每步 I/O 前写步骤；有预算时查剩余并收紧套接字超时。"""
    _CTX["step"] = step
    if deadline is None:
        return
    if deadline.usable() <= 0:
        _deadline_failure(step)
    try:
        client.sock.settimeout(deadline.socket_timeout(configured_timeout))
    except Exception:
        pass


def _err(code, message):
    raise EmailError(code, message)


def _load_config(path):
    try:
        with open(path, "r", encoding="utf-8") as f:
            cfg = json.load(f)
    except FileNotFoundError:
        _err("not_configured", "邮箱没配置：找不到 ~/.allbot/dot/email.json")
    except (OSError, ValueError) as exc:
        _err("bad_config", "email.json 读不了或不是合法 JSON：%s" % type(exc).__name__)
    if not isinstance(cfg, dict):
        _err("bad_config", "email.json 顶层必须是对象")
    # 凭据文件只给当前用户读写；收紧失败也别把路径/系统错误细节写进回复。
    try:
        if os.name == "nt":
            os.chmod(path, stat.S_IRUSR | stat.S_IWUSR)
        else:
            os.chmod(path, 0o600)
    except OSError:
        print(json.dumps({"warning": "could_not_tighten_config_permissions"}), file=sys.stderr)
    return cfg


def _section(cfg, key):
    value = cfg.get(key)
    if not isinstance(value, dict):
        _err("not_configured", "邮箱的 %s 部分没配置（%s 读写分开设，缺哪边就说哪边）" % (key, key))
    host = str(value.get("host") or "").strip()
    user = str(value.get("user") or "").strip()
    password = value.get("password")
    if not host or not user or not isinstance(password, str) or password == "":
        _err("not_configured", "邮箱的 %s 配置缺 host/user/password" % key)
    return value, host, user, password


def _accounts(cfg):
    """返回 {账号名: 账号配置}；旧版顶层 imap/smtp 当成 default 账号。"""
    raw = cfg.get("accounts")
    if raw is not None:
        if not isinstance(raw, dict):
            _err("bad_config", "email.json 的 accounts 必须是对象")
        if raw:
            out = {}
            for name, value in raw.items():
                key = str(name).strip()
                if not key or not isinstance(value, dict):
                    _err("bad_config", "email.json 的 accounts 里有无效账号")
                out[key] = value
            return out
    if isinstance(cfg.get("imap"), dict) or isinstance(cfg.get("smtp"), dict):
        return {
            "default": {
                "label": "默认邮箱",
                "imap": cfg.get("imap"),
                "smtp": cfg.get("smtp"),
            }
        }
    _err("not_configured", "邮箱没配置：email.json 里没有 accounts，也没有 imap/smtp")


def _account_aliases(name, account):
    """账号键以外，provider/label/地址也用来匹配用户口语里的简称。"""
    aliases = {name}
    for key in ("provider", "label", "address"):
        value = account.get(key)
        if isinstance(value, str) and value.strip():
            aliases.add(value.strip())
    for key in ("imap", "smtp"):
        section = account.get(key)
        if not isinstance(section, dict):
            continue
        for field in ("user", "from", "address"):
            value = section.get(field)
            if isinstance(value, str) and value.strip():
                aliases.add(value.strip())
    return aliases


def _match_accounts(accounts, requested):
    wanted = str(requested).strip()
    if not wanted:
        return []
    folded = wanted.casefold()
    exact = [name for name in accounts if name.casefold() == folded]
    if exact:
        return exact
    return [
        name
        for name, account in accounts.items()
        if any(alias.casefold() == folded for alias in _account_aliases(name, account))
    ]


def _select_account(cfg, requested):
    """返回 (账号名, 账号配置, 默认账号名)。不指定时按 default，再退到第一个账号。"""
    accounts = _accounts(cfg)
    default_raw = cfg.get("default")
    default_name = None
    if default_raw is not None:
        if not isinstance(default_raw, str) or not default_raw.strip():
            _err("bad_config", "email.json 的 default 必须是非空字符串")
        matched = _match_accounts(accounts, default_raw)
        if len(matched) != 1:
            _err("bad_config", "email.json 的 default 指向不存在或有歧义的账号：%s" % default_raw)
        default_name = matched[0]

    if requested is not None and str(requested).strip() != "":
        matched = _match_accounts(accounts, requested)
        if len(matched) != 1:
            choices = "、".join(sorted(accounts)) or "（无）"
            if len(matched) > 1:
                _err(
                    "unknown_account",
                    "邮箱账号 %s 有歧义（匹配到 %s）；请用完整账号：%s"
                    % (requested, "、".join(sorted(matched)), choices),
                )
            _err(
                "unknown_account",
                "没有这个邮箱账号：%s；可选账号：%s" % (requested, choices),
            )
        return matched[0], accounts[matched[0]], default_name or matched[0]

    if default_name is not None:
        return default_name, accounts[default_name], default_name
    name = next(iter(accounts))
    return name, accounts[name], name


def _account_public(name, account, default_name):
    imap = account.get("imap") if isinstance(account.get("imap"), dict) else {}
    smtp = account.get("smtp") if isinstance(account.get("smtp"), dict) else {}
    address = str(
        account.get("address")
        or smtp.get("from")
        or smtp.get("user")
        or imap.get("user")
        or ""
    ).strip()
    label = str(account.get("label") or account.get("provider") or address or name).strip()
    return {
        "id": name,
        "label": label,
        "address": address,
        "imap_host": str(imap.get("host") or "").strip(),
        "default": name == default_name,
    }


def _account_fields(name, account, default_name):
    info = _account_public(name, account, default_name)
    return {"account": name, "account_label": info["label"], "account_address": info["address"]}


def _int(value, default):
    try:
        n = int(value)
        return n if n > 0 else default
    except (TypeError, ValueError):
        return default


def _decode_header(value):
    if value is None:
        return ""
    try:
        parts = email.header.decode_header(str(value))
        out = []
        for text, charset in parts:
            if isinstance(text, bytes):
                try:
                    out.append(text.decode(charset or "utf-8", "replace"))
                except (LookupError, TypeError):
                    out.append(text.decode("utf-8", "replace"))
            else:
                out.append(text)
        return "".join(out)
    except Exception:
        return str(value)


def _addresses(value):
    try:
        return [_decode_header(a[1]) or a[0] for a in email.utils.getaddresses([str(value or "")])]
    except Exception:
        return []


def _html_to_text(raw):
    if not raw:
        return ""
    text = re.sub(r"(?is)<(script|style)[^>]*>.*?</\1>", " ", raw)
    text = re.sub(r"(?is)<br\s*/?>|</p>|</div>|</tr>|</li>", "\n", text)
    text = re.sub(r"(?s)<[^>]+>", " ", text)
    return html.unescape(text)


def _body_of(msg):
    """纯文本优先；只有 HTML 时才降级为有限长度纯文本，不执行脚本。"""
    plain = []
    htmls = []
    try:
        parts = list(msg.walk())
    except Exception:
        parts = [msg]
    for part in parts:
        if not isinstance(part, email.message.Message) or part.is_multipart():
            continue
        ctype = part.get_content_type()
        if ctype not in ("text/plain", "text/html"):
            continue
        if part.get("Content-Disposition", "").lower().startswith("attachment"):
            continue
        charset = part.get_content_charset() or "utf-8"
        try:
            raw = part.get_payload(decode=True) or b""
            text = raw.decode(charset, "replace")
        except (LookupError, TypeError, ValueError):
            try:
                text = str(part.get_payload())
            except Exception:
                continue
        (plain if ctype == "text/plain" else htmls).append(text)
    if plain:
        return "\n".join(plain)
    return "\n".join(_html_to_text(h) for h in htmls)


def _uid_valid(uid):
    # UID 也是十进制数字串；长度上限挡住畸形输入，不改变 JSON 字段名。
    return isinstance(uid, str) and re.fullmatch(r"\d{1,12}", uid.strip()) is not None


# IMAP 日期只能用固定英文缩写月份；用 strptime 严格校验 YYYY-MM-DD，
# 再把月份换成缩写，直接拼进 SEARCH 条件（不需要引号，也不会有注入空间）。
_IMAP_MONTHS = ("Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec")


def _imap_search_date(value, flag):
    """把 YYYY-MM-DD 转成 IMAP 日期字面量（如 01-Dec-2026）；非法日期抛结构化错误。"""
    text = str(value or "").strip()
    if re.fullmatch(r"\d{4}-\d{2}-\d{2}", text) is None:
        _err("bad_date", "%s 要 YYYY-MM-DD（比如 2026-12-01），收到的是：%s" % (flag, text))
    try:
        parsed = datetime.datetime.strptime(text, "%Y-%m-%d").date()
    except (TypeError, ValueError):
        _err("bad_date", "%s 要 YYYY-MM-DD（比如 2026-12-01），收到的是：%s" % (flag, text))
    return "%02d-%s-%04d" % (parsed.day, _IMAP_MONTHS[parsed.month - 1], parsed.year)


def _has_attachments(msg):
    """list 专用：只看头判断有没有附件，绝不解码 payload（大附件别白占内存）。"""
    try:
        parts = list(msg.walk())
    except Exception:
        parts = [msg]
    for part in parts:
        if not isinstance(part, email.message.Message) or part.is_multipart():
            continue
        disposition = str(part.get("Content-Disposition", "")).lower()
        if disposition.startswith("attachment") or part.get_filename():
            return True
    return False


def _attachments(msg):
    """只从已取回的邮件里读附件元数据，不额外发 FETCH、不下载附件内容。"""
    rows = []
    try:
        parts = list(msg.walk())
    except Exception:
        parts = [msg]
    for part in parts:
        if not isinstance(part, email.message.Message) or part.is_multipart():
            continue
        disposition = str(part.get("Content-Disposition", "")).lower()
        filename = _decode_header(part.get_filename())
        if not disposition.startswith("attachment") and not filename:
            continue
        try:
            payload = part.get_payload(decode=True) or b""
            size = len(payload)
        except Exception:
            size = 0
        rows.append({
            "filename": filename or "attachment",
            "size": size,
            "content_type": part.get_content_type(),
        })
    return rows


_FLAGS_RE = re.compile(rb"FLAGS\s+\(([^)]*)\)", re.IGNORECASE)
_SEEN_RE = re.compile(rb"(?:^|\s)\\Seen(?:\s|$)", re.IGNORECASE)

# list 只取头和 BODYSTRUCTURE，不再为每封邮件下载完整正文。
# 头字段覆盖 _summary 用到的全部字段；Content-Type/References 给兜底估算和
# 会话线索留余量，不取 BODY[]。
_LIST_FETCH = (
    "(BODY.PEEK[HEADER.FIELDS (Subject From To Date Message-ID In-Reply-To References Content-Type)] "
    "BODYSTRUCTURE)"
)


def _header_has_attachments(msg):
    """BODYSTRUCTURE 解析不出时的兜底近似值：只看顶层 Content-Type。

    multipart/mixed 或整封就是一个非文本文件（application/*、image/* 等）算有附件；
    text/* 和其它 multipart/* 算没有。read 从完整邮件算 has_attachments，才是准的。
    Apple Mail 的 multipart/alternative 里藏附件会被这里漏掉，所以只有解析不出
    BODYSTRUCTURE 时才用它。
    """
    try:
        ctype = msg.get_content_type().lower()
    except Exception:
        return False
    if ctype == "multipart/mixed":
        return True
    if ctype.startswith("multipart/") or ctype.startswith("text/"):
        return False
    return True


def _flags_seen(envelope):
    """从 FETCH 回来的信封里读 FLAGS；RFC822 头里的 Flags 不算数。"""
    if not isinstance(envelope, bytes):
        return False
    match = _FLAGS_RE.search(envelope)
    return bool(match) and _SEEN_RE.search(match.group(1)) is not None


def _bodystructure_text(data):
    """从 FETCH 响应里找出 BODYSTRUCTURE 的字面量；找不到返回 None。"""
    if not data:
        return None
    for item in data:
        chunk = item[0] if isinstance(item, tuple) and item else item
        if isinstance(chunk, bytes) and re.search(rb"BODYSTRUCTURE\b", chunk, re.IGNORECASE):
            return chunk
    return None


def _parse_bodystructure(raw):
    """把 BODYSTRUCTURE 文本切成嵌套 list；解析失败返回 None。"""
    text = raw.decode("ascii", "ignore") if isinstance(raw, bytes) else str(raw or "")
    match = re.search(r"BODYSTRUCTURE\b", text, re.IGNORECASE)
    if not match:
        return None
    text = text[match.end():].strip()
    tokens = []
    i = 0
    while i < len(text):
        ch = text[i]
        if ch.isspace():
            i += 1
        elif ch in "()":
            tokens.append(ch)
            i += 1
        elif ch == '"':
            j = i + 1
            buf = []
            while j < len(text):
                if text[j] == "\\" and j + 1 < len(text):
                    buf.append(text[j + 1])
                    j += 2
                elif text[j] == '"':
                    j += 1
                    break
                else:
                    buf.append(text[j])
                    j += 1
            tokens.append("".join(buf))
            i = j
        else:
            j = i
            while j < len(text) and not text[j].isspace() and text[j] not in '()"':
                j += 1
            if j == i:
                return None
            tokens.append(text[i:j])
            i = j
    pos = 0

    def parse_node():
        nonlocal pos
        if pos >= len(tokens):
            return None
        if tokens[pos] != "(":
            value = tokens[pos]
            pos += 1
            return value
        pos += 1
        node = []
        while pos < len(tokens) and tokens[pos] != ")":
            child = parse_node()
            if child is None:
                return None
            node.append(child)
        if pos >= len(tokens):
            return None
        pos += 1  # 跳过 ')'
        return node

    result = parse_node()
    return result if isinstance(result, list) else None


def _structure_has_attachment(node):
    """递归找 BODYSTRUCTURE 里的附件标记；纯文本/普通 multipart 不误判。"""
    if not isinstance(node, list):
        return False
    for item in node:
        if not isinstance(item, list):
            continue
        # Content-Disposition: attachment; 或 filename/name 参数都算有附件。
        head = str(item[0]).strip().lower() if item else ""
        if head in ("attachment", "filename", "name"):
            return True
        if _structure_has_attachment(item):
            return True
    return False


def _bodystructure_has_attachments(data):
    """解析得出返回精确值；解析不出返回 None，交给 Content-Type 兜底估算。"""
    raw = _bodystructure_text(data)
    if raw is None:
        return None
    structure = _parse_bodystructure(raw)
    if structure is None:
        return None
    return _structure_has_attachment(structure)


def _guard_paths(host):
    slug = re.sub(r"[^A-Za-z0-9._-]+", "_", str(host or "").strip() or "default")[:64]
    base = os.path.join(tempfile.gettempdir(), "charlie-email-%s" % slug)
    return base + ".lock", base + ".login.json"


def _pid_alive(pid):
    """锁持有者还活着吗。Windows 不许 os.kill(pid, 0)（那会直接杀进程），走 OpenProcess。"""
    if not isinstance(pid, int) or pid <= 0:
        return False
    if os.name == "nt":
        import ctypes
        handle = ctypes.windll.kernel32.OpenProcess(0x1000, 0, pid)  # PROCESS_QUERY_LIMITED_INFORMATION
        if not handle:
            return False
        try:
            code = ctypes.c_ulong()
            if ctypes.windll.kernel32.GetExitCodeProcess(handle, ctypes.byref(code)) == 0:
                return False
            return code.value == 259  # STILL_ACTIVE
        finally:
            ctypes.windll.kernel32.CloseHandle(handle)
    try:
        os.kill(pid, 0)
        return True
    except OSError:
        return False


class _ImapSessionGuard:
    """同一 host 的 IMAP 会话串行：拿不到锁就是别的邮箱操作还在连，绝不并发开连接。

    Node 手超时会直接杀掉 helper 进程，锁可能留在磁盘上：持有者进程已死就当没人持锁，
    立刻接管，不用等 _LOCK_STALE_SECONDS。
    """

    def __init__(self, host):
        self.lock_path, self.login_path = _guard_paths(host)
        self.acquired = False

    def acquire(self, deadline=None):
        if deadline is None:
            end = time.time() + _LOCK_WAIT_SECONDS
        else:
            if deadline.usable() <= 0:
                _deadline_failure("连接")
            end = time.monotonic() + min(_LOCK_WAIT_SECONDS, deadline.usable())
        while True:
            if deadline is not None and deadline.usable() <= 0:
                _deadline_failure("连接")
            try:
                fd = os.open(self.lock_path, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
                os.write(fd, json.dumps({"pid": os.getpid(), "ts": time.time()}).encode("utf-8"))
                os.close(fd)
                self.acquired = True
                return
            except FileExistsError:
                stale = False
                try:
                    age = time.time() - os.path.getmtime(self.lock_path)
                    with open(self.lock_path, "r", encoding="utf-8") as f:
                        raw = json.loads(f.read() or "{}")
                    if age > _LOCK_STALE_SECONDS or not _pid_alive(raw.get("pid")):
                        stale = True
                except Exception:
                    stale = True  # 坏锁当没锁
                if stale:
                    try:
                        os.unlink(self.lock_path)
                    except OSError:
                        pass
                    continue
                if (time.monotonic() if deadline is not None else time.time()) >= end:
                    if deadline is not None and deadline.usable() <= 0:
                        _deadline_failure("连接")
                    _err_ctx("imap_busy", "别的操作占着", "连接")
                sleep_for = 0.25
                if deadline is not None:
                    sleep_for = min(sleep_for, max(0.0, deadline.usable()))
                time.sleep(sleep_for)

    def release(self):
        if not self.acquired:
            return
        self.acquired = False
        try:
            os.unlink(self.lock_path)
        except OSError:
            pass

    def __enter__(self):
        self.acquire()
        return self

    def __exit__(self, *exc):
        self.release()
        return False


def _throttle_login(login_path, deadline=None):
    """两次登录之间至少 MIN_LOGIN_GAP 秒（实测 1 分钟约 12 次登录就触发亿邮限流）。"""
    last = 0.0
    try:
        with open(login_path, "r", encoding="utf-8") as f:
            raw = json.loads(f.read() or "{}")
        last = float(raw.get("login_ts") or 0)
    except Exception:
        last = 0.0
    wait = MIN_LOGIN_GAP - (time.time() - last)
    if deadline is not None:
        if deadline.usable() <= 0:
            _deadline_failure("连接")
        if wait > deadline.usable():
            _err_ctx("imap_busy", "登录间隔保护", "连接")
    if wait > 0:
        time.sleep(wait)
    if deadline is not None and deadline.usable() <= 0:
        _deadline_failure("连接")


def _mark_login(login_path):
    try:
        with open(login_path, "w", encoding="utf-8") as f:
            json.dump({"login_ts": time.time()}, f)
    except OSError:
        pass


def _resolve_imap_proxy(section, top_level=_UNSET):
    """解析 imap 代理。账号 imap.proxy > 顶层 imap_proxy > 默认；false 关闭。
    只支持 http://host[:port]，任何异常形态在触网前 bad_config，且不回显 URL。"""
    if "proxy" in section:
        raw = section.get("proxy")
    elif top_level is not _UNSET:
        raw = top_level
    else:
        raw = DEFAULT_IMAP_PROXY
    if raw is False:
        return None
    bad = "imap 代理只支持 http://host[:port] 或 false（不回显配置内容；不支持认证/https/socks5）"
    if not isinstance(raw, str) or not raw.strip():
        _err("bad_config", bad)
    text = raw.strip()
    if re.search(r"[\s\r\n]", text):
        _err("bad_config", bad)
    match = re.fullmatch(r"http://([^/?#]+)/?", text, re.IGNORECASE)
    if match is None:
        _err("bad_config", bad)
    authority = match.group(1)
    if "@" in authority:
        _err("bad_config", bad)
    if authority.startswith("["):
        inner = re.fullmatch(r"\[([0-9A-Fa-f:.]+)\](?::(\d+))?", authority)
        if inner is None:
            _err("bad_config", bad)
        host, port_text = inner.group(1), inner.group(2)
    else:
        if authority.count(":") > 1:
            _err("bad_config", bad)
        if ":" in authority:
            host, port_text = authority.rsplit(":", 1)
        else:
            host, port_text = authority, None
        if not host or "[" in host or "]" in host:
            _err("bad_config", bad)
    if not host or re.search(r"[\r\n]", host):
        _err("bad_config", bad)
    if port_text is None:
        port = 80
    elif port_text.isdigit() and 1 <= int(port_text) <= 65535:
        port = int(port_text)
    else:
        _err("bad_config", bad)
    return host, port


def _retry_state_dir():
    raw = os.environ.get(RETRY_STATE_DIR_ENV)
    return raw if raw and raw.strip() else tempfile.gettempdir()


def _retry_fingerprint(action, account_name, section, folder, limit, criterion):
    """不含密码、邮件内容，也不把原始账号写进文件名。"""
    payload = {
        "action": action,
        "account": str(account_name),
        "user": str(section.get("user") or ""),
        "host": str(section.get("host") or ""),
        "port": _int(section.get("port"), 993 if section.get("ssl", True) else 143),
        "ssl": bool(section.get("ssl", True)),
        "folder": str(folder),
        "limit": int(limit),
        "criterion": str(criterion),
    }
    blob = json.dumps(payload, sort_keys=True, ensure_ascii=True, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(blob).hexdigest()[:32]


def _retry_marker_context(action, account_name, section, folder, limit, criterion):
    fingerprint = _retry_fingerprint(action, account_name, section, folder, limit, criterion)
    return {
        "fingerprint": fingerprint,
        "path": os.path.join(_retry_state_dir(), "charlie-email-retry-%s.json" % fingerprint),
    }


def _cleanup_expired_retry_markers():
    directory = _retry_state_dir()
    try:
        names = os.listdir(directory)
    except OSError:
        return
    now = time.time()
    for name in names:
        if not (name.startswith("charlie-email-retry-") and name.endswith(".json")):
            continue
        path = os.path.join(directory, name)
        try:
            with open(path, "r", encoding="utf-8") as f:
                raw = json.load(f)
            if isinstance(raw, dict) and float(raw.get("expires", 0)) <= now:
                os.unlink(path)
        except Exception:
            pass


def _arm_retry_fallback(retry_ctx, first_error_code, first_response_type, fetch_mode):
    """写一次性标记。成功 True，写失败 False（不覆盖原始 IMAP 错误）。"""
    if not retry_ctx:
        return None
    try:
        directory = _retry_state_dir()
        os.makedirs(directory, exist_ok=True)
        now = time.time()
        payload = {
            "v": RETRY_MARKER_VERSION,
            "created": now,
            "expires": now + RETRY_MARKER_TTL_S,
            "first_error_code": str(first_error_code),
            "first_response_type": str(first_response_type),
            "fetch_mode": str(fetch_mode),
        }
        fd, tmp = tempfile.mkstemp(prefix=".charlie-retry-", suffix=".tmp", dir=directory)
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                json.dump(payload, f)
            os.replace(tmp, retry_ctx["path"])
        except Exception:
            try:
                os.unlink(tmp)
            except OSError:
                pass
            raise
        _cleanup_expired_retry_markers()
        return True
    except Exception:
        return False


def _consume_retry_marker(retry_ctx):
    """第二个 helper 在连接前消费标记；匹配且未过期才返回 True。"""
    if not retry_ctx:
        return False
    path = retry_ctx["path"]
    try:
        with open(path, "r", encoding="utf-8") as f:
            raw = json.load(f)
    except Exception:
        return False
    valid = (
        isinstance(raw, dict)
        and raw.get("v") == RETRY_MARKER_VERSION
        and float(raw.get("expires", 0)) > time.time()
    )
    try:
        os.unlink(path)
    except OSError:
        pass
    if valid:
        _cleanup_expired_retry_markers()
    return valid


def _maybe_arm_batch_retry(retry_ctx, code):
    """只有 list 的整批请求、且 FETCH 已发出才尝试武装；未尝试时 _ARMED 保持 None。"""
    global _ARMED
    if not retry_ctx:
        return
    if _DIAG.get("fetch_mode") != "batch" or _DIAG.get("fetch_issued") is not True:
        return
    _ARMED = _arm_retry_fallback(
        retry_ctx, code, _DIAG.get("last_response_type") or "NONE", _DIAG.get("fetch_mode")
    )


def _fetch_trace_begin(mode):
    global _DIAG
    _DIAG = {
        "fetch_mode": mode,
        "fetch_issued": False,
        "last_response_type": "NONE",
        "fetch_responses_seen": 0,
    }


def _note_response_line(line, tagpre=""):
    """只从响应起始行提取类型；literal 字节（read）绝不经过这里。"""
    global _DIAG
    if not _DIAG:
        return
    text = line.decode("ascii", "ignore") if isinstance(line, bytes) else str(line or "")
    text = text.rstrip("\r\n")
    word = None
    unmarked = False
    match = re.match(r"^\*\s*(?:\d+\s+)?([A-Za-z]+)", text)
    if match is not None:
        word = match.group(1).upper()
        unmarked = True
    elif text.startswith("+"):
        word = "CONTINUATION"
    elif tagpre:
        match = re.match(r"^%s\d+\s+([A-Za-z]+)" % re.escape(str(tagpre)), text)
        if match is not None:
            word = match.group(1).upper()
    if word is None:
        return
    _DIAG["last_response_type"] = word if word in _RESPONSE_TYPE_ALLOWLIST else "OTHER"
    if word == "FETCH" and unmarked:
        _DIAG["fetch_responses_seen"] += 1


def _tracked_fetch(client, seqset, spec, mode, trace_started=False, use_uid=False):
    """替换全部 FETCH 调用点；成功清掉 _DIAG，失败保留给失败 JSON。"""
    global _DIAG
    if not trace_started:
        _fetch_trace_begin(mode)
    _DIAG["fetch_issued"] = True
    if use_uid:
        result = client.uid("FETCH", seqset, spec)
    else:
        result = client.fetch(seqset, spec)
    _DIAG = {}
    return result


class _ConnectMixin:
    """受控客户端：连接阶段每次 I/O 前重设剩余超时，并以 readline 记录响应类型。"""

    _control = None

    def _create_socket(self, timeout):
        return self._control.create_socket(self)

    def readline(self):
        self._control.before_io(self)
        line = super().readline()
        self._control.note_line(line, getattr(self, "tagpre", ""))
        return line

    def read(self, size):
        self._control.before_io(self)
        return super().read(size)

    def send(self, data):
        self._control.before_io(self)
        return super().send(data)


class _ConnectControl:
    """逐地址共享预算的建连控制。DNS 在预算之外，从 getaddrinfo 返回后开始算。"""

    def __init__(self, host, port, timeout, use_ssl, deadline, proxy):
        self.host = host
        self.port = port
        self.timeout = timeout
        self.use_ssl = use_ssl
        self.deadline = deadline
        self.proxy = proxy
        self.route = "direct"
        self.direct_end = None
        self.proxy_end = None
        self.tracked = []
        self.connect_phase = True

    def note_track(self, sock):
        self.tracked.append(sock)

    def close_tracked(self):
        for sock in self.tracked:
            try:
                sock.close()
            except Exception:
                pass
        self.tracked = []

    def end_connect_phase(self):
        self.connect_phase = False
        self.tracked = []

    def global_usable(self):
        return self.deadline.usable() if self.deadline is not None else float("inf")

    def route_remaining(self):
        if self.route == "direct" and self.direct_end is not None:
            return self.direct_end - time.monotonic()
        if self.route == "proxy" and self.proxy_end is not None:
            return self.proxy_end - time.monotonic()
        return None

    def address_wait(self):
        candidates = [float(self.timeout), self.global_usable()]
        remaining = self.route_remaining()
        if remaining is not None:
            candidates.append(remaining)
        return min(candidates)

    # io_timeout 与 address_wait 同口径：每次 I/O 前取三者最小值。
    io_timeout = address_wait

    def before_io(self, client):
        if not self.connect_phase:
            return
        if self.deadline is None:
            # 无预算直连保持 create_connection 的逐步超时语义，不动套接字；
            # 无预算代理只有一条共享窗口，每次 I/O 前按该窗口剩余重设。
            if self.route != "proxy" or self.proxy_end is None:
                return
            remaining = self.proxy_end - time.monotonic()
        else:
            remaining = self.global_usable()
            route_remaining = self.route_remaining()
            if route_remaining is not None:
                remaining = min(remaining, route_remaining)
        if remaining <= 0:
            raise socket.timeout("connect timed out")
        try:
            client.sock.settimeout(remaining)
        except Exception:
            pass

    def note_line(self, line, tagpre=""):
        _note_response_line(line, tagpre)

    def _close(self, sock):
        try:
            sock.close()
        except Exception:
            pass
        if sock in self.tracked:
            self.tracked.remove(sock)

    def _connect_addresses(self, infos):
        last_error = None
        for af, socktype, proto, _canon, sa in infos:
            wait = self.address_wait()
            if wait <= 0:
                break
            sock = None
            try:
                sock = socket.socket(af, socktype, proto)
                self.note_track(sock)
                sock.setblocking(False)
                rc = sock.connect_ex(sa)
            except OSError as exc:
                last_error = exc
                self._close(sock)
                continue
            in_progress = (0, errno.EINPROGRESS, errno.EWOULDBLOCK, getattr(errno, "EALREADY", 10037), 10035)
            if rc not in in_progress:
                last_error = OSError(rc, os.strerror(rc))
                self._close(sock)
                continue
            if rc != 0:
                end = time.monotonic() + wait
                while True:
                    remaining = min(end - time.monotonic(), self.global_usable())
                    route_remaining = self.route_remaining()
                    if route_remaining is not None:
                        remaining = min(remaining, route_remaining)
                    if remaining <= 0:
                        last_error = socket.timeout("connect timed out")
                        self._close(sock)
                        break
                    try:
                        _r, w, x = select.select([], [sock], [sock], remaining)
                    except OSError as exc:
                        if exc.errno == errno.EINTR:
                            continue
                        last_error = exc
                        self._close(sock)
                        break
                    if not w and not x:
                        last_error = socket.timeout("connect timed out")
                        self._close(sock)
                        break
                    try:
                        so_error = sock.getsockopt(socket.SOL_SOCKET, socket.SO_ERROR)
                    except OSError as exc:
                        last_error = exc
                        self._close(sock)
                        break
                    if so_error == 0:
                        rc = 0
                        break
                    last_error = OSError(so_error, os.strerror(so_error))
                    self._close(sock)
                    break
                if rc != 0:
                    continue
            io = self.io_timeout()
            if io <= 0:
                last_error = socket.timeout("connect timed out")
                self._close(sock)
                continue
            try:
                sock.setblocking(True)
                sock.settimeout(io)
            except OSError as exc:
                last_error = exc
                self._close(sock)
                continue
            return sock
        raise last_error if last_error is not None else socket.timeout("no address attempted")

    def _recv_byte(self, sock):
        remaining = self.io_timeout()
        if remaining <= 0:
            raise socket.timeout("connect timed out")
        sock.settimeout(remaining)
        data = sock.recv(1)
        if not data:
            raise OSError("proxy closed")
        return data

    def _recv_line(self, sock, used):
        buf = bytearray()
        while used < 16384:
            buf.extend(self._recv_byte(sock))
            used += 1
            if len(buf) >= 2 and buf[-2:] == b"\r\n":
                return bytes(buf), used
        raise OSError("proxy response header too large")

    def _proxy_tunnel(self, sock):
        try:
            if re.search(r"[\r\n]", self.host):
                raise OSError("invalid proxy authority")
            authority = "[%s]:%d" % (self.host, self.port) if ":" in self.host else "%s:%d" % (self.host, self.port)
            request = (
                "CONNECT %s HTTP/1.1\r\nHost: %s\r\nProxy-Connection: Keep-Alive\r\n\r\n"
                % (authority, authority)
            )
            sock.sendall(request.encode("ascii"))
            used = 0
            status, used = self._recv_line(sock, used)
            parts = status.decode("ascii", "ignore").strip().split()
            if len(parts) < 2 or not parts[0].upper().startswith("HTTP/") or not parts[1].isdigit():
                raise OSError("bad proxy response")
            if not 200 <= int(parts[1]) < 300:
                raise OSError("proxy refused CONNECT")
            while True:
                line, used = self._recv_line(sock, used)
                if line == b"\r\n":
                    break
            return sock
        except Exception:
            self._close(sock)
            raise

    def create_socket(self, client):
        if self.route == "proxy":
            if self.proxy is None:
                raise OSError("proxy disabled")
            proxy_host, proxy_port = self.proxy
            infos = socket.getaddrinfo(proxy_host, proxy_port, 0, socket.SOCK_STREAM)
            if self.deadline is None:
                self.proxy_end = time.monotonic() + self.timeout
            sock = self._proxy_tunnel(self._connect_addresses(infos))
        elif self.deadline is None:
            # 无预算直连：逐字保持 create_connection 的语义。
            sock = socket.create_connection((self.host, self.port), self.timeout)
            self.note_track(sock)
        else:
            infos = socket.getaddrinfo(self.host, self.port, 0, socket.SOCK_STREAM)
            if self.proxy is not None:
                self.direct_end = time.monotonic() + PROXY_DIRECT_SHARE * max(0.0, self.deadline.usable())
            sock = self._connect_addresses(infos)
        if self.use_ssl:
            try:
                context = getattr(client, "ssl_context", None) or ssl.create_default_context()
                return context.wrap_socket(sock, server_hostname=self.host)
            except Exception:
                self._close(sock)
                raise
        return sock


def _build_tracked_client(control, configured_timeout):
    base = imaplib.IMAP4_SSL if control.use_ssl else imaplib.IMAP4
    cls = type("_CharlieIMAP4", (_ConnectMixin, base), {"_control": control})
    client = cls(control.host, control.port, timeout=configured_timeout)
    control.end_connect_phase()
    return client


def _proxy_qualifies(exc):
    """只把登录前的 TCP 超时/被拒交给代理；DNS、TLS、IMAP 层错误不换路。"""
    if isinstance(exc, (socket.gaierror, ssl.SSLError, imaplib.IMAP4.error)):
        return False
    return isinstance(exc, (socket.timeout, ConnectionRefusedError))


def _raise_connect_failure(exc, step=None):
    if isinstance(exc, socket.timeout):
        reason = "连接超时"
    elif isinstance(exc, imaplib.IMAP4.abort):
        reason = "服务器断开连接"
    elif isinstance(exc, imaplib.IMAP4.error):
        reason = "服务器拒绝"
    else:
        reason = "连接中断"
    _err_ctx("imap_connect_failed", reason, step or _CTX.get("step") or "连接")


def _report_proxy_route():
    try:
        print(json.dumps({"info": "imap_connection_route", "route": "proxy"}), file=sys.stderr)
    except Exception:
        pass


def _connect_imap(section, deadline=None, imap_proxy=_UNSET):
    global _ROUTE
    host = str(section.get("host") or "").strip()
    port = _int(section.get("port"), 993 if section.get("ssl", True) else 143)
    user = str(section.get("user") or "").strip()
    password = str(section.get("password") or "")
    timeout = _int(section.get("timeout"), DEFAULT_TIMEOUT)
    _lock_path, login_path = _guard_paths(host)
    _CTX["step"] = "连接"
    _throttle_login(login_path, deadline)
    connect_timeout = timeout if deadline is None else max(0.05, min(timeout, deadline.usable()))
    try:
        if deadline is not None and deadline.usable() <= 0:
            _deadline_failure("连接")
        proxy = imap_proxy
        if proxy is _UNSET:
            proxy = _resolve_imap_proxy(section)
        control = _ConnectControl(host, port, connect_timeout, bool(section.get("ssl", True)), deadline, proxy)
        try:
            client = _build_tracked_client(control, connect_timeout)
        except Exception as direct_exc:
            if (
                proxy is not None
                and _proxy_qualifies(direct_exc)
                and (deadline is None or deadline.usable() > 0)
            ):
                _report_proxy_route()
                control.route = "proxy"
                # 直连残留的 socket 不能带进代理路由（设计 §3.3）。
                control.close_tracked()
                try:
                    client = _build_tracked_client(control, connect_timeout)
                except Exception:
                    control.close_tracked()
                    _ROUTE = {"proxy_attempted": True, "last_connection_route": "proxy"}
                    _raise_connect_failure(direct_exc)
            else:
                control.close_tracked()
                _ROUTE = {"proxy_attempted": False, "last_connection_route": "direct"}
                _raise_connect_failure(direct_exc)
        # 构造成功的路由先落字段，登录被拒时也一样带正确路由。
        _ROUTE = {"proxy_attempted": control.route == "proxy", "last_connection_route": control.route}
        _begin_step(client, timeout, deadline, "登录")
        client.login(user, password)
        _mark_login(login_path)
        # 网易 163/126 要求登录后先发 IMAP ID，否则 SELECT INBOX 会失败。
        if host.lower().endswith((".163.com", ".126.com")):
            _begin_step(client, timeout, deadline, "登录")
            client.xatom(
                "ID",
                '("name" "charlie" "version" "1.0" "vendor" "charlie")',
            )
        return client
    except _SessionFailure:
        raise
    except (imaplib.IMAP4.error, OSError, socket.timeout) as exc:
        # 只回固定原因，不回原始异常文本：某些服务器会把用户名/密码回显在错误里。
        if isinstance(exc, socket.timeout):
            reason = "连接超时"
        elif isinstance(exc, imaplib.IMAP4.abort):
            reason = "服务器断开连接"
        elif isinstance(exc, OSError):
            reason = "连接中断"
        else:
            reason = "服务器拒绝"
        _err_ctx("imap_connect_failed", reason, _CTX.get("step") or "连接")


def _fetch_uids(client, criterion):
    """UID SEARCH 回的是真 UID，不是邮箱序号。"""
    typ, data = client.uid("SEARCH", None, criterion)
    if typ != "OK":
        _err_ctx("imap_search_failed", "服务器拒绝", "搜索")
    return (data[0] or b"").decode("ascii", "ignore").split()


def _fetch_message(client, uid):
    # BODY.PEEK[] 不依赖服务器隐式标 \\Seen；显式标已读由 cmd_read 用 UID STORE 完成。
    typ, data = _tracked_fetch(client, uid, "(BODY.PEEK[])", "single", use_uid=True)
    if typ != "OK" or not data or not isinstance(data[0], tuple) or data[0][1] is None:
        if typ != "OK":
            reason = "服务器拒绝"
        else:
            reason = "数据读不懂"
        hint = ""
        if "message-set" in str(data):
            # 亿邮限流期的整体拒绝（连单封都回 NO parser message-set failed）：
            # 不是命令拼错，别换语法重试，等 5-10 分钟（见 eyou-server-quirks.md）。
            hint = "（单封也报这个错时，通常是账号处于限流状态，等 5-10 分钟再试，不要连续重试）"
        suffix = "IMAP 取邮件失败（uid %s）%s" % (uid, hint)
        _err_ctx("imap_fetch_failed", reason, "取信", suffix=suffix)
    return email.message_from_bytes(data[0][1], policy=email.policy.default)


def _fetch_flags(client, uid):
    # 真实状态只认 IMAP 服务器的 FLAGS，不能用 RFC822 头里的 Flags（那是发件人塞的）。
    typ, data = _tracked_fetch(client, uid, "(FLAGS)", "single", use_uid=True)
    if typ != "OK" or not data:
        _err_ctx("imap_fetch_failed", "服务器拒绝", "取信", suffix="IMAP 取邮件状态失败（uid %s）" % uid)
    for item in data:
        envelope = item[0] if isinstance(item, tuple) and item else item
        if _flags_seen(envelope):
            return True
    return False


def _header_text(value):
    """头字段统一取字符串并去掉首尾空白；缺失返回空字符串（不是 None）。"""
    if value is None:
        return ""
    return str(value).strip()


def _summary(msg, uid, folder, seen, has_attachments=None):
    return {
        "uid": uid,
        "folder": folder,
        "subject": _decode_header(msg.get("Subject")),
        "from": _addresses(msg.get("From")),
        "to": _addresses(msg.get("To")),
        "date": str(msg.get("Date") or ""),
        "seen": seen,
        # list 传 BODYSTRUCTURE 精确值或 Content-Type 兜底值；read 不传，从完整 msg 算。
        "has_attachments": _has_attachments(msg) if has_attachments is None else bool(has_attachments),
        # Message-ID / In-Reply-To 是原始头（含尖括号），直接 strip，不做地址解码。
        "message_id": _header_text(msg.get("Message-ID")),
        "in_reply_to": _header_text(msg.get("In-Reply-To")),
    }


# 响应行开头仍是邮箱序号：imaplib._get_response 把 `* 3 FETCH (...)` 拼成 b'3 (...)'。
# UID FETCH 的序号只用来识别响应边界，分组要按括号里的 UID；字面量 item[1] 永不参与识别。
_FETCH_SEQ_RE = re.compile(rb"^(\d+)\s+\(")
_FETCH_UID_RE = re.compile(rb"(?:^|[\s(])UID\s+(\d+)(?=\s|\))", re.IGNORECASE)


def _envelope_of(item):
    return item[0] if isinstance(item, tuple) and item else item


def _group_fetch_items(data, requested):
    """把一次批量 UID FETCH 的响应按括号里的 UID 分组。返回 ({uid: items}, 需单封回退的 uid 集合)。"""
    groups = {}
    malformed = set()
    current = None
    discard = False
    for item in data or []:
        envelope = _envelope_of(item)
        match = _FETCH_SEQ_RE.match(envelope) if isinstance(envelope, bytes) else None
        if match is not None:
            uid_match = _FETCH_UID_RE.search(envelope) if isinstance(envelope, bytes) else None
            uid = uid_match.group(1).decode("ascii", "ignore") if uid_match is not None else ""
            if not uid or uid not in requested:
                # 服务器回了没请求/没有 UID 的项：整项丢弃，直到下一个合法 UID 出现。
                current, discard = None, True
                continue
            discard = False
            if uid in groups and any(
                isinstance(it, tuple) and len(it) > 1 and it[1] is not None for it in groups[uid]
            ):
                # 同一封出现两个头字面量：格式异常，整封走单封路径。
                malformed.add(uid)
            groups.setdefault(uid, []).append(item)
            current = uid
            continue
        if discard or current is None:
            continue
        groups[current].append(item)
    for uid, items in groups.items():
        if not any(isinstance(it, tuple) and len(it) > 1 and it[1] is not None for it in items):
            malformed.add(uid)
    return groups, malformed


def _flags_state(items):
    """seen / unseen / absent。absent 表示服务器没回 FLAGS 字段，必须补取。
    只看 BODY[ 或 BODYSTRUCTURE 之前的前段，避免结构文本里的 FLAGS 被误认。"""
    found = False
    for item in items:
        envelope = _envelope_of(item)
        if not isinstance(envelope, bytes):
            continue
        lowered = envelope.lower()
        cuts = [p for p in (lowered.find(b"body["), lowered.find(b"bodystructure")) if p >= 0]
        prefix = envelope[:min(cuts)] if cuts else envelope
        match = _FLAGS_RE.search(prefix)
        if match is None:
            continue
        found = True
        if _SEEN_RE.search(match.group(1)) is not None:
            return "seen"
    return "unseen" if found else "absent"


def _fetch_one_legacy(client, uid, folder, configured_timeout, deadline):
    """逐封 UID FETCH 只取头 + BODYSTRUCTURE，缺字段也不下载整封。失败返回 None（计一次 fetch_failed）。"""
    try:
        _begin_step(client, configured_timeout, deadline, "取信")
        typ, data = _tracked_fetch(client, uid, _LIST_FETCH, "single", use_uid=True)
        if typ != "OK" or not data:
            return None
        header_item = next(
            (item for item in data if isinstance(item, tuple) and len(item) > 1 and item[1] is not None),
            None,
        )
        if header_item is None:
            return None
        msg = email.message_from_bytes(header_item[1], policy=email.policy.default)
        attachments = _bodystructure_has_attachments(data)
        if attachments is None:
            # 解析不出也不下载整封：用顶层 Content-Type 兜底估。
            attachments = _header_has_attachments(msg)
        _begin_step(client, configured_timeout, deadline, "取信")
        seen = _fetch_flags(client, uid)
        uid_text = uid.decode("ascii", "ignore") if isinstance(uid, bytes) else str(uid)
        return _summary(msg, uid_text, folder, seen, has_attachments=attachments)
    except _SessionFailure:
        raise
    except (socket.timeout, imaplib.IMAP4.abort, OSError) as exc:
        raise _session_failure_from(exc, "取信")
    except imaplib.IMAP4.error as exc:
        if getattr(client, "state", None) != "SELECTED":
            raise _session_failure_from(exc, "取信")
        return None
    except EmailError:
        return None


def _resolve_message(client, uid, folder, groups, malformed, configured_timeout, deadline):
    """优先复用批量结果，只补确实缺的 FLAGS；任何情况下都不下载整封。"""
    uid_text = uid.decode("ascii", "ignore") if isinstance(uid, bytes) else str(uid)
    items = groups.get(uid_text)
    if LIST_BATCH_SIZE == 1 or items is None or uid_text in malformed:
        return _fetch_one_legacy(client, uid, folder, configured_timeout, deadline)
    header_item = next(
        (item for item in items if isinstance(item, tuple) and len(item) > 1 and item[1] is not None),
        None,
    )
    if header_item is None:
        return _fetch_one_legacy(client, uid, folder, configured_timeout, deadline)
    state = _flags_state(items)
    if state == "absent":
        _begin_step(client, configured_timeout, deadline, "取信")
        seen = _fetch_flags(client, uid)
    else:
        seen = state == "seen"
    msg = email.message_from_bytes(header_item[1], policy=email.policy.default)
    attachments = _bodystructure_has_attachments(items)
    if attachments is None:
        attachments = _header_has_attachments(msg)
    return _summary(msg, uid_text, folder, seen, has_attachments=attachments)


def _fetch_batch(client, seqs, configured_timeout, deadline, retry_ctx=None):
    """一次 FETCH 取一批。整批被拒/空结果返回空分组，让逐封层回退；会话故障上抛。"""
    if LIST_BATCH_SIZE == 1 or (retry_ctx and retry_ctx.get("force_single")):
        return {}, set()
    seqset = ",".join(seqs)
    mode = "batch" if "," in seqset else "single"
    # begin 必须在 _begin_step 之前：预算在发出 FETCH 前耗尽时也要记下本次的模式。
    _fetch_trace_begin(mode)
    _begin_step(client, configured_timeout, deadline, "取信")
    try:
        typ, data = _tracked_fetch(client, seqset, _LIST_FETCH_BATCH, mode, trace_started=True, use_uid=True)
    except _SessionFailure:
        raise
    except (socket.timeout, imaplib.IMAP4.abort, OSError) as exc:
        _maybe_arm_batch_retry(retry_ctx, _session_reason(exc)[0])
        raise _session_failure_from(exc, "取信")
    except imaplib.IMAP4.error as exc:
        if getattr(client, "state", None) != "SELECTED":
            _maybe_arm_batch_retry(retry_ctx, _session_reason(exc)[0])
            raise _session_failure_from(exc, "取信")
        return {}, set()
    if typ != "OK" or not data:
        return {}, set()
    return _group_fetch_items(data, set(seqs))


def cmd_list(args, account_name, account, default_name, deadline=None, imap_proxy=_UNSET):
    global _RETRY
    _set_ctx("list", account_name, account, default_name)
    section, _host, _user, _password = _section(account, "imap")
    # 代理配置在这里解析（触网前），send 不经过这里，账号 proxy 写错不会挡住发信。
    proxy = _resolve_imap_proxy(section, imap_proxy)
    folder = args.folder or str(section.get("folder") or "INBOX")
    limit = min(max(1, args.limit), MAX_LIST)
    configured_timeout = _int(section.get("timeout"), DEFAULT_TIMEOUT)
    # 时间条件在连接邮箱前就校验，非法输入返回结构化错误，不碰 IMAP。
    criteria = []
    if getattr(args, "since", None):
        criteria.append("SINCE " + _imap_search_date(args.since, "--since"))
    if getattr(args, "before", None):
        criteria.append("BEFORE " + _imap_search_date(args.before, "--before"))
    if args.unread_only:
        criteria.append("UNSEEN")
    criterion = " ".join(criteria) if criteria else "ALL"
    retry_ctx = _retry_marker_context("list", account_name, section, folder, limit, criterion)
    client = None
    # 串行保护包住整个会话（连接→取数→关闭），同一 host 绝不并发两条 IMAP 连接。
    guard = _ImapSessionGuard(str(section.get("host") or "").strip())
    guard.acquire(deadline)
    force_single = False
    try:
        # 同一个 host 的读+删在文件锁内，第二个进程在这里消费一次性标记。
        force_single = _consume_retry_marker(retry_ctx)
        if force_single:
            _RETRY = {"retried_with": "single", "previous_fetch_mode": "batch"}
        retry_ctx["force_single"] = force_single
        client = _connect_imap(section, deadline, proxy)
        _begin_step(client, configured_timeout, deadline, "选文件夹")
        try:
            typ, sel_data = client.select(folder, readonly=not args.unread_only)
        except _SessionFailure:
            raise
        except imaplib.IMAP4.abort as exc:
            raise _session_failure_from(exc, "选文件夹")
        except (socket.timeout, OSError) as exc:
            raise _session_failure_from(exc, "选文件夹")
        except imaplib.IMAP4.error as exc:
            # SELECT 被 tagged BAD 拒绝时 state 仍是登录后的 AUTH/已 SELECTED；变了才是会话断开。
            _tagged_bad(exc, client, "选文件夹", "imap_folder_failed", ("AUTH", "SELECTED"))
        if typ != "OK":
            _err_ctx("imap_folder_failed", "服务器拒绝", "选文件夹")
        # EXISTS 计数留着判「搜索回空」可不可信：ALL 条件下信箱有信就绝不该空。
        exists = 0
        try:
            exists = int((sel_data[0] or b"0").decode("ascii", "ignore") or "0")
        except (TypeError, ValueError, IndexError, AttributeError):
            exists = 0
        _begin_step(client, configured_timeout, deadline, "搜索")
        try:
            uids = _fetch_uids(client, criterion)
        except _SessionFailure:
            raise
        except imaplib.IMAP4.abort as exc:
            raise _session_failure_from(exc, "搜索")
        except (socket.timeout, OSError) as exc:
            raise _session_failure_from(exc, "搜索")
        except imaplib.IMAP4.error as exc:
            # tagged BAD 时 state 仍是 SELECTED；变了才是会话断开。
            _tagged_bad(exc, client, "搜索", "imap_search_failed", ("SELECTED",))
        # 搜索空但信箱明明有信（ALL 一定该有结果）：不能当「没有邮件」报出去。
        if not uids and criterion == "ALL" and exists > 0:
            _err(
                "imap_search_empty_suspect",
                "IMAP 搜索回了空，但 %s 里有 %d 封信：这是取不到，不是没有邮件（可能在限流，等 5-10 分钟再试）" % (folder, exists),
            )
        # 先按 UID 倒序（新邮件在前），一次取一批；上限防刷屏。
        shown = []
        fetch_failed = 0
        scan = list(reversed(uids))
        pos = 0
        while pos < len(scan):
            if len(shown) >= limit:
                break
            # 一封都没取到、失败次数已够一轮的量：剩下的信箱没必要再翻。
            if not shown and fetch_failed >= limit:
                break
            take = min(LIST_BATCH_SIZE, limit - len(shown), len(scan) - pos)
            if force_single:
                # 只改本次局部开关：逐封走 _fetch_one_legacy，不改导入期 LIST_BATCH_SIZE。
                take = 1
            if not shown:
                take = min(take, limit - fetch_failed)
            if take <= 0:
                break
            batch = scan[pos:pos + take]
            pos += take
            seqs = [u.decode("ascii", "ignore") if isinstance(u, bytes) else str(u) for u in batch]
            groups, malformed = _fetch_batch(client, seqs, configured_timeout, deadline, retry_ctx)
            for uid in batch:
                try:
                    row = _resolve_message(client, uid, folder, groups, malformed, configured_timeout, deadline)
                except _SessionFailure:
                    raise
                except (socket.timeout, imaplib.IMAP4.abort, OSError) as exc:
                    raise _session_failure_from(exc, "取信")
                except imaplib.IMAP4.error as exc:
                    if getattr(client, "state", None) != "SELECTED":
                        raise _session_failure_from(exc, "取信")
                    fetch_failed += 1
                    continue
                except EmailError:
                    fetch_failed += 1
                    continue
                if row is None:
                    fetch_failed += 1
                else:
                    shown.append(row)
        # 取不到≠没有（2026-12-10 审查：FETCH 全被拒时旧代码吞异常回 ok:true count:0，
        # 巡检把 0 当「无新增」静默漏报）。一封都没拿到就报错，别回假空。
        if uids and not shown and fetch_failed > 0:
            _err_ctx(
                "imap_fetch_all_failed",
                "逐封都被拒或读不懂",
                "取信",
                suffix="搜索到 %d 封，一封都没取到。" % len(uids),
            )
        result = {
            "ok": True,
            "action": "list",
            **_account_fields(account_name, account, default_name),
            "folder": folder,
            "count": len(shown),
            "fetch_failed": fetch_failed,
            "messages": shown,
        }
        if force_single:
            result["fetch_retry"] = "single_after_batch"
        return result
    finally:
        _close_imap(client, deadline)
        guard.release()


def cmd_read(args, account_name, account, default_name, deadline=None, imap_proxy=_UNSET):
    _set_ctx("read", account_name, account, default_name)
    section, _host, _user, _password = _section(account, "imap")
    proxy = _resolve_imap_proxy(section, imap_proxy)
    if not _uid_valid(args.uid):
        _err("bad_uid", "uid 必须是数字（先 list 拿到 uid）")
    folder = args.folder or str(section.get("folder") or "INBOX")
    # peek=True（监控取正文专用）用 BODY.PEEK[] 且以只读方式打开文件夹，不落 \Seen。
    # 普通 read 保持原语义：用户主动读邮件会标已读。
    peek = bool(getattr(args, "peek", False))
    client = None
    # 串行保护包住整个会话（连接→取数→关闭），同一 host 绝不并发两条 IMAP 连接。
    guard = _ImapSessionGuard(str(section.get("host") or "").strip())
    guard.acquire(deadline)
    try:
        client = _connect_imap(section, deadline, proxy)
        configured_timeout = _int(section.get("timeout"), DEFAULT_TIMEOUT)
        _begin_step(client, configured_timeout, deadline, "选文件夹")
        try:
            typ, _data = client.select(folder, readonly=peek)
        except _SessionFailure:
            raise
        except imaplib.IMAP4.abort as exc:
            raise _session_failure_from(exc, "选文件夹")
        except (socket.timeout, OSError) as exc:
            raise _session_failure_from(exc, "选文件夹")
        except imaplib.IMAP4.error as exc:
            _tagged_bad(exc, client, "选文件夹", "imap_folder_failed", ("AUTH", "SELECTED"))
        if typ != "OK":
            _err_ctx("imap_folder_failed", "服务器拒绝", "选文件夹")
        _begin_step(client, configured_timeout, deadline, "取信")
        try:
            msg = _fetch_message(client, args.uid.strip())
            if not peek:
                # 显式 UID STORE 标已读；BODY.PEEK[] 只取正文，不靠服务器隐式标记。
                _begin_step(client, configured_timeout, deadline, "取信")
                typ, _store = client.uid("STORE", args.uid.strip(), "+FLAGS", "(\\Seen)")
                if typ != "OK":
                    _err_ctx(
                        "imap_fetch_failed", "服务器拒绝", "取信",
                        suffix="IMAP 标记已读失败（uid %s）" % args.uid.strip(),
                    )
            # 后续 I/O 前重查预算并重设 socket：前面 FETCH/STORE 慢成功时，
            # 沿用第一次的超时会让 FLAGS 再等一段旧超时，越过外层时限（05-r2 S1）。
            _begin_step(client, configured_timeout, deadline, "取信")
            out = _summary(msg, args.uid.strip(), folder, _fetch_flags(client, args.uid.strip()))
        except _SessionFailure:
            raise
        except imaplib.IMAP4.abort as exc:
            raise _session_failure_from(exc, "取信")
        except (socket.timeout, OSError) as exc:
            raise _session_failure_from(exc, "取信")
        except imaplib.IMAP4.error as exc:
            _tagged_bad(exc, client, "取信", "imap_fetch_failed", ("SELECTED",))
        # _body_of 只算一次：正文可能很长，别为了 truncated 重复走一遍。
        body = _body_of(msg)
        out["body"] = body[:MAX_BODY_CHARS]
        out["truncated"] = len(body) > MAX_BODY_CHARS
        out["attachments"] = _attachments(msg)
        return {
            "ok": True,
            "action": "read",
            **_account_fields(account_name, account, default_name),
            **out,
        }
    finally:
        _close_imap(client, deadline)
        guard.release()


def _close_imap(client, deadline=None):
    if client is None:
        return
    for name in ("close", "logout"):
        if deadline is not None:
            if deadline.usable() <= 0:
                break
            try:
                client.sock.settimeout(max(0.05, min(1.0, deadline.usable())))
            except Exception:
                pass
        try:
            getattr(client, name)()
        except Exception:
            pass


def cmd_accounts(cfg):
    """只列账号的公开信息，不连邮箱、不回凭据。"""
    accounts = _accounts(cfg)
    _name, _account, default_name = _select_account(cfg, None)
    rows = [_account_public(name, account, default_name) for name, account in accounts.items()]
    return {"ok": True, "action": "accounts", "count": len(rows), "accounts": rows}


def _open_smtp(section, host, port, timeout):
    if section.get("ssl", True):
        return smtplib.SMTP_SSL(host, port, timeout=timeout)
    server = smtplib.SMTP(host, port, timeout=timeout)
    # 企业邮箱常见 25/587 明文端口 + STARTTLS；失败时照常抛给上层收口。
    if section.get("starttls") is True or str(section.get("ssl", "")).lower() == "starttls":
        context = None
        if section.get("tls_insecure") is True or section.get("tls_seclevel") is not None:
            # 只给自签/弱证书的内网邮件服务器用；配置里显式打开，默认仍然校验证书。
            context = ssl.create_default_context()
            if section.get("tls_insecure") is True:
                context.check_hostname = False
                context.verify_mode = ssl.CERT_NONE
            level = section.get("tls_seclevel")
            if isinstance(level, int) and 0 <= level <= 5:
                context.set_ciphers("DEFAULT@SECLEVEL=%d" % level)
        server.ehlo()
        server.starttls(context=context)
        server.ehlo()
    return server


def cmd_send(args, account_name, account, default_name):
    section, _host, _user, _password = _section(account, "smtp")
    to = str(args.to or "").strip()
    if not to or "@" not in to:
        _err("bad_recipient", "send 要 to（一个收件人地址；不静默群发）")
    subject = str(args.subject or "")
    body = str(args.body or "")
    if not subject.strip():
        _err("bad_subject", "send 要 subject（主题）")
    if not body.strip():
        _err("bad_body", "send 要 body（正文）")
    allowed = section.get("allow_recipients")
    if isinstance(allowed, list) and allowed:
        if to.lower() not in [str(x).strip().lower() for x in allowed]:
            _err("recipient_not_allowed", "收件人不在这个账号的 smtp.allow_recipients 白名单里")
    host = str(section.get("host") or "").strip()
    port = _int(section.get("port"), 465 if section.get("ssl", True) else 25)
    user = str(section.get("user") or "").strip()
    password = str(section.get("password") or "")
    sender = str(section.get("from") or user).strip()
    timeout = _int(section.get("timeout"), DEFAULT_TIMEOUT)
    msg = email.message.EmailMessage()
    msg["From"] = sender
    msg["To"] = to
    msg["Subject"] = subject
    msg.set_content(body)
    try:
        server = _open_smtp(section, host, port, timeout)
        try:
            server.login(user, password)
            server.send_message(msg, from_addr=sender, to_addrs=[to])
        finally:
            try:
                server.quit()
            except Exception:
                pass
        return {
            "ok": True,
            "action": "send",
            **_account_fields(account_name, account, default_name),
            "to": to,
            "subject": subject,
            "sent": True,
        }
    except (smtplib.SMTPException, OSError, socket.timeout) as exc:
        _err("smtp_failed", "发信失败（%s）" % type(exc).__name__)


def main():
    parser = argparse.ArgumentParser(description="charlie email helper")
    parser.add_argument("--config", default=DEFAULT_CONFIG, help="email.json 路径（默认 ~/.allbot/dot/email.json）")
    parser.add_argument("--account", default=None, help="账号键/provider/label；不写用 default 账号")
    parser.add_argument("--budget-ms", default=None,
                        help="本次 list/read 的总时限（毫秒）；不传则不设总时限，保持逐步套接字超时")
    sub = parser.add_subparsers(dest="command", required=True)
    sub.add_parser("accounts", help="列出已配置的邮箱账号（不连接邮箱）")
    p_list = sub.add_parser("list")
    p_list.add_argument("--folder", default=None)
    p_list.add_argument("--limit", type=int, default=20)
    p_list.add_argument("--unread-only", action="store_true")
    p_list.add_argument("--since", default=None, help="起始日期 YYYY-MM-DD（IMAP SINCE）")
    p_list.add_argument("--before", default=None, help="截止日期（不含）YYYY-MM-DD（IMAP BEFORE）")
    p_read = sub.add_parser("read")
    p_read.add_argument("--uid", required=True)
    p_read.add_argument("--folder", default=None)
    p_read.add_argument("--peek", action="store_true", help="只读正文，不标已读（监控取正文用）")
    p_send = sub.add_parser("send")
    p_send.add_argument("--to", required=True)
    p_send.add_argument("--subject", required=True)
    p_send.add_argument("--body", required=True)
    args = parser.parse_args()

    budget_ms = _parse_budget_ms(getattr(args, "budget_ms", None))
    deadline = None
    try:
        cfg = _load_config(args.config)
        if args.command == "accounts":
            out = cmd_accounts(cfg)
        else:
            account_name, account, default_name = _select_account(cfg, args.account)
            if args.command == "list" or args.command == "read":
                # 只有 list/read 建 Deadline；accounts/send 完全忽略这个参数。
                if budget_ms is not None:
                    deadline = _Deadline(budget_ms)
            if args.command == "list":
                out = cmd_list(args, account_name, account, default_name, deadline,
                               imap_proxy=cfg.get("imap_proxy", _UNSET))
            elif args.command == "read":
                out = cmd_read(args, account_name, account, default_name, deadline,
                               imap_proxy=cfg.get("imap_proxy", _UNSET))
            else:
                out = cmd_send(args, account_name, account, default_name)
    except EmailError as exc:
        out = {"ok": False, "error": exc.code, "message": str(exc), **exc.fields}
    except socket.timeout as exc:
        # 网络层超时（imap.timeout 到点）：结构化报回来，让手知道是卡住不是坏参数。
        fields = _ctx_fields(_CTX.get("step") or "连接", "连接超时") if _CTX.get("action") else {}
        message = _error_message(fields) + "（socket.timeout）" if fields else "IMAP 操作超时（服务器没响应，可能是登录限流）：等几分钟再试，别连续重试"
        out = {"ok": False, "error": "imap_timeout", "message": message, **fields}
    except (imaplib.IMAP4.abort, OSError) as exc:
        reason = "服务器断开连接" if isinstance(exc, imaplib.IMAP4.abort) else "连接中断"
        if _CTX.get("action"):
            fields = _ctx_fields(_CTX.get("step") or "连接", reason)
            message = _error_message(fields) + "（%s）" % type(exc).__name__
            out = {"ok": False, "error": "imap_io_error", "message": message, **fields}
        else:
            out = {"ok": False, "error": "imap_io_error", "message": "IMAP 连接中断（%s）" % type(exc).__name__}
    except imaplib.IMAP4.error as exc:
        if _CTX.get("action"):
            fields = _ctx_fields(_CTX.get("step") or "连接", "服务器拒绝")
            message = _error_message(fields) + "（%s）" % type(exc).__name__
            out = {"ok": False, "error": "imap_error", "message": message, **fields}
        else:
            out = {"ok": False, "error": "imap_error", "message": "IMAP 报错（%s）" % type(exc).__name__}
    except Exception as exc:
        if _CTX.get("action"):
            fields = _ctx_fields(_CTX.get("step") or "连接", "程序内部错误")
            message = _error_message(fields) + "（%s）" % type(exc).__name__
            out = {"ok": False, "error": "unexpected", "message": message, **fields}
        else:
            out = {"ok": False, "error": "unexpected", "message": "邮箱操作失败（%s）" % type(exc).__name__}
    print(json.dumps(out, ensure_ascii=True))


if __name__ == "__main__":
    main()
