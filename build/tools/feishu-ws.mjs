// 飞书长连接（WebSocket）纯适配器运行器。
// 只做：收消息、去重、调一次大脑统一消息入口（POST /bridge/messages）、发回返回的 text；
// 以及审批卡按钮回调（card.action.trigger）落账并换成结果卡。
// 不存对话历史、不直答、不建任务、不解析设置命令、不做分流——这些都在大脑里。
// 凭据沿用 ~/.allbot/allbot.json 的 channels.feishu（appId/appSecret），不另存一份。

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { createMessageProcessor } from "./feishu-message-pipeline.mjs";
import { createFeishuMessageRunner, FeishuDedupeStore, resolveDedupeFilePath } from "./feishu-dedupe.mjs";

const lark = await import("@larksuiteoapi/node-sdk").then((m) => m.default ?? m);
const { createCardActionHandler } = await import("../dot-core/src/bridge/feishu-card.ts");
const { createDirectHttpInstance } = await import("../dot-core/src/bridge/feishu-http.ts");
const httpInstance = await createDirectHttpInstance();

function readCreds() {
  const p = join(homedir(), ".allbot", "allbot.json");
  const cfg = JSON.parse(readFileSync(p, "utf8"));
  const f = (cfg.channels ?? {}).feishu ?? {};
  const appId = typeof f.appId === "string" ? f.appId.trim() : "";
  const appSecret = typeof f.appSecret === "string" ? f.appSecret.trim() : "";
  if (appId === "" || appSecret === "") throw new Error("allbot.json 里没有 channels.feishu.appId/appSecret");
  const domain = f.domain === "lark" ? lark.Domain.Lark : lark.Domain.Feishu;
  return { appId, appSecret, domain };
}

const creds = readCreds();
const client = new lark.Client({ appId: creds.appId, appSecret: creds.appSecret, domain: creds.domain, httpInstance });

const log = (...a) => console.log(new Date().toISOString(), "[feishu-ws]", ...a);

// 单实例由部署流程保证（先停旧进程再起新进程），脚本里不做文件锁。
const DEDUPE_FILE = resolveDedupeFilePath();

/** 低层发送：只发一次，不重试。所有回复统一经 runner 的 state.send 调用它。 */
async function replyText(message, text) {
  try {
    await client.im.v1.message.create({
      params: { receive_id_type: "chat_id" },
      data: {
        receive_id: message.chat_id,
        msg_type: "text",
        content: JSON.stringify({ text }),
      },
    });
    log("已回复", message.chat_id);
    return true;
  } catch (err) {
    log("回复失败", (err ?? "").toString().slice(0, 200));
    return false;
  }
}

/** 桥地址：本机 8799（server.ts DEFAULT_PORT）。回调走 loopback，不出公网。 */
const BRIDGE_BASE = process.env.DOT_BRIDGE_URL || "http://127.0.0.1:8799";

/** 桥 token 每次现读（token 会轮换）；读不到回 null，handler 自己报错。不打印。 */
function readBridgeToken() {
  try {
    return readFileSync(join(homedir(), ".allbot", "dot", "bridge-token"), "utf8").trim() || null;
  } catch {
    return null;
  }
}

async function bridgeRequest(path, options = {}) {
  const token = readBridgeToken();
  if (token === null) return { status: 401, body: { ok: false, error: "bridge_token_missing" } };
  try {
    const res = await fetch(`${BRIDGE_BASE}${path}`, {
      method: options.method ?? "GET",
      headers: {
        "Content-Type": "application/json",
        "x-dot-bridge-token": token,
      },
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
      signal: AbortSignal.timeout(options.timeoutMs ?? 15000),
    });
    let body = null;
    try { body = await res.json(); } catch { body = null; }
    return { status: res.status, body };
  } catch (err) {
    return { status: 503, body: { ok: false, error: "bridge_unreachable", message: String(err) } };
  }
}

// 审批卡按钮回调：action.value 里带 { approvalId, decision }，落桥的审批接口后
// 把卡片换成结果卡（已同意/已拒绝），重复点由账本回 already_decided、不重复执行。
const handleCardAction = createCardActionHandler({
  bridgeBase: BRIDGE_BASE,
  readToken: readBridgeToken,
  by: "feishu",
  updateCard: async (messageId, card) => {
    await client.im.v1.message.patch({
      path: { message_id: messageId },
      data: { content: JSON.stringify(card) },
    });
    log("卡片已更新", messageId);
  },
  log: (line) => log(line),
});

const dedupe = new FeishuDedupeStore({ filePath: DEDUPE_FILE, log });

// 收到用户消息只调一次大脑统一消息入口，原样发送返回的那一条 text。
// 180 秒覆盖大脑里直答 150 秒总预算 + 记账余量。
const processMessage = createMessageProcessor({
  log,
  reply: (msg, text) => replyText(msg, text),
  entry: (body) => bridgeRequest("/bridge/messages", { method: "POST", body, timeoutMs: 180_000 }),
});

// 事件入口先按 message_id 占位（落盘、重启/重投都挡得住），耗时处理丢后台。
// handler 同步返回，SDK 才能及时回执；回复三次都发失败就记日志并释放占位，不记 done。
const messageRunner = createFeishuMessageRunner({
  dedupe,
  processMessage,
  log,
  sendOnce: (msg, text) => replyText(msg, text),
});

const eventDispatcher = new lark.EventDispatcher({}).register({
  "card.action.trigger": async (data) => handleCardAction(data),
  "im.message.receive_v1": (data) => messageRunner.handle(data),
});

const ws = new lark.WSClient({ appId: creds.appId, appSecret: creds.appSecret, domain: creds.domain, loggerLevel: "info", httpInstance });
log("启动长连接", `appId=${creds.appId}`);
await ws.start({ eventDispatcher });
log("长连接已建立，等消息");
