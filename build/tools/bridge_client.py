#!/usr/bin/env python3
"""桥客户端共享配置：版本选择、基地址、v1/v2 路径推导、token 读取与请求头。

四个入口（OpenSky / 天猫精灵 / 展示屏 / 小智肢体）统一从这里取，别再各抄一份。

约定：
- v2 是默认；DOT_BRIDGE_API 只有显式 v1 才回退，空值/写错都按 v2。
- 入参路径都是 v2 形态。/dot/bridge/v2/... 在 v1 下变 /dot/bridge/v1/...；
  /bridge/v2/... 在 v1 下变 /bridge/...（经 8799 转发）。其他路径原样返回。
- 网关 Bearer token 与桥 token 分开读；v1 经桥转发，不需要网关 token。
"""

from __future__ import annotations

import json
import os
from pathlib import Path

DEFAULT_GATEWAY_BASE = "http://127.0.0.1:18789"      # v2：直连网关
DEFAULT_BRIDGE_BASE = "http://127.0.0.1:8799"        # v1：经旧的 dot-bridge 转发
DEFAULT_ALLBOT_JSON = Path.home() / ".allbot" / "allbot.json"
DEFAULT_BRIDGE_TOKEN_FILE = Path.home() / ".allbot" / "dot" / "bridge-token"


def _source(env=None):
    return os.environ if env is None else env


def resolve_api(env=None) -> str:
    """桥版本：显式 v1 才回退，空/写错都按 v2。"""
    raw = str(_source(env).get("DOT_BRIDGE_API") or "").strip().lower()
    return raw if raw in ("v1", "v2") else "v2"


def gateway_base(env=None) -> str:
    source = _source(env)
    return str(source.get("DOT_GATEWAY_BASE") or DEFAULT_GATEWAY_BASE).strip().rstrip("/") or DEFAULT_GATEWAY_BASE


def bridge_base(env=None) -> str:
    source = _source(env)
    return str(source.get("DOT_BRIDGE_BASE") or DEFAULT_BRIDGE_BASE).strip().rstrip("/") or DEFAULT_BRIDGE_BASE


def versioned_path(path_v2: str, api=None) -> str:
    """把 v2 路径按版本改写；api 省略时读环境。两种形态分别处理，别用裸 replace。"""
    version = resolve_api() if api is None else api
    if version != "v1":
        return path_v2
    if path_v2.startswith("/dot/bridge/v2/"):
        return "/dot/bridge/v1/" + path_v2[len("/dot/bridge/v2/"):]
    if path_v2.startswith("/bridge/v2/"):
        return "/bridge/" + path_v2[len("/bridge/v2/"):]
    return path_v2


def read_bridge_token(path=None, env=None) -> str:
    """读桥 token 文件；path 可传客户端自己的路径，缺省用 DOT_BRIDGE_TOKEN_FILE。"""
    raw = path or _source(env).get("DOT_BRIDGE_TOKEN_FILE") or DEFAULT_BRIDGE_TOKEN_FILE
    try:
        return Path(str(raw)).expanduser().read_text(encoding="utf-8").strip()
    except OSError:
        return ""


def read_gateway_token(path=None, env=None) -> str:
    """从 allbot.json 的 gateway.auth.token 读；没有就返回空串，不打印。"""
    raw = path or _source(env).get("DOT_ALLBOT_JSON") or DEFAULT_ALLBOT_JSON
    try:
        data = json.loads(Path(str(raw)).expanduser().read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return ""
    if not isinstance(data, dict):
        return ""
    gateway = data.get("gateway")
    auth = gateway.get("auth") if isinstance(gateway, dict) else None
    token = auth.get("token") if isinstance(auth, dict) else None
    return str(token) if token else ""


def headers_for(api: str, *, bridge_token: str = "", gateway_token: str = "") -> dict[str, str]:
    """桥请求头：桥 token 必带；v2 且给了网关 token 才加 Bearer（v1 由桥补）。"""
    headers = {"x-dot-bridge-token": bridge_token}
    if api != "v1" and gateway_token:
        headers["authorization"] = "Bearer " + gateway_token
    return headers
