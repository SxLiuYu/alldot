#!/usr/bin/env python3
"""alldot email helper — IMAP 读取 + SMTP 发送，只用 Python 标准库。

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
IMAP 只标记已读（read），不删除、不移动邮件。list 只取头和 BODYSTRUCTURE
（不下载完整正文；BODYSTRUCTURE 解析不出时单封回退），支持 unread_only/folder/
limit、since/before（YYYY-MM-DD，转成 IMAP SINCE/BEFORE）；read 按 uid 取完整
正文并返回附件清单（文件名/大小/类型，不下载附件内容），send 只发纯文本，收件人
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
import html
import imaplib
import json
import os
import re
import smtplib
import socket
import ssl
import stat
import sys
import tempfile
import time

DEFAULT_CONFIG = os.path.join(os.path.expanduser("~"), ".allbot", "dot", "email.json")
MAX_BODY_CHARS = 20_000
MAX_LIST = 50
DEFAULT_TIMEOUT = 20

# 亿邮(eYou) v8.15.2 防暴力限流（eyou-regulatory-mailroom/references/eyou-server-quirks.md）：
# 短时间多次登录/并发开连接，后续 FETCH 会卡 30 秒甚至整体回 NO parser message-set failed。
# 这里的对策照 eyou_mail.py：同一 host 的 IMAP 会话用文件锁串行（绝不并发开连接），
# 两次登录之间至少间隔 MIN_LOGIN_GAP 秒；失败不循环重试（重试在 Node 手里，最多一次）。
MIN_LOGIN_GAP = float(os.environ.get("ALLDOT_EMAIL_MIN_LOGIN_GAP", "3"))
_LOCK_WAIT_SECONDS = 8.0
_LOCK_STALE_SECONDS = 90.0


class EmailError(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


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
# 头字段覆盖 _summary 用到的全部字段；Content-Type/References 给附件判断和
# 会话线索留余量，不取 BODY[]。
_LIST_FETCH = (
    "(BODY.PEEK[HEADER.FIELDS (Subject From To Date Message-ID In-Reply-To References Content-Type)] "
    "BODYSTRUCTURE)"
)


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
    """有 BODYSTRUCTURE 且能解析出附件标记时返回 True/False；否则 None（需回退）。"""
    raw = _bodystructure_text(data)
    if raw is None:
        return None
    structure = _parse_bodystructure(raw)
    if structure is None:
        return None
    return _structure_has_attachment(structure)


def _guard_paths(host):
    slug = re.sub(r"[^A-Za-z0-9._-]+", "_", str(host or "").strip() or "default")[:64]
    base = os.path.join(tempfile.gettempdir(), "alldot-email-%s" % slug)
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

    def acquire(self):
        deadline = time.time() + _LOCK_WAIT_SECONDS
        while True:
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
                if time.time() >= deadline:
                    _err(
                        "imap_busy",
                        "别的邮箱操作还在连接同一邮箱（单连接串行保护）：稍等几秒再试，不要并发开连接",
                    )
                time.sleep(0.25)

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


def _throttle_login(login_path):
    """两次登录之间至少 MIN_LOGIN_GAP 秒（实测 1 分钟约 12 次登录就触发亿邮限流）。"""
    last = 0.0
    try:
        with open(login_path, "r", encoding="utf-8") as f:
            raw = json.loads(f.read() or "{}")
        last = float(raw.get("login_ts") or 0)
    except Exception:
        last = 0.0
    wait = MIN_LOGIN_GAP - (time.time() - last)
    if wait > 0:
        time.sleep(wait)


def _mark_login(login_path):
    try:
        with open(login_path, "w", encoding="utf-8") as f:
            json.dump({"login_ts": time.time()}, f)
    except OSError:
        pass


def _connect_imap(section):
    host = str(section.get("host") or "").strip()
    port = _int(section.get("port"), 993 if section.get("ssl", True) else 143)
    user = str(section.get("user") or "").strip()
    password = str(section.get("password") or "")
    timeout = _int(section.get("timeout"), DEFAULT_TIMEOUT)
    _lock_path, login_path = _guard_paths(host)
    _throttle_login(login_path)
    try:
        if section.get("ssl", True):
            client = imaplib.IMAP4_SSL(host, port, timeout=timeout)
        else:
            client = imaplib.IMAP4(host, port, timeout=timeout)
        client.login(user, password)
        _mark_login(login_path)
        # 网易 163/126 要求登录后先发 IMAP ID，否则 SELECT INBOX 会失败。
        if host.lower().endswith((".163.com", ".126.com")):
            client.xatom(
                "ID",
                '("name" "alldot" "version" "1.0" "vendor" "alldot")',
            )
        return client
    except (imaplib.IMAP4.error, OSError, socket.timeout) as exc:
        # 只回类型名，不回原始异常文本：某些服务器会把用户名/密码回显在错误里。
        _err("imap_connect_failed", "连 IMAP 失败（%s）" % type(exc).__name__)


def _fetch_uids(client, criterion):
    typ, data = client.search(None, criterion)
    if typ != "OK":
        _err("imap_search_failed", "IMAP 搜索失败")
    return (data[0] or b"").decode("ascii", "ignore").split()


def _fetch_message(client, uid, mark_read):
    # BODY.PEEK 不标记已读；只有 read 显式要求时才标 \\Seen。
    spec = "(RFC822)" if mark_read else "(BODY.PEEK[])"
    typ, data = client.fetch(uid, spec)
    if typ != "OK" or not data or not isinstance(data[0], tuple) or data[0][1] is None:
        hint = ""
        if "message-set" in str(data):
            # 亿邮限流期的整体拒绝（连单封都回 NO parser message-set failed）：
            # 不是命令拼错，别换语法重试，等 5-10 分钟（见 eyou-server-quirks.md）。
            hint = "（单封也报这个错时，通常是账号处于限流状态，等 5-10 分钟再试，不要连续重试）"
        _err("imap_fetch_failed", "IMAP 取邮件失败（uid %s）%s" % (uid, hint))
    return email.message_from_bytes(data[0][1], policy=email.policy.default)


def _fetch_flags(client, uid):
    # 真实状态只认 IMAP 服务器的 FLAGS，不能用 RFC822 头里的 Flags（那是发件人塞的）。
    typ, data = client.fetch(uid, "(FLAGS)")
    if typ != "OK" or not data:
        _err("imap_fetch_failed", "IMAP 取邮件状态失败（uid %s）" % uid)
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
        # list 用 BODYSTRUCTURE 算好的值；read 不传，仍从完整 msg 算。
        "has_attachments": _has_attachments(msg) if has_attachments is None else bool(has_attachments),
        # Message-ID / In-Reply-To 是原始头（含尖括号），直接 strip，不做地址解码。
        "message_id": _header_text(msg.get("Message-ID")),
        "in_reply_to": _header_text(msg.get("In-Reply-To")),
    }


def cmd_list(args, account_name, account, default_name):
    section, _host, _user, _password = _section(account, "imap")
    folder = args.folder or str(section.get("folder") or "INBOX")
    limit = min(max(1, args.limit), MAX_LIST)
    # 时间条件在连接邮箱前就校验，非法输入返回结构化错误，不碰 IMAP。
    criteria = []
    if getattr(args, "since", None):
        criteria.append("SINCE " + _imap_search_date(args.since, "--since"))
    if getattr(args, "before", None):
        criteria.append("BEFORE " + _imap_search_date(args.before, "--before"))
    if args.unread_only:
        criteria.append("UNSEEN")
    criterion = " ".join(criteria) if criteria else "ALL"
    client = None
    # 串行保护包住整个会话（连接→取数→关闭），同一 host 绝不并发两条 IMAP 连接。
    guard = _ImapSessionGuard(str(section.get("host") or "").strip())
    guard.acquire()
    try:
        client = _connect_imap(section)
        typ, sel_data = client.select(folder, readonly=not args.unread_only)
        if typ != "OK":
            _err("imap_folder_failed", "打不开邮箱文件夹 %s" % folder)
        # EXISTS 计数留着判「搜索回空」可不可信：ALL 条件下信箱有信就绝不该空。
        exists = 0
        try:
            exists = int((sel_data[0] or b"0").decode("ascii", "ignore") or "0")
        except (TypeError, ValueError, IndexError, AttributeError):
            exists = 0
        uids = _fetch_uids(client, criterion)
        # 搜索空但信箱明明有信（ALL 一定该有结果）：多半是限流把 SEARCH 也拒了，
        # 不能当「没有邮件」报出去（2026-12-10 审查：09:53 亿邮 count=0 实际 1057 封）。
        if not uids and criterion == "ALL" and exists > 0:
            _err(
                "imap_search_empty_suspect",
                "IMAP 搜索回了空，但 %s 里有 %d 封信：这是取不到，不是没有邮件（可能在限流，等 5-10 分钟再试）" % (folder, exists),
            )
        # 先按 UID 倒序（新邮件在前），逐封取主题/发件人；上限防刷屏。
        shown = []
        fetch_failed = 0
        for uid in reversed(uids):
            if len(shown) >= limit:
                break
            # 一封都没取到、失败次数已够一轮的量：剩下的信箱没必要再翻（全败基本是限流）。
            if not shown and fetch_failed >= limit:
                break
            try:
                # 只读头 + BODYSTRUCTURE，不下载完整正文；BODY.PEEK 不标已读。
                # FLAGS 单独 FETCH，seen 只认服务器真实状态。
                typ, data = client.fetch(uid, _LIST_FETCH)
                if typ != "OK" or not data:
                    fetch_failed += 1
                    continue
                header_item = next(
                    (item for item in data if isinstance(item, tuple) and len(item) > 1 and item[1] is not None),
                    None,
                )
                if header_item is None:
                    fetch_failed += 1
                    continue
                attachments = _bodystructure_has_attachments(data)
                if attachments is None:
                    # 服务器没回 BODYSTRUCTURE 或解析不出：只在这封上回退到完整正文，
                    # 用 _has_attachments 兜底，保证 has_attachments 不退化。
                    typ, full = client.fetch(uid, "(BODY.PEEK[])")
                    if typ != "OK" or not full:
                        fetch_failed += 1
                        continue
                    full_item = next(
                        (item for item in full if isinstance(item, tuple) and len(item) > 1 and item[1] is not None),
                        None,
                    )
                    if full_item is None:
                        fetch_failed += 1
                        continue
                    msg = email.message_from_bytes(full_item[1], policy=email.policy.default)
                    attachments = _has_attachments(msg)
                else:
                    msg = email.message_from_bytes(header_item[1], policy=email.policy.default)
                seen = _fetch_flags(client, uid)
                uid_text = uid.decode("ascii", "ignore") if isinstance(uid, bytes) else str(uid)
                shown.append(_summary(msg, uid_text, folder, seen, has_attachments=attachments))
            except (EmailError, OSError, imaplib.IMAP4.error):
                fetch_failed += 1
                continue
        # 取不到≠没有（2026-12-10 审查：FETCH 全被拒时旧代码吞异常回 ok:true count:0，
        # 巡检把 0 当「无新增」静默漏报）。一封都没拿到就报错，别回假空。
        if uids and not shown and fetch_failed > 0:
            _err(
                "imap_fetch_all_failed",
                "IMAP 搜索到 %d 封但一封都没取到（FETCH 全失败，多半是限流）：这是取不到，不是没有新邮件；等 5-10 分钟再试，不要连续重试" % len(uids),
            )
        return {
            "ok": True,
            "action": "list",
            **_account_fields(account_name, account, default_name),
            "folder": folder,
            "count": len(shown),
            "fetch_failed": fetch_failed,
            "messages": shown,
        }
    finally:
        _close_imap(client)
        guard.release()


def cmd_read(args, account_name, account, default_name):
    section, _host, _user, _password = _section(account, "imap")
    if not _uid_valid(args.uid):
        _err("bad_uid", "uid 必须是数字（先 list 拿到 uid）")
    folder = args.folder or str(section.get("folder") or "INBOX")
    # peek=True（监控取正文专用）用 BODY.PEEK[] 且以只读方式打开文件夹，不落 \Seen。
    # 普通 read 保持原语义：用户主动读邮件会标已读。
    peek = bool(getattr(args, "peek", False))
    client = None
    # 串行保护包住整个会话（连接→取数→关闭），同一 host 绝不并发两条 IMAP 连接。
    guard = _ImapSessionGuard(str(section.get("host") or "").strip())
    guard.acquire()
    try:
        client = _connect_imap(section)
        typ, _data = client.select(folder, readonly=peek)
        if typ != "OK":
            _err("imap_folder_failed", "打不开邮箱文件夹 %s" % folder)
        msg = _fetch_message(client, args.uid.strip(), mark_read=not peek)
        out = _summary(msg, args.uid.strip(), folder, _fetch_flags(client, args.uid.strip()))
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
        _close_imap(client)
        guard.release()


def _close_imap(client):
    if client is None:
        return
    try:
        client.close()
    except Exception:
        pass
    try:
        client.logout()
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
    parser = argparse.ArgumentParser(description="alldot email helper")
    parser.add_argument("--config", default=DEFAULT_CONFIG, help="email.json 路径（默认 ~/.allbot/dot/email.json）")
    parser.add_argument("--account", default=None, help="账号键/provider/label；不写用 default 账号")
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

    try:
        cfg = _load_config(args.config)
        if args.command == "accounts":
            out = cmd_accounts(cfg)
        else:
            account_name, account, default_name = _select_account(cfg, args.account)
            if args.command == "list":
                out = cmd_list(args, account_name, account, default_name)
            elif args.command == "read":
                out = cmd_read(args, account_name, account, default_name)
            else:
                out = cmd_send(args, account_name, account, default_name)
    except EmailError as exc:
        out = {"ok": False, "error": exc.code, "message": str(exc)}
    except socket.timeout:
        # 网络层超时（imap.timeout 到点）：结构化报回来，让手知道是卡住不是坏参数。
        out = {
            "ok": False,
            "error": "imap_timeout",
            "message": "IMAP 操作超时（服务器没响应，可能是登录限流）：等几分钟再试，别连续重试",
        }
    except (imaplib.IMAP4.abort, OSError) as exc:
        out = {"ok": False, "error": "imap_io_error", "message": "IMAP 连接中断（%s）" % type(exc).__name__}
    except imaplib.IMAP4.error as exc:
        out = {"ok": False, "error": "imap_error", "message": "IMAP 报错（%s）" % type(exc).__name__}
    except Exception as exc:
        out = {"ok": False, "error": "unexpected", "message": "邮箱操作失败（%s）" % type(exc).__name__}
    print(json.dumps(out, ensure_ascii=True))


if __name__ == "__main__":
    main()
