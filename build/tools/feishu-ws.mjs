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

import { readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { isTaskHandoff } from "./feishu-reply-triage.mjs";
import { appendHistoryTurn, historyContext, stripMarkdownForFeishu } from "./feishu-ws-reply.mjs";
import { createFeishuMessageRunner, FeishuDedupeStore, resolveDedupeFilePath } from "./feishu-dedupe.mjs";
import { createMessageProcessor } from "./feishu-message-pipeline.mjs";
import { runDispatch } from "./feishu-dispatch-spawn.mjs";
import {
  buildDispatchArgs,
  findTaskByShort,
  isPrivateCommandAllowed,
  listCancelCandidates,
  parseProfileFromText,
  PRIVATE_ONLY_TEXT,
  readCommandChatIds,
  resolveWorkspaceFromText,
} from "./feishu-task-commands.mjs";
import { shortTaskId } from "../dot-core/src/bridge/push.ts";
import { loadConfig } from "../dot-core/src/config.ts";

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

// 单实例由部署流程保证（先停旧进程再起新进程），脚本里不做文件锁：
// 读-改-写的锁在两个实例同时启动时都会通过，还会被旧心跳/退出删掉，见复审 r2。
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
/** 账本路径跟网关同口径：DOT_CORE_LEDGER 覆盖时飞书这边也查同一份。 */
const LEDGER_PATH = process.env.DOT_CORE_LEDGER || join(homedir(), ".allbot", "dot", "ledger", "dot.db");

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

/** 命令白名单：和桥/网关用同一个 loadConfig；读失败只回落 notify.feishu_app_chat_id 并记日志。 */
const commandChatIds = readCommandChatIds(join(homedir(), ".allbot", "dot", "config.json"), {
  loadConfig,
  readFileSync,
  log,
});
const privateAllowed = (msg) => isPrivateCommandAllowed(msg, commandChatIds);

async function withLedger(fn) {
  const { openLedger } = await import("../dot-core/src/ledger/db.ts");
  const db = openLedger(LEDGER_PATH, {
    readOnly: true,
    createDir: false,
  });
  try {
    return await fn(db);
  } finally {
    try { db.close(); } catch { /* 关不上不影响 */ }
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

const processMessage = createMessageProcessor({
  log,
  reply: (msg, text) => replyText(msg, text),
  onStatus: replyStatus,
  onDirect: directAnswer,
  onTask: createTask,
  onCancel: cancelTaskFromFeishu,
  onCancelAmbiguous: cancelTaskWithoutNumber,
  onTaskStatus: replyTaskStatus,
  onApprovals: resendApprovals,
  // U2 2026-12-15 拍板「都做」后默认开；应急关闭用 DOT_FEISHU_CORRECTION=0。
  opts: { enableCorrectionShortCircuit: process.env.DOT_FEISHU_CORRECTION === "1" ? true : process.env.DOT_FEISHU_CORRECTION === "0" ? false : undefined },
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

/** 直接查账本回「现在有哪些没做完 / 在跑什么」。只读，秒回。 */
async function replyStatus(msg, state) {
  const say = state?.send ?? ((text) => replyText(msg, text));
  const { openLedger } = await import("../dot-core/src/ledger/db.ts");
  const { listTasks } = await import("../dot-core/src/ledger/index.ts");
  let db = null;
  try {
    db = openLedger(LEDGER_PATH, { readOnly: true, createDir: false });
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
    if (state?.failedTexts?.length > 0) return; // 回答三次都发不出去，runner 会释放占位，别再发失败说明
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
  // 飞书文本消息不渲染 Markdown：星号、反引号原样发出去手机上就是一堆符号（2026-12-15 08:12 真机）。
  const plain = stripMarkdownForFeishu(reply);
  // 回执发不出去也算直答没成（否则用户什么都没收到，活还被当成答过了）。
  const sent = await say(plain);
  // 只记发出去了的那一轮：单聊才累积，群聊/失败/关闭历史时 appendHistoryTurn 自己返回 false。
  if (sent) appendHistoryTurn(historyStore, msg.chat_id, msg.chat_type, text, plain);
  return sent;
}

function briefText(value, max = 20) {
  const s = String(value ?? "").replace(/\s+/g, " ").trim();
  return s.length <= max ? s : `${s.slice(0, max)}…`;
}

const STATE_LABEL = { revoked: "已撤销", rejected: "已拒绝", expired: "已过期", cancelled: "已取消" };
const stateLabel = (value) => STATE_LABEL[String(value)] ?? String(value ?? "未知");

/** 取消必须带号：短号定位任务（含子任务），再走桥的 /bridge/tasks/<id>/cancel。 */
async function cancelTaskFromFeishu(msg, text, state, cmd) {
  const say = state?.send ?? ((t) => replyText(msg, t));
  if (!privateAllowed(msg)) { await say(PRIVATE_ONLY_TEXT); return; }
  let found;
  try {
    found = await withLedger((db) => findTaskByShort(db, cmd.shortId));
  } catch {
    await say("账本读不了，稍后再试");
    return;
  }
  if (!found.ok) { await say(found.message); return; }
  const tag = `#${shortTaskId(found.taskId)}${found.isChild ? "（子任务）" : ""}`;
  const r = await bridgeRequest(`/bridge/tasks/${encodeURIComponent(found.taskId)}/cancel`, {
    method: "POST",
    body: { reason: "feishu_cancelled" },
  });
  if (r.status === 200) {
    const children = Number(r.body?.child_count) || 0;
    await say(
      `已叫停 ${tag}（${briefText(found.row.intent)}）。当前这一步跑完就停；子任务 ${children} 个已一并停。`,
    );
    return;
  }
  if (r.status === 409) {
    let st = r.body?.state;
    if (st === undefined) {
      try { st = await withLedger((db) => db.prepare("SELECT state FROM tasks WHERE id = ?").get(found.taskId)?.state); } catch { /* 读不到就按未知 */ }
    }
    await say(`${tag} 已经是 ${stateLabel(st)}，不用取消`);
    return;
  }
  if (r.status === 404) { await say("没这个任务号"); return; }
  await say("没取消成：网关没响应，稍后再试");
}

/** 不带号只列候选，不动账本。候选查询把 parent_id IS NULL 下推到 SQL。 */
async function cancelTaskWithoutNumber(msg, text, state) {
  const say = state?.send ?? ((t) => replyText(msg, t));
  if (!privateAllowed(msg)) { await say(PRIVATE_ONLY_TEXT); return; }
  try {
    const rows = await withLedger((db) =>
      db.prepare(
        "SELECT id, state, intent, parent_id FROM tasks WHERE parent_id IS NULL AND state IN ('queued','running','awaiting_approval','paused') ORDER BY updated_at DESC LIMIT 10",
      ).all(),
    );
    await say(listCancelCandidates(rows));
  } catch {
    await say("账本读不了，稍后再试");
  }
}

/** 查进度直读账本，只渲染目标任务那一张卡。 */
async function replyTaskStatus(msg, text, state, cmd) {
  const say = state?.send ?? ((t) => replyText(msg, t));
  if (!privateAllowed(msg)) { await say(PRIVATE_ONLY_TEXT); return; }
  let found;
  try {
    found = await withLedger((db) => findTaskByShort(db, cmd.shortId));
  } catch {
    await say("账本读不了，稍后再试");
    return;
  }
  if (!found.ok) { await say(found.message); return; }
  try {
    const { readTaskView, renderProgressCard } = await import("../dot-core/src/ledger/task-view.ts");
    const view = await withLedger((db) => readTaskView(db, found.taskId));
    const tag = `#${shortTaskId(found.taskId)}${found.isChild ? "（子任务）" : ""}`;
    const card = renderProgressCard(view);
    await say(`${tag} ${view.stateLabel}\n${card}`);
  } catch (err) {
    if (err?.code === "task_not_found") await say(`没找到 #${cmd.shortId}`);
    else await say("账本读不了，稍后再试");
  }
}

/** 「有什么要批的」：重发请示卡，不改审批状态。 */
async function resendApprovals(msg, text, state) {
  const say = state?.send ?? ((t) => replyText(msg, t));
  if (!privateAllowed(msg)) { await say(PRIVATE_ONLY_TEXT); return; }
  const r = await bridgeRequest("/api/approvals/resend", { method: "POST", body: {} });
  if (r.status === 200) {
    const sent = Number(r.body?.sent) || 0;
    await say(sent > 0 ? `已重发 ${sent} 张请示卡` : "现在没有要批的");
    return;
  }
  if (r.body?.error === "push_not_ready" || r.body?.error === "send_failed") {
    await say("推送没开，发不出来");
    return;
  }
  await say(`没查到待批：${String(r.body?.message ?? `HTTP ${r.status}`).slice(0, 80)}`);
}

/**
 * 建任务：走和界面/桥同一个账本入口（run-dispatcher dispatch），保证审批、结算、成本账都齐全。
 * 异步 spawn 取代 spawnSync：原来同步调用会占住事件循环最长 30 秒，别的消息的回执也发不出去。
 * 任务建成就只发「好，办完发你。」；回执三次发失败只记错误日志并把占位记 done，
 * 也不重跑处理（重跑会重复建任务）。真正的答复是任务完成后的推送。
 * 任务没建成则发「没建成：…」；这条失败说明发不出去就按普通回复处理（释放占位）。
 */
async function createTask(msg, text, state) {
  const say = state?.send ?? ((t) => replyText(msg, t));
  const { spawn } = await import("node:child_process");
  const repo = "C:/Users/user/Documents/研究/dot";
  const intent = text.replace(/\s+/g, " ").trim().slice(0, 500);
  const allowed = privateAllowed(msg);
  const resolved = allowed
    ? resolveWorkspaceFromText(text, {
        realpathSync,
        statSync,
        homeDir: join(homedir(), ".allbot"),
        appDataDir: process.env.APPDATA ?? join(homedir(), "AppData", "Roaming"),
        repoRoot: repo,
      })
    : { found: false };
  if (resolved.found && resolved.ok !== true) { await say(resolved.message); return; }
  const workspace = resolved.found ? resolved.workspace : "C:/Users/user/Documents/练习";
  const profile = allowed ? parseProfileFromText(text) : "balanced";
  const r = await runDispatch({
    execPath: process.execPath,
    args: buildDispatchArgs(intent, workspace, profile),
    cwd: repo,
    spawn,
  });
  if (r.overflow || r.timedOut) log("建任务输出超限或超时", `overflow=${r.overflow} timedOut=${r.timedOut}`);
  const out = `${r.stdout ?? ""}${r.spawnError ? `\n${r.spawnError}` : ""}\n${r.stderr ?? ""}`;
  const m = /task_[0-9a-f]+/.exec(out);
  if (m) {
    if (state) state.taskCreated = true; // 只在真建成后标记：回执丢了记 done，别重跑建任务
    const short = shortTaskId(m[0]);
    const where = resolved.found
      ? `这次在 ${workspace} 干活；`
      : `没指定目录，这次在 ${workspace} 干活；`;
    await say(`好，办完发你（#${short}）。${where}结果回 #${short} 查，要停就回「取消 #${short}」。`);
  } else {
    await say(`没建成：${out.slice(0, 140)}`);
  }
}

const ws = new lark.WSClient({ appId: creds.appId, appSecret: creds.appSecret, domain: creds.domain, loggerLevel: "info" });
log("启动长连接", `appId=${creds.appId}`);
await ws.start({ eventDispatcher });
log("长连接已建立，等消息");
