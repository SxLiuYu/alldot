#!/usr/bin/env python3
"""局域网 WS 前置代理（ESP32 小智 -> PC2 -> 公网 relay -> 主电脑 18801）。

用途：设备与 PC2 同在 192.168.1.0/24，但主电脑不在该网段。本脚本跑在 PC2 上，
让设备用明文 ws://192.168.1.11:<port>/ws/xiaozhi 连 PC2（去掉 ESP32 的 DNS/TLS/
WAN 往返），再由 PC2 用上游 wss 连接连到主电脑的语音肢体 18801。上游地址与主电脑
8799 `/ws/xiaozhi` 相同，透传到 127.0.0.1:18801，不复制大脑/ASR/TTS，所有入口
仍然共用主电脑大脑（channel=xiaozhi）。

设计要点：
- 双 token：设备只携带 PC2 的 LAN token（可独立轮换）；主电脑的 xiaozhi-token
  只存在 PC2 本地文件里，用于上游 TLS 连接，不写给设备、不进日志、不进 state。
- 来源白名单：PC2 防火墙当前三个 profile 均为关闭状态，因此在应用层校验
  remote_address 是否在允许来源列表中（默认只允许设备 192.168.1.9）。
- 默认按设备连接生命周期开/关上游（XZ_PERSIST_UPSTREAM=0，按需模式），语义与
  旧链路一致；设为 1 时保持上游常连接（热连接约省 100ms）。
- 失败关闭：token/路径/来源/并发任一校验不过直接 close，不连上游。
- 心跳：每 ~20s 经公网 relay 向主电脑 8799 的 `/xiaozhi/lan-heartbeat` POST
  一次（带 LAN token 鉴权，urllib 超时 5s，失败不崩、日志限频）。主电脑 8799
  的 /xz 只看心跳是否新鲜决定是否给设备下发局域网入口；心跳一断自动回落公网。
- 运行环境：PC2 现有 `C:\\ProgramData\\opensky-voice\\venv`（Python 3.9 +
  websockets 12.0）即可，无需新装依赖；handler 使用 websockets 12 的 (ws, path)
  旧式签名。心跳只用标准库 urllib。

配置（命令行优先，其次环境变量，最后下面的默认值；默认路径相对本文件所在目录）：
  XZ_LAN_HOST                监听地址，默认 0.0.0.0
  XZ_LAN_PORT                监听端口，默认 18811
  XZ_LAN_TOKEN_FILE          设备侧 LAN token 文件，默认 <dir>/lan-token
  XZ_UPSTREAM_TOKEN_FILE     主电脑 xiaozhi-token 文件，默认 <dir>/xiaozhi-token
  XZ_UPSTREAM_URL            上游 WS 基地址，默认 wss://relay.sxliuyu.bond/dot/ws/xiaozhi
  XZ_ALLOWED_CLIENTS         逗号分隔来源 IP 白名单，默认 192.168.1.9；设 * 允许任意来源
  XZ_MAX_CLIENTS             同时设备连接上限，默认 1
  XZ_MAX_SIZE                单条消息最大字节数，默认 4194304 (4MB)
  XZ_PERSIST_UPSTREAM        1=上游常连接，0=按设备连接开关（默认 0）
  XZ_PING_INTERVAL           心跳间隔秒，默认 30
  XZ_STATE_FILE              运行状态文件（不含 token），默认 <dir>/state.json
  XZ_LOG_FILE                日志文件，默认 <dir>/logs/proxy.log
  XZ_DOT_BRIDGE_BASE         主电脑桥的公网基地址，默认 https://relay.sxliuyu.bond/dot
  XZ_HEARTBEAT_INTERVAL      心跳间隔秒，默认 20（最小 5）
  XZ_HEARTBEAT_TIMEOUT       心跳请求超时秒，默认 5（最小 1）
"""

import argparse
import asyncio
import hmac
import json
import logging
import logging.handlers
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

import websockets

VERSION = "1.1.0"
BASE_DIR = Path(__file__).resolve().parent
DEFAULT_UPSTREAM_URL = "wss://relay.sxliuyu.bond/dot/ws/xiaozhi"
DEFAULT_DOT_BRIDGE_BASE = "https://relay.sxliuyu.bond/dot"
HEARTBEAT_PATH = "/xiaozhi/lan-heartbeat"
VALID_PATHS = {"/ws/xiaozhi", "/ws/xiaozhi/", "/dot/ws/xiaozhi", "/dot/ws/xiaozhi/"}
TOKEN_RE = re.compile(r"(token=)[^&\s\"'<>]+", re.IGNORECASE)
log = logging.getLogger("xz-lan-proxy")


def _env(name: str, default: str) -> str:
    val = os.environ.get(name)
    if val is None or val.strip() == "":
        return default
    return val


def parse_args(argv=None) -> argparse.Namespace:
    p = argparse.ArgumentParser(description="LAN WebSocket front proxy for xiaozhi device (PC2)")
    p.add_argument("--host", default=_env("XZ_LAN_HOST", "0.0.0.0"))
    p.add_argument("--port", type=int, default=int(_env("XZ_LAN_PORT", "18811")))
    p.add_argument(
        "--lan-token-file",
        default=_env("XZ_LAN_TOKEN_FILE", str(BASE_DIR / "lan-token")),
    )
    p.add_argument(
        "--upstream-token-file",
        default=_env("XZ_UPSTREAM_TOKEN_FILE", str(BASE_DIR / "xiaozhi-token")),
    )
    p.add_argument("--upstream-url", default=_env("XZ_UPSTREAM_URL", DEFAULT_UPSTREAM_URL))
    p.add_argument("--allowed", default=_env("XZ_ALLOWED_CLIENTS", "192.168.1.9"))
    p.add_argument("--max-clients", type=int, default=int(_env("XZ_MAX_CLIENTS", "1")))
    p.add_argument("--max-size", type=int, default=int(_env("XZ_MAX_SIZE", str(4 * 1024 * 1024))))
    p.add_argument("--ping-interval", type=int, default=int(_env("XZ_PING_INTERVAL", "30")))
    p.add_argument("--state-file", default=_env("XZ_STATE_FILE", str(BASE_DIR / "state.json")))
    p.add_argument("--log-file", default=_env("XZ_LOG_FILE", str(BASE_DIR / "logs" / "proxy.log")))
    p.add_argument(
        "--dot-bridge-base",
        default=_env("XZ_DOT_BRIDGE_BASE", DEFAULT_DOT_BRIDGE_BASE),
    )
    p.add_argument(
        "--heartbeat-interval",
        type=int,
        default=int(_env("XZ_HEARTBEAT_INTERVAL", "20")),
    )
    p.add_argument(
        "--heartbeat-timeout",
        type=int,
        default=int(_env("XZ_HEARTBEAT_TIMEOUT", "5")),
    )
    p.add_argument(
        "--persist",
        action="store_true",
        default=_env("XZ_PERSIST_UPSTREAM", "0").strip() == "1",
        help="keep upstream connection open (default: on-demand)",
    )
    return p.parse_args(argv)


def setup_logging(log_file: str) -> None:
    log_path = Path(log_file)
    log_path.parent.mkdir(parents=True, exist_ok=True)
    fmt = logging.Formatter("%(asctime)s [xz-lan-proxy] %(message)s", "%Y-%m-%dT%H:%M:%S")
    file_handler = logging.handlers.RotatingFileHandler(
        str(log_path), maxBytes=5 * 1024 * 1024, backupCount=3, encoding="utf-8"
    )
    file_handler.setFormatter(fmt)
    stream_handler = logging.StreamHandler(sys.stdout)
    stream_handler.setFormatter(fmt)
    log.setLevel(logging.INFO)
    log.addHandler(file_handler)
    log.addHandler(stream_handler)


def read_token(path: Path) -> str:
    try:
        return path.read_text(encoding="utf-8").strip()
    except OSError:
        return ""


def build_upstream_url(base: str, token: str) -> str:
    parts = urllib.parse.urlsplit(base)
    query = [(k, v) for (k, v) in urllib.parse.parse_qsl(parts.query, keep_blank_values=True) if k != "token"]
    query.append(("token", token))
    return urllib.parse.urlunsplit(
        (parts.scheme, parts.netloc, parts.path, urllib.parse.urlencode(query), parts.fragment)
    )


def _iso(ts) -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%S%z", time.localtime(ts))


class Config:
    pass


cfg = Config()
_secrets = []


def sanitize(message: str) -> str:
    text = str(message)
    for secret in _secrets:
        if secret:
            text = text.replace(secret, "***")
    return TOKEN_RE.sub(r"\1***", text)


def exc_text(exc: BaseException) -> str:
    return sanitize(f"{type(exc).__name__}: {exc}")


class State:
    """运行状态文件（不含 token/URL，可供主电脑或排障读取）。"""

    def __init__(self, path: Path):
        self.path = path
        now = time.time()
        self.data = {
            "version": VERSION,
            "pid": os.getpid(),
            "started_at": _iso(now),
            "updated_at": _iso(now),
            "connected": False,
            "active_clients": 0,
            "upstream_open": False,
            "persist_upstream": bool(cfg.persist),
            "last_event": "started",
            "heartbeat_ok_at": None,
            "heartbeat_ok_total": 0,
        }
        self._write()

    def update(self, **kwargs) -> None:
        self.data.update(kwargs)
        self.data["updated_at"] = _iso(time.time())
        self._write()

    def _write(self) -> None:
        try:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            tmp = self.path.with_name(self.path.name + ".tmp")
            tmp.write_text(json.dumps(self.data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
            os.replace(str(tmp), str(self.path))
        except OSError as exc:
            log.warning("state write failed: %s", exc_text(exc))


state = None
_persist_up = {}


# ---------- 心跳：经公网向主电脑 8799 证明 PC2 代理还活着 ----------

_hb = {
    "sent": 0,
    "ok_total": 0,
    "last_ok_log_ts": 0.0,
    "last_fail_log_ts": 0.0,
}
# 直连 relay（不走环境变量里的本机代理）：与上游 WS 的实际连通路径一致。
_http_opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def _heartbeat_url() -> str:
    return cfg.dot_bridge_base.rstrip("/") + HEARTBEAT_PATH


def _send_heartbeat_blocking():
    """POST 一次心跳；返回 (ok, detail)。detail 已脱敏、不含 token。"""
    body = json.dumps({"version": VERSION, "pid": os.getpid()}).encode("utf-8")
    req = urllib.request.Request(
        _heartbeat_url(),
        data=body,
        method="POST",
        headers={
            "Content-Type": "application/json",
            "Authorization": "Bearer " + cfg.lan_token,
            "X-Xiaozhi-Lan-Token": cfg.lan_token,
            "User-Agent": "xiaozhi-lan-proxy/" + VERSION,
        },
    )
    try:
        with _http_opener.open(req, timeout=cfg.heartbeat_timeout) as resp:
            status = getattr(resp, "status", None) or resp.getcode()
            resp.read(2048)
        if 200 <= int(status) < 300:
            return True, f"HTTP {status}"
        return False, f"HTTP {status}"
    except urllib.error.HTTPError as exc:
        return False, f"HTTP {exc.code}"
    except Exception as exc:  # 超时/DNS/TLS 等都只算一次失败，绝不抛崩进程
        return False, exc_text(exc)


async def _heartbeat_loop() -> None:
    interval = cfg.heartbeat_interval
    log.info(
        "heartbeat started: POST %s every %ds (timeout=%ds)",
        _heartbeat_url(),
        interval,
        cfg.heartbeat_timeout,
    )
    while True:
        loop = asyncio.get_running_loop()
        ok, detail = await loop.run_in_executor(None, _send_heartbeat_blocking)
        _hb["sent"] += 1
        now_ts = time.time()
        if ok:
            _hb["ok_total"] += 1
            state.update(
                heartbeat_ok_at=_iso(now_ts),
                heartbeat_ok_total=_hb["ok_total"],
                heartbeat_last_error=None,
            )
            if _hb["last_ok_log_ts"] == 0.0 or now_ts - _hb["last_ok_log_ts"] >= 300:
                _hb["last_ok_log_ts"] = now_ts
                log.info("heartbeat ok (%s, total=%d)", detail, _hb["ok_total"])
        else:
            state.update(
                heartbeat_last_error_at=_iso(now_ts),
                heartbeat_last_error=detail,
            )
            if _hb["last_fail_log_ts"] == 0.0 or now_ts - _hb["last_fail_log_ts"] >= 60:
                _hb["last_fail_log_ts"] = now_ts
                log.warning("heartbeat failed: %s", detail)
        await asyncio.sleep(interval)


async def open_upstream():
    t0 = time.perf_counter()
    ws = await websockets.connect(
        cfg.upstream_url_with_token,
        max_size=cfg.max_size,
        ping_interval=cfg.ping_interval,
        ping_timeout=90,
        open_timeout=10,
        close_timeout=5,
        user_agent_header="xiaozhi-lan-proxy/" + VERSION,
    )
    log.info("upstream opened in %.0fms", (time.perf_counter() - t0) * 1000)
    state.update(upstream_open=True)
    return ws


async def get_upstream():
    """返回 (上游连接, 是否本次独占/需关闭)。"""
    if not cfg.persist:
        return await open_upstream(), True
    async with _persist_up["lock"]:
        cur = _persist_up.get("ws")
        if cur is not None and cur.open:
            return cur, False
        cur = await open_upstream()
        _persist_up["ws"] = cur
        return cur, False


async def _watchdog() -> None:
    while True:
        await asyncio.sleep(5)
        try:
            async with _persist_up["lock"]:
                cur = _persist_up.get("ws")
                if cur is None or not cur.open:
                    _persist_up["ws"] = await open_upstream()
        except Exception as exc:
            log.warning("upstream watchdog failed: %s", exc_text(exc))


def extract_path(ws, path_arg) -> str:
    if path_arg:
        return str(path_arg)
    # websockets 12 legacy: WebSocketServerProtocol.path；websockets >=13 新 asyncio: ws.request.path
    path = getattr(ws, "path", None)
    if path:
        return str(path)
    req = getattr(ws, "request", None)
    return str(getattr(req, "path", "") or "")


def extract_token(ws, path: str) -> str:
    q = urllib.parse.urlsplit(path).query
    tok = urllib.parse.parse_qs(q).get("token", [""])[0]
    if tok:
        return tok
    # 兼容 OTA 若把 token 放到 websocket.token（固件用 Authorization: Bearer）。
    headers = getattr(ws, "request_headers", None)
    if headers is None:
        req = getattr(ws, "request", None)
        headers = getattr(req, "headers", None) if req is not None else None
    if headers is not None:
        auth = headers.get("Authorization", "")
        if auth.lower().startswith("bearer "):
            return auth[7:].strip()
    return ""


def remote_ip(ws) -> str:
    addr = getattr(ws, "remote_address", None)
    if isinstance(addr, (tuple, list)) and addr:
        return str(addr[0])
    return ""


async def handler(ws, path_arg=None) -> None:
    path = extract_path(ws, path_arg)
    ip = remote_ip(ws)
    try:
        if cfg.allowed is not None and ip not in cfg.allowed:
            log.info("reject: source %s not allowed", ip)
            state.update(last_event="reject_source", last_reject_ip=ip, last_reject_at=_iso(time.time()))
            await ws.close(code=1008, reason="forbidden")
            return
        if urllib.parse.urlsplit(path).path not in VALID_PATHS:
            log.info("reject: bad path from %s", ip)
            state.update(last_event="reject_path", last_reject_ip=ip, last_reject_at=_iso(time.time()))
            await ws.close(code=1008, reason="bad path")
            return
        tok = extract_token(ws, path)
        if not hmac.compare_digest(tok, cfg.lan_token):
            log.info("reject: bad token from %s", ip)
            state.update(last_event="reject_token", last_reject_ip=ip, last_reject_at=_iso(time.time()))
            await ws.close(code=1008, reason="bad token")
            return
        if _persist_up["active"] >= cfg.max_clients:
            log.info("reject: busy from %s", ip)
            state.update(last_event="reject_busy", last_reject_ip=ip, last_reject_at=_iso(time.time()))
            await ws.close(code=1013, reason="busy")
            return
        _persist_up["active"] += 1
        active = _persist_up["active"]
        connected_at = _iso(time.time())
        log.info("client connected from %s (active=%d)", ip, active)
        state.update(
            connected=True,
            active_clients=active,
            last_event="client_connected",
            last_client_ip=ip,
            last_client_connected_at=connected_at,
        )
        owned_upstream = False
        up = None
        up_msgs = 0
        down_msgs = 0
        try:
            try:
                up, owned_upstream = await get_upstream()
            except Exception as exc:
                log.warning("upstream connect failed: %s", exc_text(exc))
                state.update(last_event="upstream_failed")
                await ws.close(code=1011, reason="upstream unavailable")
                return

            async def client_to_upstream() -> None:
                nonlocal up_msgs
                async for message in ws:
                    await up.send(message)
                    up_msgs += 1

            async def upstream_to_client() -> None:
                nonlocal down_msgs
                async for message in up:
                    await ws.send(message)
                    down_msgs += 1

            tasks = [asyncio.create_task(client_to_upstream()), asyncio.create_task(upstream_to_client())]
            done, pending = await asyncio.wait(set(tasks), return_when=asyncio.FIRST_COMPLETED)
            for task in done:
                exc = task.exception()
                if exc is not None:
                    log.info("pump ended: %s", exc_text(exc))
            for task in pending:
                task.cancel()
            for task in pending:
                try:
                    await task
                except Exception:
                    pass
            if not owned_upstream:
                # 常连接模式：设备断开时打断上游正在进行的回复，避免空转。
                try:
                    if up.open:
                        await up.send(json.dumps({"type": "abort", "reason": "client_disconnected"}))
                except Exception:
                    pass
        finally:
            if owned_upstream and up is not None:
                try:
                    await up.close()
                    state.update(upstream_open=False)
                except Exception:
                    pass
            try:
                if ws.open:
                    await ws.close()
            except Exception:
                pass
            _persist_up["active"] -= 1
            active = _persist_up["active"]
            log.info(
                "client disconnected from %s (active=%d, up_msgs=%d, down_msgs=%d)",
                ip,
                active,
                up_msgs,
                down_msgs,
            )
            state.update(
                connected=active > 0,
                active_clients=active,
                last_event="client_disconnected",
                last_client_disconnected_at=_iso(time.time()),
            )
    except Exception as exc:
        log.warning("handler error from %s: %s", ip, exc_text(exc))


async def main() -> None:
    global state
    state = State(Path(cfg.state_file))
    _persist_up["active"] = 0
    _persist_up["ws"] = None
    _persist_up["lock"] = asyncio.Lock()
    log.info(
        "starting v%s: listening on ws://%s:%d/ws/xiaozhi allowed=%s max_clients=%d max_size=%d persist=%s",
        VERSION,
        cfg.host,
        cfg.port,
        sorted(cfg.allowed) if cfg.allowed else "*",
        cfg.max_clients,
        cfg.max_size,
        cfg.persist,
    )
    heartbeat_task = asyncio.create_task(_heartbeat_loop())
    try:
        async with websockets.serve(
            handler,
            cfg.host,
            cfg.port,
            max_size=cfg.max_size,
            ping_interval=cfg.ping_interval,
            ping_timeout=90,
        ):
            if cfg.persist:
                try:
                    _persist_up["ws"] = await open_upstream()
                except Exception as exc:
                    log.warning("initial upstream failed (will retry): %s", exc_text(exc))
                await _watchdog()
            else:
                await asyncio.Future()
    finally:
        heartbeat_task.cancel()
        try:
            await heartbeat_task
        except (asyncio.CancelledError, Exception):
            pass


def load_config(args: argparse.Namespace) -> None:
    cfg.host = args.host
    cfg.port = args.port
    cfg.lan_token_file = Path(args.lan_token_file)
    cfg.upstream_token_file = Path(args.upstream_token_file)
    cfg.upstream_base = args.upstream_url
    cfg.allowed_raw = (args.allowed or "").strip()
    cfg.allowed = None if cfg.allowed_raw in ("", "*") else {
        x.strip() for x in cfg.allowed_raw.split(",") if x.strip()
    }
    cfg.max_clients = max(1, args.max_clients)
    cfg.max_size = max(1024, args.max_size)
    cfg.ping_interval = max(5, args.ping_interval)
    cfg.persist = bool(args.persist)
    cfg.state_file = args.state_file
    cfg.log_file = args.log_file
    cfg.dot_bridge_base = (args.dot_bridge_base or DEFAULT_DOT_BRIDGE_BASE).strip()
    cfg.heartbeat_interval = max(5, args.heartbeat_interval)
    cfg.heartbeat_timeout = max(1, args.heartbeat_timeout)


if __name__ == "__main__":
    _args = parse_args()
    load_config(_args)
    setup_logging(cfg.log_file)

    cfg.lan_token = read_token(cfg.lan_token_file)
    upstream_token = read_token(cfg.upstream_token_file)
    _secrets.extend([cfg.lan_token, upstream_token])
    if not cfg.lan_token:
        log.error("fatal: LAN token missing or empty: %s", cfg.lan_token_file)
        sys.exit(2)
    if not upstream_token:
        log.error("fatal: upstream token missing or empty: %s", cfg.upstream_token_file)
        sys.exit(2)
    if len(cfg.lan_token) < 16:
        log.warning("LAN token is shorter than 16 chars; recommend 32 hex chars")
    cfg.upstream_url_with_token = build_upstream_url(cfg.upstream_base, upstream_token)

    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        log.info("stopped by KeyboardInterrupt")
        sys.exit(0)
    except Exception as exc:
        log.error("fatal: %s", exc_text(exc))
        sys.exit(1)
