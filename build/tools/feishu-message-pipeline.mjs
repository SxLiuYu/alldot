// 飞书消息纯适配器：收一条消息 → 调一次大脑统一消息入口 → 原样发回返回的 text 一条。
//
// 不做分流、不直答、不建任务、不解析设置命令、不读写对话历史；
// 「状态秒回」「命令」等判断都在大脑的统一消息入口里（默认 POST /dot/bridge/v2/messages；
// DOT_BRIDGE_API=v1 时回退到旧的 /bridge/messages）。
// 每条回复走 state.send（runner 绑定的发送函数，立即/3 秒/10 秒三次，三次失败后释放占位）；
// 没有 state.send 时才退回注入的 reply(msg, text)。测试注入假统一入口与假发送。

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const ENTRY_FAILED_TEXT = "大脑暂时没接上，稍后再试一次。";

// —— 桥 v2 客户端（飞书/行情/日报共用；v1 回退粒度按客户端） ——

/** 默认 v2；`DOT_BRIDGE_API=v1` 才回退旧路径。 */
export function resolveBridgeApi(env = process.env) {
  const raw = String(env?.DOT_BRIDGE_API ?? "").trim().toLowerCase();
  return raw === "v1" ? "v1" : "v2";
}

export const BRIDGE_V2_BASE_PATH = "/dot/bridge/v2";
export const OUTBOX_EVENTS_PATH = `${BRIDGE_V2_BASE_PATH}/outbox/events`;

/**
 * 端点地址：v2 直连网关（18789），v1 回退到 8799 的 /bridge/*（由桥转发到 v1）。
 * 两个版本分开算 base，避免把 v2 路径发给只转 /bridge/* 的 8799。
 */
export function bridgeEndpoint(name, env = process.env, api = resolveBridgeApi(env)) {
  if (api === "v1") {
    const base = String(env?.DOT_BRIDGE_URL || "http://127.0.0.1:8799").replace(/\/+$/, "");
    return { base, path: `/bridge/${name}` };
  }
  const base = String(env?.DOT_GATEWAY_URL || "http://127.0.0.1:18789").replace(/\/+$/, "");
  return { base, path: `${BRIDGE_V2_BASE_PATH}/${name}` };
}

/** 网关 token（v2 的 Authorization: Bearer）：~/.allbot/allbot.json 的 gateway.auth.token。不打印。 */
function readGatewayTokenFrom(homeDir, readFile) {
  try {
    const cfg = JSON.parse(readFile(join(homeDir, ".allbot", "allbot.json"), "utf8"));
    const token = cfg?.gateway?.auth?.token;
    return typeof token === "string" && token.trim() !== "" ? token.trim() : null;
  } catch {
    return null;
  }
}

/** 桥 token（x-dot-bridge-token）：~/.allbot/dot/bridge-token。不打印。 */
function readBridgeTokenFrom(homeDir, readFile) {
  try {
    const token = readFile(join(homeDir, ".allbot", "dot", "bridge-token"), "utf8").trim();
    return token !== "" ? token : null;
  } catch {
    return null;
  }
}

/**
 * 造一个桥请求器：返回 `(name, options) => {status, body}`。
 * v2 带网关 token + 桥 token（与其它 v2 端点同一套头）；v1 只带桥 token。
 * 读文件与 fetch 都可注入，测试不用碰真实凭据/网络。
 */
export function createBridgeRequester({
  env = process.env,
  homeDir = homedir(),
  readFile = readFileSync,
  fetchImpl = fetch,
  timeoutMs = 15_000,
  api = resolveBridgeApi(env),
  readToken,
  readGatewayToken,
} = {}) {
  const getBridgeToken = readToken ?? (() => readBridgeTokenFrom(homeDir, readFile));
  const getGatewayToken = readGatewayToken ?? (() => readGatewayTokenFrom(homeDir, readFile));
  return async function bridgeRequest(name, options = {}) {
    const { base, path } = bridgeEndpoint(name, env, api);
    const bridgeToken = getBridgeToken();
    if (bridgeToken === null || bridgeToken === undefined || bridgeToken === "") {
      return { status: 401, body: { ok: false, error: "bridge_token_missing" } };
    }
    const headers = { "Content-Type": "application/json", "x-dot-bridge-token": bridgeToken };
    if (api === "v2") {
      const gatewayToken = getGatewayToken();
      if (gatewayToken === null || gatewayToken === undefined || gatewayToken === "") {
        return { status: 401, body: { ok: false, error: "gateway_token_missing" } };
      }
      headers.Authorization = `Bearer ${gatewayToken}`;
    }
    try {
      const res = await fetchImpl(`${base}${path}`, {
        method: options.method ?? "POST",
        headers,
        ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
        signal: AbortSignal.timeout(options.timeoutMs ?? timeoutMs),
      });
      let body = null;
      try { body = await res.json(); } catch { body = null; }
      return { status: res.status, body };
    } catch (err) {
      return { status: 503, body: { ok: false, error: "bridge_unreachable", message: String(err) } };
    }
  };
}

/**
 * 提交一条 v2 出口事件。没有 v1 回退（v1 没有这个端点），所以强制走 v2。
 * 失败一律抛错，调用方不能静默当成成功。
 */
export async function submitOutboxEvent(event, opts = {}) {
  const requester = opts.requester ?? createBridgeRequester({ ...opts, api: "v2" });
  const res = await requester("outbox/events", { method: "POST", body: event });
  if (res.status !== 202 || res.body?.accepted !== true) {
    throw new Error(`出口事件提交失败：HTTP ${res.status} ${JSON.stringify(res.body ?? {}).slice(0, 160)}`);
  }
  return res.body;
}

const PLACEHOLDER_BY_TYPE = {
  image: "[图片]",
  file: "[文件]",
  audio: "[语音]",
  media: "[视频]",
  video: "[视频]",
  interactive: "[卡片]",
  post: "[富文本]",
};

function parseContent(msg) {
  try {
    const value = JSON.parse(msg.content ?? "{}");
    return value !== null && typeof value === "object" && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}

function pickStrings(source, keys) {
  const out = {};
  for (const key of keys) {
    if (typeof source?.[key] === "string" && source[key].trim() !== "") out[key] = source[key].trim();
  }
  return out;
}

/** 从飞书消息里取文本与附件信息（协议转换，不做业务判断）。 */
function parseIncomingMessage(msg) {
  const msgType = typeof msg.message_type === "string" ? msg.message_type : "";
  const content = parseContent(msg);
  if (msgType === "text" || msgType === "") {
    const text = typeof content.text === "string" ? content.text.trim() : "";
    return { text, attachments: [] };
  }
  if (msgType === "image") {
    const meta = pickStrings(content, ["image_key"]);
    return {
      text: PLACEHOLDER_BY_TYPE.image,
      attachments: [Object.keys(meta).length > 0 ? { type: "image", ...meta } : { type: "image" }],
    };
  }
  if (msgType === "file") {
    const meta = pickStrings(content, ["file_key", "file_name"]);
    return {
      text: meta.file_name !== undefined ? `[文件] ${meta.file_name}` : PLACEHOLDER_BY_TYPE.file,
      attachments: [Object.keys(meta).length > 0 ? { type: "file", ...meta } : { type: "file" }],
    };
  }
  const placeholder = PLACEHOLDER_BY_TYPE[msgType] ?? `[${msgType || "消息"}]`;
  const meta = pickStrings(content, ["image_key", "file_key", "file_name"]);
  return {
    text: placeholder,
    attachments: [Object.keys(meta).length > 0 ? { type: msgType, ...meta } : { type: msgType }],
  };
}

function resolveUserId(msg, event) {
  const sender = event?.sender ?? {};
  const senderId = sender.sender_id ?? sender;
  for (const value of [senderId.open_id, senderId.user_id, senderId.union_id, sender.open_id]) {
    if (typeof value === "string" && value.trim() !== "") return value.trim();
  }
  const chatId = typeof msg.chat_id === "string" ? msg.chat_id.trim() : "";
  return chatId !== "" ? chatId : "unknown";
}

export function createMessageProcessor({ entry, reply, log = () => {} } = {}) {
  return async function processFeishuMessage(msg, send, state, event) {
    const say = typeof send === "function" ? send : (text) => reply(msg, text);
    const msgType = msg.message_type ?? "";
    const { text, attachments } = parseIncomingMessage(msg);
    log("收到消息", `chat=${msg.chat_id} chat_type=${msg.chat_type ?? ""} type=${msgType} text=${text.slice(0, 60)}`);

    if (typeof entry !== "function") {
      log("统一消息入口未接入");
      await say(ENTRY_FAILED_TEXT);
      return;
    }

    let response = null;
    try {
      response = await entry({
        channel: "feishu",
        session_id: String(msg.chat_id ?? ""),
        user_id: resolveUserId(msg, event),
        message_id: String(msg.message_id ?? ""),
        text,
        ...(attachments.length > 0 ? { attachments } : {}),
      });
    } catch (err) {
      log("统一消息入口调用失败", String(err).slice(0, 200));
      response = null;
    }

    const body =
      response?.body !== null && typeof response?.body === "object" && !Array.isArray(response.body)
        ? response.body
        : null;
    const out =
      response?.status === 200 && body?.ok === true && typeof body.text === "string" && body.text.trim() !== ""
        ? body.text
        : "";
    if (out === "") {
      if (body?.silent === true) {
        // 入口明确说「这次不说话」（任务已受理，结果由出口另发）：不要补兜底文案。
        log("统一消息入口要求静默，本层不发言");
        return;
      }
      if (response !== null) {
        log("统一消息入口没给出可发送文本", `status=${String(response.status)} error=${String(body?.error ?? "")}`);
      }
      await say(ENTRY_FAILED_TEXT);
      return;
    }
    log("统一消息入口返回", `kind=${String(body.kind ?? "")}`);
    await say(out);
  };
}
