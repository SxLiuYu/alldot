#!/usr/bin/env python3
"""局域网 APK 分发服务（小鱼在家 sideload 用），只用标准库。

默认监听 0.0.0.0:8090，可用环境变量 APK_SERVER_HOST / APK_SERVER_PORT 覆盖。

  GET /            列出 --dir 目录下的 .apk 文件（大小、SHA256 前 8 位）
  GET /<file>      下载 .apk（或目录内其他普通文件）
  GET /health      健康检查，返回 JSON

路径安全：只允许访问 --dir 目录内的普通文件，拒绝穿越、符号链接、隐藏/越界路径。
日志：每条请求记录客户端 IP、文件名、字节数。
"""

from __future__ import annotations

import argparse
import hashlib
import html
import json
import os
import sys
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import unquote, urlsplit

DEFAULT_HOST = "0.0.0.0"
DEFAULT_PORT = 8090
CHUNK = 64 * 1024


def list_apks(directory: Path) -> list[dict]:
    """列出目录下的 .apk 普通文件（不跟符号链接），按文件名排序。"""
    items: list[dict] = []
    if not directory.is_dir():
        return items
    for entry in sorted(directory.iterdir(), key=lambda p: p.name.lower()):
        if entry.is_symlink() or not entry.is_file():
            continue
        if entry.suffix.lower() != ".apk":
            continue
        st = entry.stat()
        items.append(
            {
                "name": entry.name,
                "size": st.st_size,
                "sha256": sha256_prefix(entry),
            }
        )
    return items


def sha256_prefix(path: Path, length: int = 8) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for block in iter(lambda: fh.read(CHUNK), b""):
            h.update(block)
    return h.hexdigest()[:length]


def human_size(num: int) -> str:
    units = ["B", "KB", "MB", "GB"]
    value = float(num)
    for unit in units:
        if value < 1024 or unit == units[-1]:
            return f"{int(value)} {unit}" if unit == "B" else f"{value:.1f} {unit}"
        value /= 1024
    return f"{num} B"


def resolve_inside(directory: Path, raw_name: str) -> Path | None:
    """把请求路径解析成 directory 内的真实文件；越界/不存在/非普通文件返回 None。"""
    if not raw_name:
        return None
    # 只允许单层文件名，拒绝任何分隔符和 NUL
    if "/" in raw_name or "\\" in raw_name or "\x00" in raw_name:
        return None
    name = os.path.basename(raw_name)
    if name != raw_name or name in (".", ".."):
        return None
    try:
        root = directory.resolve(strict=True)
    except OSError:
        return None
    candidate = root / name
    if candidate.is_symlink():
        return None
    try:
        resolved = candidate.resolve(strict=True)
    except OSError:
        return None
    # 真实路径必须仍在 root 下（防大小写/链接/挂载点等绕过）
    try:
        resolved.relative_to(root)
    except ValueError:
        return None
    if not resolved.is_file():
        return None
    return resolved


class ApkRequestHandler(BaseHTTPRequestHandler):
    server_version = "ApkServer/1.0"
    protocol_version = "HTTP/1.1"

    # 由 make_handler 注入
    serve_dir: Path = Path(".")

    def log_message(self, fmt: str, *args) -> None:  # noqa: A003 - 覆盖基类
        # 默认访问日志替换为结构化一行：时间 客户端IP 请求 状态
        sys.stderr.write(
            "%s %s %s\n" % (self.log_date_time_string(), self.address_string(), fmt % args)
        )
        sys.stderr.flush()

    def _log(self, name: str, nbytes: int, status: int) -> None:
        sys.stderr.write(
            "%s client=%s file=%s bytes=%d status=%d\n"
            % (
                time.strftime("%Y-%m-%dT%H:%M:%S"),
                self.address_string(),
                name or "-",
                nbytes,
                status,
            )
        )
        sys.stderr.flush()

    def _send(self, status: int, body: bytes, ctype: str, extra: dict | None = None) -> None:
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("Connection", "close")
        if extra:
            for k, v in extra.items():
                self.send_header(k, v)
        self.end_headers()
        if self.command != "HEAD" and body:
            self.wfile.write(body)
        self.close_connection = True

    def do_HEAD(self) -> None:  # noqa: N802
        self._handle(include_body=False)

    def do_GET(self) -> None:  # noqa: N802
        self._handle(include_body=True)

    def _handle(self, include_body: bool) -> None:
        path = urlsplit(self.path).path
        if path == "/health":
            body = json.dumps(
                {"status": "ok", "dir": str(self.serve_dir), "time": int(time.time())}
            ).encode("utf-8")
            self._send(200, body, "application/json; charset=utf-8")
            self._log("health", len(body), 200)
            return

        if path in ("/", "/index.html"):
            body = self._render_index().encode("utf-8")
            self._send(200, body, "text/html; charset=utf-8")
            self._log("index", len(body), 200)
            return

        raw = unquote(path[1:]) if path.startswith("/") else ""
        target = resolve_inside(self.serve_dir, raw)
        if target is None:
            body = b"404 Not Found\n"
            self._send(404, body, "text/plain; charset=utf-8")
            self._log(raw, 0, 404)
            return

        size = target.stat().st_size
        ctype = "application/vnd.android.package-archive" if target.suffix.lower() == ".apk" else "application/octet-stream"
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(size))
        self.send_header("Content-Disposition", 'attachment; filename="%s"' % target.name.replace('"', ""))
        self.send_header("Cache-Control", "no-store")
        self.send_header("Connection", "close")
        self.end_headers()
        sent = 0
        if include_body:
            try:
                with target.open("rb") as fh:
                    for block in iter(lambda: fh.read(CHUNK), b""):
                        self.wfile.write(block)
                        sent += len(block)
            except (BrokenPipeError, ConnectionResetError):
                pass
        self._log(target.name, sent, 200)
        self.close_connection = True

    def _render_index(self) -> str:
        items = list_apks(self.serve_dir)
        rows = []
        for item in items:
            name = html.escape(item["name"])
            rows.append(
                '<li><a href="/%s">%s</a> <small>%s · sha256:%s</small></li>'
                % (name, name, human_size(item["size"]), item["sha256"])
            )
        listing = "\n".join(rows) if rows else "<li><em>目录里没有 .apk 文件</em></li>"
        return (
            "<!doctype html>\n<html lang=\"zh-CN\"><head><meta charset=\"utf-8\">"
            "<title>APK Server</title></head><body>\n"
            "<h1>APK Server</h1>\n"
            "<p>目录：%s</p>\n<ul>\n%s\n</ul>\n"
            "</body></html>\n" % (html.escape(str(self.serve_dir)), listing)
        )


def make_handler(directory: Path):
    class Handler(ApkRequestHandler):
        serve_dir = directory

    return Handler


def build_server(host: str, port: int, directory: Path) -> ThreadingHTTPServer:
    server = ThreadingHTTPServer((host, port), make_handler(directory))
    server.daemon_threads = True
    return server


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="局域网 APK 分发服务")
    parser.add_argument(
        "--dir",
        default=os.getcwd(),
        help="提供下载的目录（默认当前目录）",
    )
    parser.add_argument(
        "--host",
        default=os.environ.get("APK_SERVER_HOST", DEFAULT_HOST),
        help="监听地址（默认 0.0.0.0，env APK_SERVER_HOST）",
    )
    parser.add_argument(
        "--port",
        type=int,
        default=int(os.environ.get("APK_SERVER_PORT", DEFAULT_PORT)),
        help="监听端口（默认 8090，env APK_SERVER_PORT）",
    )
    args = parser.parse_args(argv)

    directory = Path(args.dir).expanduser().resolve()
    if not directory.is_dir():
        print("目录不存在: %s" % directory, file=sys.stderr)
        return 2

    server = build_server(args.host, args.port, directory)
    host, port = server.server_address[:2]
    print("serving %s on http://%s:%d/ (Ctrl+C 停止)" % (directory, host, port), file=sys.stderr)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("stopping", file=sys.stderr)
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
