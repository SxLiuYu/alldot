// 飞书长连接（WebSocket）收消息运行器。
// 为什么单独一个进程：桥 8799 是 HTTP 服务，长连接要一直挂着 WebSocket；
// 官方 SDK（@larksuiteoapi/node-sdk）负责鉴权和断线重连，这里只管收到消息后干什么。
// 凭据沿用 ~/.allbot/allbot.json 的 channels.feishu（appId/appSecret），不另存一份。
//
// 现阶段（2026-12-11）：
// - 收到单聊/群聊消息先分流（feishu-reply-triage.mjs）：问 alldot 自己状态的读账本秒回；
//   短查询（日程/天气/几点/什么 之类）走桥的只回答通道（POST /bridge/reply）一条消息出结果，不建任务；
//   其余在账本建一条任务（走和界面同一套入库）→ 回「好，办完发你。」。
//   直答 170 秒没成/失败（含回执没发出去）就明确说查询没成功、没有可靠结果，不自动建任务。
//   只有直答模型明确回「【要办】…」时才转建任务，避免一句查询失败变成大任务。
//   直答模型回「【要办】…」= 识别出这是要动手办的事（词表漏判的语义兜底）：不回说明文，
//   改走建任务（intent 用用户原话），回执还是「好，办完发你。」一条。
// - 审批卡按钮（card.action.trigger）→ 调桥的 POST /api/approvals/answer 落结论 →
//   把卡片换成「已同意/已拒绝」结果卡。桥 token 每次现读 ~/.allbot/dot/bridge-token，
//   不打印、不缓存（token 会轮换）。幂等由账本保证：已决的单回 already_decided，不重复记账。

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { isTaskHandoff } from "./feishu-reply-triage.mjs";
import { appendHistoryTurn, historyContext } from "./feishu-ws-reply.mjs";
import { createFeishuMessageRunner, FeishuDedupeStore, resolveDedupeFilePath } from "./feishu-dedupe.mjs";
import { FeishuOutbox, resolveOutboxFilePath } from "./feishu-outbox.mjs";
import { createMessageProcessor } from "./feishu-message-pipeline.mjs";
import { acquireInstanceLock, releaseInstanceLock, resolveLockFilePath } from "./feishu-single-instance.mjs";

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

// 单实例：已有实例活着就不挂第二个长连接（12-13 本机同时起过三个，重复处理会重复答）。
// 锁文件里的进程死了或心跳过期就接管；退出时删锁。
const DEDUPE_FILE = resolveDedupeFilePath();
const LOCK_FILE = resolveLockFilePath(undefined, DEDUPE_FILE);
const instanceLock = acquireInstanceLock({ filePath: LOCK_FILE, log });
if (!instanceLock.ok) {
  log("已有实例在跑，本实例退出", instanceLock.reason);
  process.exit(0);
}
setInterval(() => {
  if (!instanceLock.heartbeat()) {
    log("锁已被别的实例接管，本实例退出");
    process.exit(0);
  }
}, 60_000);
process.once("exit", () => releaseInstanceLock(LOCK_FILE, process.pid, log));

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

/**
 * 直答多轮上下文（D13）：只对单聊累积，默认最近 3 轮，DOT_REPLY_HISTORY_TURNS=0 关闭。
 * 只存用户原话与直答正文（不存工具原始输出、不落盘），Map 上限 200 个会话按 LRU 淘汰。
 */
const historyStore = new Map();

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

// 发件箱在去重账同目录；正文会落盘，见 feishu-outbox.mjs 文件头注释。
// 启动时把发件箱里还没补发完的 id 留给去重账（processing 不清），重启后靠发件箱补发，
// 不重跑处理，避免建任务那条路重复建。
const outbox = new FeishuOutbox({ filePath: resolveOutboxFilePath(undefined, DEDUPE_FILE), log });
const dedupe = new FeishuDedupeStore({ filePath: DEDUPE_FILE, log, preserveProcessing: outbox.messageIds() });

const processMessage = createMessageProcessor({
  log,
  reply: (msg, text) => replyText(msg, text),
  onStatus: replyStatus,
  onDirect: directAnswer,
  onTask: createTask,
  opts: { enableCorrectionShortCircuit: process.env.DOT_FEISHU_CORRECTION === "1" },
});

// 事件入口先按 message_id 占位（落盘、重启/重投都挡得住），耗时处理丢后台。
// handler 同步返回，SDK 才能及时回执；回复三次失败进发件箱，补发成功才记 done。
const messageRunner = createFeishuMessageRunner({
  dedupe,
  outbox,
  processMessage,
  log,
  sendOnce: (msg, text) => replyText(msg, text),
});
outbox.start({ sendOnce: (msg, text) => replyText(msg, text), dedupe, log });

const eventDispatcher = new lark.EventDispatcher({}).register({
  "card.action.trigger": async (data) => handleCardAction(data),
  "im.message.receive_v1": (data) => messageRunner.handle(data),
});

/** 直接查账本回「现在有哪些没做完 / 在跑什么」。只读，秒回。 */
async function replyStatus(msg, state) {
  const say = state?.send ?? ((text) => replyText(msg, text));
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
    await say(parts.join("\n——\n"));
  } catch (err) {
    await say(`查状态失败了：${String((err ?? "").toString()).slice(0, 100)}`);
  } finally {
    try {
      db?.close();
    } catch { /* 关不上不影响 */ }
  }
}

/**
 * 直答：问桥的只回答通道（/bridge/reply → 网关 /dot/bridge/v1/reply），一条消息出结果，不建任务。
 * 170 秒没成（超时/失败/回的不是回答/回执没发出去）回 { failed: true }（D12：带上桥给的来源清单），
 * 调用方只发失败说明、不自动建任务。
 * 170 秒覆盖桥侧 150 秒总预算（D1：模型 + 工具都在预算内）+ 20 秒记账回包余量；每次模型调用
 * 按剩余预算传 per-call 超时（首调上限 55 秒），工具侧各自封顶（微信 40s、邮箱 20s、飞书 15s）。
 * via 记 feishu-ws，记账照旧在 reply 通道里。
 * 回的以【要办】开头（isTaskHandoff）= 模型识别出这是要动手办的事（词表漏判的语义兜底）：
 * 回 { fallback: true } 让 dispatchFeishuText 改走建任务（intent 用用户原话），
 * 不把模型的说明文转给用户；回执由建任务发「好，办完发你。」，和普通建任务一条回执保持一致。
 */
/**
 * 直答失败的返回形状（D12）：`{ failed: true }` + 桥失败响应里带的来源清单
 * （failed_sources / attempted_sources / todo_sources）。dispatchFeishuText 认 failed=true
 * 交给 fallbackNotice 点名，仍然不建任务。
 */
function directFailure(value) {
  const out = { failed: true };
  if (value !== null && typeof value === "object") {
    if (Array.isArray(value.failed_sources)) out.failedSources = value.failed_sources;
    if (Array.isArray(value.attempted_sources)) out.attemptedSources = value.attempted_sources;
    if (Array.isArray(value.todo_sources)) out.todoSources = value.todo_sources;
  }
  return out;
}

async function directAnswer(msg, text, state) {
  const say = state?.send ?? ((t) => replyText(msg, t));
  const token = readBridgeToken();
  if (token === null) {
    log("直答失败：桥 token 读不到");
    return directFailure(null);
  }
  let res;
  try {
    const now = new Date();
    const pad = (n) => String(n).padStart(2, "0");
    // 模型没有时钟：告诉它现在几点，「今天/明天」才对得上。
    const nowLine = `现在是 ${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}（本地时间）。`;
    // D13：单聊才带历史（群聊 historyContext 返回空串），最多 3 轮、总长 4000 字。
    const history = historyContext(historyStore, msg.chat_id);
    res = await fetch(`${BRIDGE_BASE}/bridge/reply`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-dot-bridge-token": token },
      body: JSON.stringify({
        // reply 通道允许 2000 字：别沿用建任务那条 500 字截断，只防路由的 2000 上限。
        intent: text.trim().slice(0, 2000),
        via: "feishu-ws",
        context: [nowLine, history].filter((s) => s !== "").join("\n\n"),
      }),
      signal: AbortSignal.timeout(170_000),
    });
  } catch (err) {
    log(`直答请求失败：${err instanceof Error ? err.name : "未知异常"}`);
    return directFailure(null);
  }
  let value = null;
  try {
    value = await res.json();
  } catch {
    log(`直答响应不是 JSON（HTTP ${res.status}）`);
    return directFailure(null);
  }
  const reply = value !== null && typeof value.reply === "string" ? value.reply.trim() : "";
  if (!res.ok || value === null || value.ok !== true || reply === "") {
    log(`直答未成功（HTTP ${res.status}，ok=${value?.ok === true}，正文=${reply === "" ? "空" : "有"}）`);
    // 失败响应里可能带来源清单（D12）：原样带出去，让失败说明点名哪些没查成。
    return directFailure(value);
  }
  // 【要办】协议：这是要办的事，不硬答不回说明文，打回建任务（用户随后收到建任务那条「好，办完发你。」）。
  if (isTaskHandoff(reply)) return { fallback: true };
  // 回执发不出去也算直答没成（否则用户什么都没收到，活还被当成答过了）。
  const sent = await say(reply);
  // 只记发出去了的那一轮：单聊才累积，群聊/失败/关闭历史时 appendHistoryTurn 自己返回 false。
  if (sent) appendHistoryTurn(historyStore, msg.chat_id, msg.chat_type, text, reply);
  return sent;
}

/**
 * 建任务：走和界面/桥同一个账本入口（run-dispatcher dispatch），保证审批、结算、成本账都齐全。
 * 异步 spawn 取代 spawnSync：原来同步调用会占住事件循环最长 30 秒，别的消息的回执也发不出去。
 * 任务建成就只发「好，办完发你。」；回执发失败由 runner 进发件箱补发，
 * 绝不重跑这条处理（重跑会重复建任务）。
 */
async function createTask(msg, text, state) {
  const say = state?.send ?? ((t) => replyText(msg, t));
  const { spawn } = await import("node:child_process");
  const repo = "C:/Users/user/Documents/研究/dot";
  const intent = text.replace(/\s+/g, " ").trim().slice(0, 500);
  const r = await new Promise((resolve) => {
    const child = spawn(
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
      { cwd: repo, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
    );
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (d) => { stdout += d; });
    child.stderr?.on("data", (d) => { stderr += d; });
    const timer = setTimeout(() => child.kill(), 30_000);
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ stdout, stderr: `${stderr}\n${String(err)}` });
    });
    child.on("close", () => {
      clearTimeout(timer);
      resolve({ stdout, stderr });
    });
  });
  const out = `${r.stdout ?? ""}\n${r.stderr ?? ""}`;
  const m = /task_[0-9a-f]+/.exec(out);
  if (m) {
    // 极简回执：不复读意图（「我去办：日程给我」读着怪），任务内容结果卡会带。
    await say("好，办完发你。");
  } else {
    await say(`没建成：${out.slice(0, 140)}`);
  }
}

const ws = new lark.WSClient({ appId: creds.appId, appSecret: creds.appSecret, domain: creds.domain, loggerLevel: "info" });
log("启动长连接", `appId=${creds.appId}`);
await ws.start({ eventDispatcher });
log("长连接已建立，等消息");
