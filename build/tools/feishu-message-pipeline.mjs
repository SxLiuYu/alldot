// 飞书消息纯适配器：收一条消息 → 调一次大脑统一消息入口 → 原样发回返回的 text 一条。
//
// 不做分流、不直答、不建任务、不解析设置命令、不读写对话历史；
// 「状态秒回」「命令」等判断都在大脑的统一消息入口里（POST /dot/bridge/v1/messages）。
// 每条回复走 state.send（runner 绑定的发送函数，立即/3 秒/10 秒三次，三次失败后释放占位）；
// 没有 state.send 时才退回注入的 reply(msg, text)。测试注入假统一入口与假发送。

const ENTRY_FAILED_TEXT = "大脑暂时没接上，稍后再试一次。";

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
