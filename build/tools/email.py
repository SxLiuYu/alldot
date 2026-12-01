#!/usr/bin/env python3
"""alldot email helper — IMAP 读取 + SMTP 发送，只用 Python 标准库。

凭据从 ~/.allbot/dot/email.json 读，读取和发送分开配置：

    {
      "imap": {"host": "imap.example.com", "port": 993, "ssl": true,
               "user": "me@example.com", "password": "...", "folder": "INBOX"},
      "smtp": {"host": "smtp.example.com", "port": 465, "ssl": true,
               "user": "me@example.com", "password": "...", "from": "me@example.com"}
    }

所有命令只往 stdout 写一行 JSON；失败也是 JSON（ok=false, error=...），
退出码 0。密码不会出现在 JSON、stderr 或异常里。IMAP 只标记已读（read），
不删除、不移动邮件。list 支持 unread_only/folder/limit，read 按 uid 取正文，
send 只发纯文本，收件人白名单来自配置的 allow_recipients（可选）。
"""

import argparse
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
import stat
import sys

DEFAULT_CONFIG = os.path.join(os.path.expanduser("~"), ".allbot", "dot", "email.json")
MAX_BODY_CHARS = 20_000
MAX_LIST = 50
DEFAULT_TIMEOUT = 20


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


_FLAGS_RE = re.compile(rb"FLAGS\s+\(([^)]*)\)", re.IGNORECASE)
_SEEN_RE = re.compile(rb"(?:^|\s)\\Seen(?:\s|$)", re.IGNORECASE)


def _flags_seen(envelope):
    """从 FETCH 回来的信封里读 FLAGS；RFC822 头里的 Flags 不算数。"""
    if not isinstance(envelope, bytes):
        return False
    match = _FLAGS_RE.search(envelope)
    return bool(match) and _SEEN_RE.search(match.group(1)) is not None


def _connect_imap(section):
    host = str(section.get("host") or "").strip()
    port = _int(section.get("port"), 993 if section.get("ssl", True) else 143)
    user = str(section.get("user") or "").strip()
    password = str(section.get("password") or "")
    timeout = _int(section.get("timeout"), DEFAULT_TIMEOUT)
    try:
        if section.get("ssl", True):
            client = imaplib.IMAP4_SSL(host, port, timeout=timeout)
        else:
            client = imaplib.IMAP4(host, port, timeout=timeout)
        client.login(user, password)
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
        _err("imap_fetch_failed", "IMAP 取邮件失败（uid %s）" % uid)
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


def _summary(msg, uid, folder, seen):
    return {
        "uid": uid,
        "folder": folder,
        "subject": _decode_header(msg.get("Subject")),
        "from": _addresses(msg.get("From")),
        "to": _addresses(msg.get("To")),
        "date": str(msg.get("Date") or ""),
        "seen": seen,
    }


def cmd_list(args, cfg):
    section, _host, _user, _password = _section(cfg, "imap")
    folder = args.folder or str(section.get("folder") or "INBOX")
    limit = min(max(1, args.limit), MAX_LIST)
    criterion = "UNSEEN" if args.unread_only else "ALL"
    client = None
    try:
        client = _connect_imap(section)
        typ, _data = client.select(folder, readonly=not args.unread_only)
        if typ != "OK":
            _err("imap_folder_failed", "打不开邮箱文件夹 %s" % folder)
        uids = _fetch_uids(client, criterion)
        # 先按 UID 倒序（新邮件在前），逐封取主题/发件人；上限防刷屏。
        shown = []
        for uid in reversed(uids):
            if len(shown) >= limit:
                break
            try:
                # 信封和 FLAGS 分开 FETCH：BODY.PEEK[] 不标记已读，
                # FLAGS 返回服务器上的真实状态。
                typ, data = client.fetch(uid, "(BODY.PEEK[])")
                if typ != "OK" or not data:
                    continue
                body_item = next(
                    (item for item in data if isinstance(item, tuple) and len(item) > 1 and item[1] is not None),
                    None,
                )
                if body_item is None:
                    continue
                seen = _fetch_flags(client, uid)
                uid_text = uid.decode("ascii", "ignore") if isinstance(uid, bytes) else str(uid)
                msg = email.message_from_bytes(body_item[1], policy=email.policy.default)
                shown.append(_summary(msg, uid_text, folder, seen))
            except (EmailError, OSError, imaplib.IMAP4.error):
                continue
        return {"ok": True, "action": "list", "folder": folder, "count": len(shown), "messages": shown}
    finally:
        _close_imap(client)


def cmd_read(args, cfg):
    section, _host, _user, _password = _section(cfg, "imap")
    if not _uid_valid(args.uid):
        _err("bad_uid", "uid 必须是数字（先 list 拿到 uid）")
    folder = args.folder or str(section.get("folder") or "INBOX")
    client = None
    try:
        client = _connect_imap(section)
        typ, _data = client.select(folder, readonly=False)
        if typ != "OK":
            _err("imap_folder_failed", "打不开邮箱文件夹 %s" % folder)
        msg = _fetch_message(client, args.uid.strip(), mark_read=True)
        out = _summary(msg, args.uid.strip(), folder, _fetch_flags(client, args.uid.strip()))
        # _body_of 只算一次：正文可能很长，别为了 truncated 重复走一遍。
        body = _body_of(msg)
        out["body"] = body[:MAX_BODY_CHARS]
        out["truncated"] = len(body) > MAX_BODY_CHARS
        return {"ok": True, "action": "read", **out}
    finally:
        _close_imap(client)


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


def cmd_send(args, cfg):
    section, _host, _user, _password = _section(cfg, "smtp")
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
            _err("recipient_not_allowed", "收件人不在 email.json 的 smtp.allow_recipients 白名单里")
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
        if section.get("ssl", True):
            server = smtplib.SMTP_SSL(host, port, timeout=timeout)
        else:
            server = smtplib.SMTP(host, port, timeout=timeout)
        try:
            server.login(user, password)
            server.send_message(msg, from_addr=sender, to_addrs=[to])
        finally:
            try:
                server.quit()
            except Exception:
                pass
        return {"ok": True, "action": "send", "to": to, "subject": subject, "sent": True}
    except (smtplib.SMTPException, OSError, socket.timeout) as exc:
        _err("smtp_failed", "发信失败（%s）" % type(exc).__name__)


def main():
    parser = argparse.ArgumentParser(description="alldot email helper")
    parser.add_argument("--config", default=DEFAULT_CONFIG, help="email.json 路径（默认 ~/.allbot/dot/email.json）")
    sub = parser.add_subparsers(dest="command", required=True)
    p_list = sub.add_parser("list")
    p_list.add_argument("--folder", default=None)
    p_list.add_argument("--limit", type=int, default=20)
    p_list.add_argument("--unread-only", action="store_true")
    p_read = sub.add_parser("read")
    p_read.add_argument("--uid", required=True)
    p_read.add_argument("--folder", default=None)
    p_send = sub.add_parser("send")
    p_send.add_argument("--to", required=True)
    p_send.add_argument("--subject", required=True)
    p_send.add_argument("--body", required=True)
    args = parser.parse_args()

    try:
        cfg = _load_config(args.config)
        if args.command == "list":
            out = cmd_list(args, cfg)
        elif args.command == "read":
            out = cmd_read(args, cfg)
        else:
            out = cmd_send(args, cfg)
    except EmailError as exc:
        out = {"ok": False, "error": exc.code, "message": str(exc)}
    except Exception as exc:
        out = {"ok": False, "error": "unexpected", "message": "邮箱操作失败（%s）" % type(exc).__name__}
    print(json.dumps(out, ensure_ascii=False))


if __name__ == "__main__":
    main()
