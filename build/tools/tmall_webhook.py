#!/usr/bin/env python3
"""天猫精灵语音技能 webhook（入口：精灵 -> charlie）。

链路（官方合法路径，见 .scratch/tmall-borrow-research/REPORT.md）：
  天猫精灵说调用词 -> 阿里云端 ASR/NLU -> POST 意图+槽位到本服务 -> 路由到
  PC2 电视控制 18901 或 主电脑网关 /dot/bridge/v2/messages（v1 回退经 8799
  的 /bridge/messages）-> 返回文本，精灵念出来。鉴权与言出一致：v2 双 token。

端点：
  GET  /health                        健康检查
  GET  /aligenie/<md5(skillId)>.txt   阿里平台校验用的认证文件（内容从配置/authFile 读）
  POST /                              技能回调（兼容 header/payload 与扁平两种 JSON 形态）

配置（环境变量优先，其次 ~/.allbot/dot/tmall.json；密钥类字段不打印、不进日志）：
  TMALL_CONFIG            配置文件路径，默认 ~/.allbot/dot/tmall.json
  TMALL_WEBHOOK_HOST      监听地址，默认 127.0.0.1（经隧道暴露）
  TMALL_WEBHOOK_PORT      监听端口，默认 18903（18902 归 PC2 设备扩展 tv_ext.py）
  TMALL_SKILL_ID          技能 id（也决定认证文件路径 md5）
  TMALL_AUTH_FILE         认证文件路径
  TMALL_SHARED_SECRET     可选共享密钥；配了就要带 x-tmall-token 头或 ?token=
  TMALL_TV_BASE           PC2 电视控制基地址，默认 http://192.168.1.11:18901
  TMALL_BRAIN_BASE        大脑基地址，优先级高于默认值（v2 默认网关、v1 默认桥）
  TMALL_BRAIN_PATH        大脑消息入口路径，优先级高于默认值
  TMALL_BRAIN_CHANNEL     大脑 channel，默认 tmall
  DOT_BRIDGE_API          桥版本：v2（默认，直连网关双 token）/ v1（经 8799 转发）
  DOT_GATEWAY_BASE        网关地址，默认 http://127.0.0.1:18789（v2 默认基地址）
  DOT_BRIDGE_BASE         桥地址，默认 http://127.0.0.1:8799（v1 回退用）
  DOT_ALLBOT_JSON         网关 Bearer token 配置，默认 ~/.allbot/allbot.json
  DOT_BRIDGE_TOKEN_FILE   桥 token 文件，默认 ~/.allbot/dot/bridge-token
  TMALL_STATE_FILE        状态文件（记录 openId/unionId/deviceId，供出口 hand 用）

未实测项：阿里回调/响应字段以公开文档与第三方实测仓库为准，见 REPORT.md。
"""

from __future__ import annotations

import argparse
import hashlib
import hmac
import json
import logging
import os
import re
import sys
import threading
import time
import urllib.error
import urllib.request
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import sys
_TOOLS_DIR = str(Path(__file__).resolve().parent)
if _TOOLS_DIR not in sys.path:
    sys.path.append(_TOOLS_DIR)
import bridge_client

VERSION = "0.1.0"

DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = 18903  # 18902 被 PC2 设备扩展（tv_ext.py）占用，这里不能撞
DEFAULT_CONFIG_PATH = Path.home() / ".allbot" / "dot" / "tmall.json"
DEFAULT_STATE_PATH = Path.home() / ".allbot" / "dot" / "tmall-state.json"
DEFAULT_TV_BASE = "http://192.168.1.11:18901"
DEFAULT_GATEWAY_BASE = "http://127.0.0.1:18789"       # v2：直连网关
DEFAULT_BRIDGE_BASE = "http://127.0.0.1:8799"         # v1：经旧的 dot-bridge 转发
DEFAULT_BRAIN_PATH_V2 = "/dot/bridge/v2/messages"
DEFAULT_BRAIN_PATH_V1 = "/bridge/messages"
DEFAULT_BRAIN_CHANNEL = "tmall"
DEFAULT_ALLBOT_JSON = Path.home() / ".allbot" / "allbot.json"
DEFAULT_BRIDGE_TOKEN_FILE = Path.home() / ".allbot" / "dot" / "bridge-token"

DEFAULT_TV_TIMEOUT_S = 8.0
DEFAULT_BRAIN_TIMEOUT_S = 60.0
MAX_BODY_BYTES = 64 * 1024

log = logging.getLogger("tmall-webhook")


# ── 配置 ────────────────────────────────────────────────────────────────────


def load_config(env: dict | None = None, config_path: str | os.PathLike | None = None) -> dict:
    """合并环境变量与配置文件；缺省值兜底。任何情况下都不把密钥写进返回值以外的日志。"""
    source = os.environ if env is None else env
    raw_path = source.get("TMALL_CONFIG") or config_path or DEFAULT_CONFIG_PATH
    path = Path(str(raw_path)).expanduser()
    data: dict = {}
    try:
        loaded = json.loads(path.read_text(encoding="utf-8"))
        if isinstance(loaded, dict):
            data = loaded
    except FileNotFoundError:
        pass
    except Exception as exc:  # noqa: BLE001
        log.warning("读配置文件失败（按空配置继续）：%s", type(exc).__name__)

    def pick(key: str, env_name: str, default: str = "") -> str:
        val = source.get(env_name)
        if val is not None and str(val).strip() != "":
            return str(val).strip()
        val = data.get(key)
        if val is not None and str(val).strip() != "":
            return str(val).strip()
        return default

    def pick_float(key: str, env_name: str, default: float) -> float:
        text = pick(key, env_name, "")
        try:
            return float(text) if text != "" else default
        except ValueError:
            return default

    auth_file = pick("authFile", "TMALL_AUTH_FILE", "")
    api = bridge_client.resolve_api(source)
    gateway_base = bridge_client.gateway_base(source)
    bridge_base = bridge_client.bridge_base(source)
    default_brain_base = bridge_base if api == "v1" else gateway_base
    default_brain_path = DEFAULT_BRAIN_PATH_V1 if api == "v1" else DEFAULT_BRAIN_PATH_V2
    allbot_json = source.get("DOT_ALLBOT_JSON") or DEFAULT_ALLBOT_JSON
    bridge_token_file = source.get("DOT_BRIDGE_TOKEN_FILE") or DEFAULT_BRIDGE_TOKEN_FILE
    return {
        "configPath": str(path),
        "host": pick("host", "TMALL_WEBHOOK_HOST", DEFAULT_HOST),
        "port": int(pick_float("port", "TMALL_WEBHOOK_PORT", float(DEFAULT_PORT))),
        "skillId": pick("skillId", "TMALL_SKILL_ID", ""),
        "authFile": str(Path(auth_file).expanduser()) if auth_file else "",
        "authContent": pick("authContent", "TMALL_AUTH_CONTENT", ""),
        "sharedSecret": pick("sharedSecret", "TMALL_SHARED_SECRET", ""),
        "tvBase": pick("tvBase", "TMALL_TV_BASE", DEFAULT_TV_BASE).rstrip("/"),
        "tvTimeoutS": pick_float("tvTimeoutS", "TMALL_TV_TIMEOUT_S", DEFAULT_TV_TIMEOUT_S),
        "brainBase": pick("brainBase", "TMALL_BRAIN_BASE", default_brain_base).rstrip("/"),
        "brainPath": pick("brainPath", "TMALL_BRAIN_PATH", default_brain_path),
        "brainChannel": pick("brainChannel", "TMALL_BRAIN_CHANNEL", DEFAULT_BRAIN_CHANNEL),
        "brainTimeoutS": pick_float("brainTimeoutS", "TMALL_BRAIN_TIMEOUT_S", DEFAULT_BRAIN_TIMEOUT_S),
        "bridgeApi": api,
        "gatewayBase": gateway_base,
        "allbotJson": str(Path(str(allbot_json)).expanduser()),
        "bridgeTokenFile": str(Path(str(bridge_token_file)).expanduser()),
        "stateFile": str(Path(pick("stateFile", "TMALL_STATE_FILE", str(DEFAULT_STATE_PATH))).expanduser()),
    }


def auth_path_for(skill_id: str) -> str:
    """阿里平台校验路径里的 md5(skillId)。skillId 为空返回空串。"""
    sid = (skill_id or "").strip()
    if sid == "":
        return ""
    return "/aligenie/%s.txt" % hashlib.md5(sid.encode("utf-8")).hexdigest()


def read_auth_file(cfg: dict) -> str | None:
    """认证文件内容：配置内嵌 authContent 优先，其次 authFile。缺失返回 None。"""
    content = (cfg.get("authContent") or "").strip()
    if content != "":
        return content + "\n"
    auth_file = cfg.get("authFile") or ""
    if auth_file == "":
        return None
    try:
        text = Path(auth_file).read_text(encoding="utf-8")
    except OSError:
        return None
    return text if text.endswith("\n") else text + "\n"


# ── 阿里回调解析 ─────────────────────────────────────────────────────────────


def _first_str(*values) -> str:
    for v in values:
        if isinstance(v, str) and v.strip() != "":
            return v.strip()
    return ""


def _slots_from(value) -> dict:
    """槽位归一：支持 {name: value} 字典、[{name,value}] 列表、阿里 slotEntities 列表。"""
    out: dict = {}
    if isinstance(value, dict):
        for k, v in value.items():
            if isinstance(v, str):
                out[str(k)] = v.strip()
            elif isinstance(v, dict):
                text = _first_str(v.get("value"), v.get("standardValue"), v.get("originalValue"))
                if text != "":
                    out[str(k)] = text
        return out
    if isinstance(value, list):
        for item in value:
            if not isinstance(item, dict):
                continue
            name = _first_str(item.get("intentParameterName"), item.get("name"), item.get("slotName"))
            if name == "":
                continue
            name = name.split("(")[0].strip()
            text = _first_str(item.get("standardValue"), item.get("value"), item.get("originalValue"))
            if name != "" and text != "":
                out[name] = text
    return out


def parse_aligenie_request(body) -> dict:
    """把阿里技能回调（header/payload 形态或扁平形态）归一成一个字典。

    返回字段：intent / slots / utterance / openId / unionId / deviceId / sessionId /
    namespace / requestId。不认识的字段忽略，不抛异常。
    """
    if not isinstance(body, dict):
        return {}
    header = body.get("header") if isinstance(body.get("header"), dict) else {}
    payload = body.get("payload") if isinstance(body.get("payload"), dict) else {}
    request_data = payload.get("requestData") if isinstance(payload.get("requestData"), dict) else {}
    if not request_data and isinstance(body.get("requestData"), dict):
        request_data = body["requestData"]

    intent = _first_str(
        payload.get("intentName"),
        payload.get("intent"),
        body.get("intentName"),
        body.get("intent"),
    )
    namespace = _first_str(header.get("namespace"), payload.get("namespace"), body.get("namespace"))
    name = _first_str(header.get("name"), payload.get("name"))
    if intent == "" and name != "" and namespace.lower() != "defaultintenthandler":
        intent = name
    slots = {}
    for raw in (payload.get("slots"), payload.get("slotEntities"), body.get("slotEntities"), body.get("slots")):
        if raw:
            slots.update(_slots_from(raw))

    utterance = _first_str(payload.get("utterance"), body.get("utterance"), body.get("query"))
    open_id = _first_str(
        payload.get("openId"),
        payload.get("userOpenId"),
        request_data.get("userOpenId"),
        body.get("openId"),
        body.get("userOpenId"),
    )
    union_id = _first_str(
        payload.get("unionId"),
        payload.get("userUnionId"),
        request_data.get("userUnionId"),
        body.get("unionId"),
    )
    device_id = _first_str(
        payload.get("deviceId"),
        payload.get("deviceOpenId"),
        request_data.get("deviceId"),
        request_data.get("deviceOpenId"),
        body.get("deviceId"),
    )
    session = body.get("skillSession") if isinstance(body.get("skillSession"), dict) else {}
    session_id = _first_str(
        body.get("sessionId"),
        payload.get("sessionId"),
        session.get("skillSessionId"),
        header.get("sessionId"),
    )
    request_id = _first_str(body.get("requestId"), header.get("messageId"), payload.get("requestId"))
    return {
        "intent": intent,
        "slots": slots,
        "utterance": utterance,
        "openId": open_id,
        "unionId": union_id,
        "deviceId": device_id,
        "sessionId": session_id,
        "namespace": namespace,
        "requestId": request_id,
    }


# ── 意图路由 ─────────────────────────────────────────────────────────────────

# 电视控制：按「意图名 + 话术 + 槽位」文本匹配，命中即调 PC2 18901。
# 说明：开/关都是遥控器电源键（同一个 toggle），其余走 /api/* 路径；按键名以 PC2 实际为准。
TV_RULES: list[tuple[re.Pattern, str, str]] = [
    (re.compile(r"下一集|下集|下一个"), "/api/next", "好，下一集。"),
    (re.compile(r"上一集|上集|前一个"), "/api/prev", "好，上一集。"),
    (re.compile(r"暂停"), "/api/pause", "好，暂停了。"),
    (re.compile(r"继续播放|恢复播放|接着播|播放|继续"), "/api/resume", "好，继续播放。"),
    (re.compile(r"停止播放|停一下|停止"), "/api/stop", "好，停了。"),
    (re.compile(r"静音"), "/api/key?k=mute", "好，静音。"),
    (re.compile(r"音量(加|大|调大|大一点|大点)|大声点|声音大"), "/api/vol?step=1", "好，音量加大。"),
    (re.compile(r"音量(减|小|调小|小一点|小点)|小声点|声音小"), "/api/vol?step=-1", "好，音量减小。"),
    (re.compile(r"下一台|下一个频道|换台|频道加"), "/api/key?k=channelup", "好，换台。"),
    (re.compile(r"上一台|上一个频道|频道减"), "/api/key?k=channeldown", "好，上一台。"),
    (re.compile(r"开机|打开电视|开电视|关电视|关闭电视|关机"), "/api/key?k=power", "好，电视电源已切换。"),
]

BRAIN_INTENT_RE = re.compile(r"问|大脑|查询|查一下|问答")
DEFAULT_UNKNOWN_TEXT = "这个我还不会，你可以说电视下一集、暂停、音量加大，或者问我一个问题。"


def route_request(parsed: dict) -> dict:
    """纯路由：返回 {kind: tv|brain|unknown, path?, text?, reply?}。"""
    intent = str(parsed.get("intent") or "")
    utterance = str(parsed.get("utterance") or "")
    slots = parsed.get("slots") or {}
    slot_text = " ".join(str(v) for v in slots.values() if isinstance(v, str))
    haystack = " ".join(p for p in (intent, utterance, slot_text) if p).strip()

    for pattern, api_path, reply in TV_RULES:
        if pattern.search(haystack):
            return {"kind": "tv", "path": api_path, "reply": reply}

    if BRAIN_INTENT_RE.search(intent) or intent == "" or intent.lower() in ("fallback", "default"):
        question = _first_str(
            slots.get("question"),
            slots.get("text"),
            slots.get("query"),
            slots.get("content"),
            utterance,
        )
        if question != "":
            return {"kind": "brain", "text": question}
    if BRAIN_INTENT_RE.search(haystack):
        question = _first_str(slots.get("question"), slots.get("text"), slots.get("query"), utterance)
        if question != "":
            return {"kind": "brain", "text": question}
    return {"kind": "unknown", "reply": DEFAULT_UNKNOWN_TEXT}


# ── 出站调用（transport 可注入，测试不真打） ──────────────────────────────────

# 本机 HTTP_PROXY=http://127.0.0.1:1081 是死的，所有出站都走这个无代理 opener。
# 测试可替换 _OPENER 为假 opener，不打真实服务。
_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def default_transport(method: str, url: str, body: bytes | None, headers: dict, timeout: float, opener=None) -> tuple[int, str]:
    """标准库直连（不走系统代理）。返回 (status, text)；opener 可注入做假 HTTP 测试。"""
    req = urllib.request.Request(url, data=body, method=method)
    for k, v in headers.items():
        req.add_header(k, v)
    op = opener or _OPENER
    try:
        with op.open(req, timeout=timeout) as resp:
            raw = resp.read()
            return int(resp.status), raw.decode("utf-8", errors="replace")
    except urllib.error.HTTPError as exc:
        try:
            raw = exc.read().decode("utf-8", errors="replace")
        except Exception:  # noqa: BLE001
            raw = ""
        return int(exc.code), raw


def brain_headers(cfg: dict) -> dict | None:
    """大脑请求头；token 读不到记日志并返回 None，不把空 token 静默发出去。

    配置里直接给 bridgeToken/gatewayToken 可跳过读文件（测试用）；生产从文件读。
    """
    api = str(cfg.get("bridgeApi") or "v2")
    bridge_token = str(cfg.get("bridgeToken") or "").strip() or bridge_client.read_bridge_token(
        cfg.get("bridgeTokenFile") or DEFAULT_BRIDGE_TOKEN_FILE
    )
    if not bridge_token:
        log.warning(
            "调大脑失败：token 读不到（桥 token 文件 %s）",
            cfg.get("bridgeTokenFile") or DEFAULT_BRIDGE_TOKEN_FILE,
        )
        return None
    gateway_token_value = ""
    if api != "v1":
        gateway_token_value = str(cfg.get("gatewayToken") or "").strip() or bridge_client.read_gateway_token(
            cfg.get("allbotJson") or DEFAULT_ALLBOT_JSON
        )
        if not gateway_token_value:
            log.warning(
                "调大脑失败：token 读不到（网关 Bearer token，allbot.json=%s）",
                cfg.get("allbotJson") or DEFAULT_ALLBOT_JSON,
            )
            return None
    headers = {"Content-Type": "application/json; charset=utf-8"}
    headers.update(bridge_client.headers_for(
        api, bridge_token=bridge_token, gateway_token=gateway_token_value
    ))
    return headers


def _json_text(raw: str) -> dict:
    try:
        parsed = json.loads(raw)
    except Exception:  # noqa: BLE001
        return {}
    return parsed if isinstance(parsed, dict) else {}


def call_tv(cfg: dict, path: str, transport) -> tuple[bool, str]:
    url = cfg["tvBase"] + path
    try:
        status, raw = transport("GET", url, None, {}, cfg.get("tvTimeoutS", DEFAULT_TV_TIMEOUT_S))
    except Exception as exc:  # noqa: BLE001
        log.warning("调 PC2 电视控制失败：%s", type(exc).__name__)
        return False, "电视没控制成，PC2 连不上。"
    data = _json_text(raw)
    if 200 <= status < 300 and data.get("ok") is not False:
        return True, ""
    log.warning("PC2 电视控制返回异常：status=%s", status)
    return False, "电视没控制成，PC2 返回错误。"


def _extract_brain_text(raw: str) -> str:
    data = _json_text(raw)
    if not data:
        return raw.strip()[:200]
    candidates = [data]
    for key in ("body", "data", "result"):
        nested = data.get(key)
        if isinstance(nested, dict):
            candidates.append(nested)
    for obj in candidates:
        for key in ("text", "reply", "message", "answer", "content"):
            val = obj.get(key)
            if isinstance(val, str) and val.strip() != "":
                return val.strip()
    return ""


def call_brain(cfg: dict, question: str, transport, session_id: str = "") -> tuple[bool, str]:
    url = cfg["brainBase"] + cfg["brainPath"]
    payload = {
        "channel": cfg.get("brainChannel", DEFAULT_BRAIN_CHANNEL),
        "text": question,
        "message_id": "tmall-" + uuid.uuid4().hex,
    }
    if session_id:
        payload["session_id"] = session_id
    body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    headers = brain_headers(cfg)
    if headers is None:
        return False, "大脑没回话，等会儿再问。"
    try:
        status, raw = transport("POST", url, body, headers, cfg.get("brainTimeoutS", DEFAULT_BRAIN_TIMEOUT_S))
    except urllib.error.HTTPError as exc:
        status, raw = int(exc.code), ""
        try:
            raw = exc.read().decode("utf-8", errors="replace")
        except Exception:  # noqa: BLE001
            pass
    except urllib.error.URLError as exc:
        log.warning("调大脑失败：网关没起（连接被拒）：%s（url=%s）", getattr(exc, "reason", exc), url)
        return False, "大脑没回话，等会儿再问。"
    except ConnectionRefusedError as exc:
        log.warning("调大脑失败：网关没起（连接被拒）：%s（url=%s）", exc, url)
        return False, "大脑没回话，等会儿再问。"
    except OSError as exc:
        log.warning("调大脑失败：网关没起（连接失败）：%s（url=%s）", type(exc).__name__, url)
        return False, "大脑没回话，等会儿再问。"

    if status == 404:
        log.warning("调大脑失败：路径 404（网关没挂该入口）：%s", url)
        return False, "大脑没回话，等会儿再问。"
    if not (200 <= status < 300):
        log.warning("调大脑失败：网关返回异常：status=%s url=%s", status, url)
        return False, "大脑没回话，等会儿再问。"
    text = _extract_brain_text(raw)
    if text == "":
        return False, "大脑没回话，等会儿再问。"
    return True, text


# ── 状态文件（openId/unionId/deviceId，供出口 hand 用；不打印） ──────────────


def record_identity(state_file: str, parsed: dict) -> None:
    if not state_file:
        return
    keys = (("openIds", parsed.get("openId")), ("unionIds", parsed.get("unionId")), ("devices", parsed.get("deviceId")))
    if not any(isinstance(v, str) and v.strip() != "" for _, v in keys):
        return
    path = Path(state_file)
    state: dict = {}
    try:
        loaded = json.loads(path.read_text(encoding="utf-8"))
        if isinstance(loaded, dict):
            state = loaded
    except FileNotFoundError:
        pass
    except Exception as exc:  # noqa: BLE001
        log.warning("读状态文件失败：%s", type(exc).__name__)
    for field, value in keys:
        if not isinstance(value, str) or value.strip() == "":
            continue
        bucket = state.get(field)
        if not isinstance(bucket, list):
            bucket = []
        if value not in bucket:
            bucket.append(value)
        state[field] = bucket[-20:]
    state["updatedAt"] = time.strftime("%Y-%m-%dT%H:%M:%S%z")
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_suffix(path.suffix + ".tmp")
        tmp.write_text(json.dumps(state, ensure_ascii=False, indent=2), encoding="utf-8")
        os.replace(tmp, path)
    except OSError as exc:
        log.warning("写状态文件失败：%s", type(exc).__name__)


# ── 阿里响应格式 ─────────────────────────────────────────────────────────────


def build_aligenie_reply(
    text: str,
    result_type: str = "RESULT",
    execute_code: str = "SUCCESS",
    code: str = "0",
) -> dict:
    """技能响应（returnCode/returnMessage/returnValue.reply）。

    字段按第三方实测仓库（VRISE/tmall-genie-chain）与公开文档整理；官方原文需登录未能核对。
    """
    return {
        "returnCode": code,
        "returnMessage": "",
        "returnValue": {
            "reply": text,
            "comment": text,
            "resultType": result_type,
            "executeCode": execute_code,
            "properties": {},
        },
    }


def handle_callback(body, cfg: dict, transport) -> dict:
    """处理一条技能回调，返回阿里响应 dict。"""
    parsed = parse_aligenie_request(body)
    if not parsed:
        return build_aligenie_reply("没听清，再说一遍。", execute_code="EXECUTE_ERROR", code="1")
    try:
        record_identity(cfg.get("stateFile", ""), parsed)
    except Exception as exc:  # noqa: BLE001
        log.warning("记录身份失败：%s", type(exc).__name__)

    route = route_request(parsed)
    kind = route["kind"]
    if kind == "tv":
        ok, err = call_tv(cfg, route["path"], transport)
        return build_aligenie_reply(route["reply"] if ok else err, execute_code="SUCCESS" if ok else "EXECUTE_ERROR")
    if kind == "brain":
        ok, text = call_brain(cfg, route["text"], transport, str(parsed.get("sessionId") or ""))
        return build_aligenie_reply(text, execute_code="SUCCESS" if ok else "EXECUTE_ERROR")
    return build_aligenie_reply(route["reply"])


# ── HTTP 服务 ────────────────────────────────────────────────────────────────


def make_handler(cfg: dict, transport):
    expected_auth_path = auth_path_for(cfg.get("skillId", ""))

    class Handler(BaseHTTPRequestHandler):
        server_version = "tmall-webhook/" + VERSION

        def log_message(self, fmt, *args):  # 默认日志会带请求行；降到 debug，且不打印请求体
            log.debug("%s - %s", self.address_string(), fmt % args)

        def _send(self, status: int, body: bytes, content_type: str) -> None:
            self.send_response(status)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def _json(self, status: int, obj: dict) -> None:
            self._send(status, json.dumps(obj, ensure_ascii=False).encode("utf-8"), "application/json; charset=utf-8")

        def do_GET(self):  # noqa: N802
            path = self.path.split("?", 1)[0]
            if path == "/health":
                self._json(200, {
                    "ok": True,
                    "service": "tmall-webhook",
                    "version": VERSION,
                    "skill_configured": expected_auth_path != "",
                })
                return
            if path.startswith("/aligenie/"):
                if expected_auth_path == "":
                    log.warning("认证文件请求被拒：skillId 没配")
                    self._send(404, b"skill id not configured\n", "text/plain; charset=utf-8")
                    return
                if path != expected_auth_path:
                    log.warning("认证文件请求路径不匹配")
                    self._send(404, b"not found\n", "text/plain; charset=utf-8")
                    return
                content = read_auth_file(cfg)
                if content is None:
                    log.warning("认证文件缺失：authFile 没配或读不到")
                    self._send(404, b"auth file missing\n", "text/plain; charset=utf-8")
                    return
                self._send(200, content.encode("utf-8"), "text/plain; charset=utf-8")
                return
            self._send(404, b"not found\n", "text/plain; charset=utf-8")

        def do_POST(self):  # noqa: N802
            path = self.path.split("?", 1)[0]
            if path not in ("/", ""):
                self._send(404, b"not found\n", "text/plain; charset=utf-8")
                return
            secret = cfg.get("sharedSecret", "")
            if secret != "":
                query = self.path.split("?", 1)[1] if "?" in self.path else ""
                token = self.headers.get("x-tmall-token", "")
                if token == "":
                    for part in query.split("&"):
                        if part.startswith("token="):
                            token = part[len("token="):]
                if not hmac.compare_digest(token, secret):
                    log.warning("回调被拒：共享密钥不匹配")
                    self._json(403, {"ok": False, "error": "forbidden"})
                    return
            try:
                length = int(self.headers.get("Content-Length", "0") or "0")
            except ValueError:
                length = 0
            if length <= 0 or length > MAX_BODY_BYTES:
                self._json(400, {"ok": False, "error": "bad_body"})
                return
            raw = self.rfile.read(length)
            try:
                body = json.loads(raw.decode("utf-8"))
            except Exception:  # noqa: BLE001
                log.warning("回调 JSON 解析失败")
                self._json(400, {"ok": False, "error": "bad_json"})
                return
            reply = handle_callback(body, cfg, transport)
            self._json(200, reply)

    return Handler


def create_server(cfg: dict, transport=None, host: str | None = None, port: int | None = None) -> ThreadingHTTPServer:
    handler = make_handler(cfg, transport or default_transport)
    return ThreadingHTTPServer((host or cfg["host"], int(cfg["port"] if port is None else port)), handler)


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description="天猫精灵语音技能 webhook")
    parser.add_argument("--host", default=None)
    parser.add_argument("--port", type=int, default=None)
    parser.add_argument("--config", default=None)
    args = parser.parse_args(argv)
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    cfg = load_config(config_path=args.config)
    server = create_server(cfg, host=args.host, port=args.port)
    host, port = server.server_address[:2]
    log.info("tmall-webhook 监听 http://%s:%s（skillId 已配=%s）", host, port, cfg["skillId"] != "")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
