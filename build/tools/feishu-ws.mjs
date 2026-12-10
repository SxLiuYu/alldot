// 飞书长连接（WebSocket）收消息运行器。
// 为什么单独一个进程：桥 8799 是 HTTP 服务，长连接要一直挂着 WebSocket；
// 官方 SDK（@larksuiteoapi/node-sdk）负责鉴权和断线重连，这里只管收到消息后干什么。
// 凭据沿用 ~/.allbot/allbot.json 的 channels.feishu（appId/appSecret），不另存一份。
//
// 现阶段（2026-12-09）：
// - 收到单聊/群聊消息 → 在账本建一条任务（走和界面同一套入库）→ 回一条「收到，任务已建：…」。
// - 审批卡按钮（card.action.trigger）→ 调桥的 POST /api/approvals/answer 落结论 →
//   把卡片换成「已同意/已拒绝」结果卡。桥 token 每次现读 ~/.allbot/dot/bridge-token，
//   不打印、不缓存（token 会轮换）。幂等由账本保证：已决的单回 already_decided，不重复记账。

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const lark = await import("@larksuiteoapi/node-sdk").then((m) => m.default ?? m);
const { createCardActionHandler } = await import("../dot-core/src/bridge/feishu-card.ts");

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
const client = new lark.Client({ appId: creds.appId, appSecret: creds.appSecret, domain: creds.domain });

const log = (...a) => console.log(new Date().toISOString(), "[feishu-ws]", ...a);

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
  } catch (err) {
    log("回复失败", (err ?? "").toString().slice(0, 200));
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

// 审批卡按钮回调：action.value 里带 { approvalId, decision }，落桥的审批接口后
// 把卡片换成结果卡（已同意/已拒绝），重复点由账本回 already_decided、不重复执行。
const handleCardAction = createCardActionHandler({
  bridgeBase: BRIDGE_BASE,
  readToken: readBridgeToken,
  updateCard: async (messageId, card) => {
    await client.im.v1.message.patch({
      path: { message_id: messageId },
      data: { content: JSON.stringify(card) },
    });
    log("卡片已更新", messageId);
  },
  log: (line) => log(line),
});

const eventDispatcher = new lark.EventDispatcher({}).register({
  "card.action.trigger": async (data) => handleCardAction(data),
  "im.message.receive_v1": async (data) => {
    const msg = data?.message ?? {};
    const msgType = msg.message_type ?? "";
    // 文本消息才处理；其他类型（图/文件）先如实回一句。
    let text = "";
    try {
      const content = JSON.parse(msg.content ?? "{}");
      text = String(content.text ?? "").trim();
    } catch {
      text = "";
    }
    log("收到消息", `chat=${msg.chat_id} type=${msgType} text=${text.slice(0, 60)}`);
    if (text === "") {
      await replyText(msg, "这条消息我还没学会读（目前只认文字），先原样收下了。");
      return;
    }
    try {
      // 先拦「问 alldot 自己状态」的消息：直接读账本秒回，不建任务、不花模型 token。
      if (/(还没|未完成|没做完|进度|状态|做了什么|干了什么|在干嘛|在做什么)/.test(text)) {
        await replyStatus(msg);
        return;
      }
      // 走和界面/桥同一个账本入口建任务，保证审批、结算、成本账都齐全。
      const { spawnSync } = await import("node:child_process");
      const repo = "C:/Users/user/Documents/研究/dot";
      const intent = text.replace(/\s+/g, " ").trim().slice(0, 500);
      const r = spawnSync(
        process.execPath,
        [
          "build/tools/run-dispatcher.mjs",
          "dispatch",
          intent,
          "--workspace",
          "C:/Users/user/Documents/练习",
          "--profile",
          "balanced",
        ],
        { cwd: repo, encoding: "utf8", timeout: 30_000, windowsHide: true },
      );
      const out = `${r.stdout ?? ""}\n${r.stderr ?? ""}`;
      const m = /task_[0-9a-f]+/.exec(out);
      if (m) {
        await replyText(msg, `收到，任务已建（${m[0]}）：${intent.slice(0, 80)}。做完我会在这里告诉你。`);
      } else {
        await replyText(msg, `收到，但建任务没成功：${out.slice(0, 140)}`);
      }
    } catch (err) {
      await replyText(msg, `收到，但处理出错了：${String((err ?? "").toString()).slice(0, 140)}`);
    }
  },
});

/** 直接查账本回「现在有哪些没做完 / 在跑什么」。只读，秒回。 */
async function replyStatus(msg) {
  const { openLedger } = await import("../dot-core/src/ledger/db.ts");
  const { listTasks } = await import("../dot-core/src/ledger/index.ts");
  let db = null;
  try {
    db = openLedger(join(homedir(), ".allbot", "dot", "ledger", "dot.db"), { readOnly: true, createDir: false });
    const running = listTasks(db, { state: ["running", "queued"], limit: 10 }).filter(
      (t) => t.parent_id === null || t.parent_id === undefined || t.parent_id === "",
    );
    const waiting = listTasks(db, { state: ["awaiting_approval", "paused"], limit: 10 }).filter(
      (t) => t.parent_id === null || t.parent_id === undefined || t.parent_id === "",
    );
    const short = (t) => `· ${String(t.intent).replace(/\s+/g, " ").slice(0, 40)}（${t.id.slice(5, 13)}）`;
    const parts = [];
    if (running.length > 0) parts.push(`正在跑 ${running.length} 件：\n${running.map(short).join("\n")}`);
    if (waiting.length > 0) parts.push(`等你/停着 ${waiting.length} 件：\n${waiting.map(short).join("\n")}`);
    if (parts.length === 0) parts.push("现在没有没做完的事：在跑的 0 件，等你批/停着的 0 件。");
    await replyText(msg, parts.join("\n——\n"));
  } catch (err) {
    await replyText(msg, `查状态失败了：${String((err ?? "").toString()).slice(0, 100)}`);
  } finally {
    try {
      db?.close();
    } catch { /* 关不上不影响 */ }
  }
}

const ws = new lark.WSClient({ appId: creds.appId, appSecret: creds.appSecret, domain: creds.domain, loggerLevel: "info" });
log("启动长连接", `appId=${creds.appId}`);
await ws.start({ eventDispatcher });
log("长连接已建立，等消息");
