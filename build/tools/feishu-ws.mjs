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
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { isTaskHandoff } from "./feishu-reply-triage.mjs";
import { stripMarkdownForFeishu } from "./feishu-ws-reply.mjs";
import { createChatHistoryStore } from "./feishu-chat-history.mjs";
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
 * 直答多轮上下文（AC2 2026-12-15）：只对单聊累积，默认最近 12 轮，DOT_REPLY_HISTORY_TURNS=0 关闭。
 * 只存用户原话与直答正文（不存工具原始输出、凭据、token），落盘到
 * ~/.allbot/dot/state/feishu-chat-history.json（DOT_FEISHU_HISTORY_FILE 可覆盖），
 * 重启后同一 chat 能恢复；每会话 4000 字上限、最多 200 个会话按 LRU 淘汰。
 * 启动读盘失败/坏 JSON 当空，写盘失败只记日志不影响回复。
 */
const chatHistory = createChatHistoryStore({ env: process.env, log });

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

// 权限/触发器/记忆/成本/帮助白话命令（2026-12-16）：默认接线，飞书私聊里直接可用；
// 要应急关掉设 DOT_FEISHU_SETTINGS_COMMANDS=0（保留 =1 的旧写法也能强制打开）。
const settingsCommandsEnabled = process.env.DOT_FEISHU_SETTINGS_COMMANDS !== "0";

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
  ...(settingsCommandsEnabled ? { onProfile: updateProfileFromFeishu, onCommand: handleSettingsCommand } : {}),
  // U2 2026-12-15 拍板「都做」后默认开；应急关闭用 DOT_FEISHU_CORRECTION=0。
  opts: {
    enableCorrectionShortCircuit: process.env.DOT_FEISHU_CORRECTION === "1" ? true : process.env.DOT_FEISHU_CORRECTION === "0" ? false : undefined,
    enableSettingsCommands: settingsCommandsEnabled,
  },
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
    if (running.length > 0) parts.push(`正在办 ${running.length} 件：\n${running.map(short).join("\n")}`);
    if (waiting.length > 0) parts.push(`等你点头 ${waiting.length} 件：\n${waiting.map(short).join("\n")}`);
    if (parts.length === 0) parts.push("现在手上没有正在办的事，也没有等你点头的。");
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
    // AC2：单聊才带历史（群聊 historyContext 返回空串），默认最多 12 轮、总长 4000 字。
    const history = chatHistory.context(msg.chat_id);
    res = await fetch(`${BRIDGE_BASE}/bridge/reply`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-dot-bridge-token": token },
      body: JSON.stringify({
        // reply 通道允许 2000 字：别沿用建任务那条 500 字截断，所以必须显式传 max_chars；
        // 不传时 routes 按 REPLY_DEFAULT_MAX_CHARS=500 截断（2026-12-15 真机：向量数据库回答被截断）。
        intent: text.trim().slice(0, 2000),
        max_chars: 2000,
        via: "feishu-ws",
        // 来源消息编号：网关把它透传给直答记忆提炼，记忆条目里存 message_id 做出处（2026-12-16 评估）。
        ...(typeof msg.message_id === "string" && msg.message_id !== "" ? { message_id: msg.message_id } : {}),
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
  // 只记发出去了的那一轮：单聊才累积并落盘，群聊/失败/关闭历史时 append 自己返回 false。
  if (sent) chatHistory.append(msg.chat_id, msg.chat_type, text, plain);
  return sent;
}

/**
 * 飞书里说一句白话改个性化或记住用户信息（2026-12-15）。
 * 个性化走桥 POST /bridge/profile（改的是网关进程里的同一个 PersonalizeStore，下一次直答/工人立即可见）；
 * 「记住…」写 profile 记忆，走桥 POST /bridge/memory。失败只回一句人话，不建任务。
 */
async function updateProfileFromFeishu(msg, text, state, cmd) {
  const say = state?.send ?? ((t) => replyText(msg, t));
  if (!privateAllowed(msg)) { await say(PRIVATE_ONLY_TEXT); return; }
  if (cmd === null || typeof cmd !== "object") { await say("这句我没听明白是在改设置。"); return; }
  if (cmd.kind === "memory_list" || cmd.kind === "memory_forget") {
    const r = await bridgeRequest("/bridge/memory?kinds=profile,user&limit=100");
    if (r.status !== 200 || r.body?.ok !== true) {
      log("读记忆失败", `status=${r.status} error=${String(r.body?.error ?? "")}`);
      await say("记忆读不了，稍后再试。");
      return;
    }
    const list = (Array.isArray(r.body?.memories) ? r.body.memories : []).filter(
      (e) => e && typeof e === "object" && (e.status ?? "active") === "active" && typeof e.id === "string",
    );
    const lineOf = (e, i) => `${i + 1}. ${String(e.content ?? "").replace(/\s+/g, " ").slice(0, 80)}`;
    if (cmd.kind === "memory_list") {
      if (list.length === 0) {
        await say("我还没记下关于你的长期信息。想让我记就说「记住…」或「以后叫我…」。");
        return;
      }
      const shown = list.slice(0, 15).map(lineOf).join("\n");
      const more = list.length > 15 ? `\n…还有 ${list.length - 15} 条` : "";
      await say(`我记着这些关于你的：\n${shown}${more}\n不想留哪条就说「忘掉 内容里的一段」。`);
      return;
    }
    let matches = [];
    if (typeof cmd.index === "number" && Number.isInteger(cmd.index) && cmd.index >= 1) {
      matches = list[cmd.index - 1] === undefined ? [] : [list[cmd.index - 1]];
    } else {
      const query = String(cmd.query ?? "").trim().toLowerCase();
      if (query === "") {
        await say("要忘掉哪条？先回「你记得我什么」看看，再说「忘掉 内容里的一段」。");
        return;
      }
      matches = list.filter((e) => String(e.content ?? "").toLowerCase().includes(query));
    }
    if (matches.length === 0) {
      await say(cmd.query ? `没找到和「${String(cmd.query).slice(0, 30)}」有关的记忆。` : "没找到这条记忆。");
      return;
    }
    if (matches.length > 1) {
      const shown = matches.slice(0, 8).map(lineOf).join("\n");
      await say(`找到 ${matches.length} 条相关的，说得再具体点：\n${shown}`);
      return;
    }
    const target = matches[0];
    const del = await bridgeRequest(`/bridge/memory/${encodeURIComponent(String(target.id))}`, { method: "POST" });
    if (del.status === 200 && del.body?.ok === true) {
      log("忘掉一条记忆", `id=${target.id}`);
      await say(`好，忘掉了这条：${String(target.content ?? "").replace(/\s+/g, " ").slice(0, 60)}`);
      return;
    }
    log("删记忆失败", `status=${del.status} error=${String(del.body?.error ?? "")}`);
    await say("没删掉，稍后再试。");
    return;
  }
  if (cmd.kind === "memory") {
    const r = await bridgeRequest("/bridge/memory", {
      method: "POST",
      body: { kind: "profile", content: cmd.content, source: "feishu" },
    });
    if (r.status === 200 && r.body?.ok === true) {
      log("记住了用户信息", `text=${text.slice(0, 40)}`);
      await say(cmd.notice);
      return;
    }
    log("记住用户信息失败", `status=${r.status} error=${String(r.body?.error ?? "")}`);
    await say("没记上，稍后再跟我说一遍。");
    return;
  }
  const r = await bridgeRequest("/bridge/profile", { method: "POST", body: cmd.patch });
  if (r.status === 200 && r.body?.ok === true) {
    log("改了个性化", `text=${text.slice(0, 40)}`);
    await say(cmd.notice);
    return;
  }
  log("改个性化失败", `status=${r.status} error=${String(r.body?.error ?? "")}`);
  await say("没改成，稍后再试一次。");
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
  const repo = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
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
  const workspace = resolved.found ? resolved.workspace : join(homedir(), "Documents", "练习");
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
    await say("好，我去办，办完在这儿说一声。");
  } else {
    await say(`没建成：${out.slice(0, 140)}`);
  }
}

function everyMinutesText(minutes) {
  if (typeof minutes !== "number" || !Number.isFinite(minutes) || minutes <= 0) return "按条件触发";
  if (minutes % 1440 === 0) return minutes === 1440 ? "每天" : `每 ${minutes / 1440} 天`;
  if (minutes % 60 === 0) return `每 ${minutes / 60} 小时`;
  return `每 ${minutes} 分钟`;
}

const SERVICE_LABEL = {
  files: "文件", browser: "浏览器", logged_browser: "已登录浏览器", clean_browser: "干净浏览器",
  desktop: "桌面", native_desktop: "本机桌面", wechat: "微信", wecom: "企微", feishu: "飞书",
  email: "邮箱", exec: "命令", terminal: "终端", brain: "大脑", snapshot: "快照",
  practice: "练习", dot_recall: "回忆", skillbook: "技能", todo_rules: "待办口径",
};
const CATEGORY_LABEL = { read: "读", write: "写", exec: "执行" };
const DATA_CLASS_LABEL = {
  credential: "凭据",
  browser_session: "浏览器登录态",
  chat_db: "聊天记录",
  trading_account: "交易账户",
};
const DATA_CLASS_MODE = { ask: "每次问我", off: "拒绝", allow: "放行" };
const serviceLabel = (key) => SERVICE_LABEL[key] ?? key;

function formatTokens(n) {
  const v = Number(n) || 0;
  if (v >= 100000000) return `${(v / 100000000).toFixed(2)} 亿`;
  if (v >= 10000) return `${(v / 10000).toFixed(1)} 万`;
  return String(v);
}

const SETTINGS_HELP_TEXT =
  "飞书私聊里可以直接说这些：\n" +
  "· 人设：「你以后叫小刘」「头像换成🦊」「说话简洁点」「以后用英文回复」。\n" +
  "· 记忆：「记住我喜欢喝咖啡」「以后叫我小明」「你记得我什么」「忘掉 喝咖啡」。\n" +
  "· 定时任务：「触发器」看列表；「暂停触发器 每日体检」「恢复触发器 1」；「把触发器 每日体检 改成每 60 分钟」；「新建触发器 名称 | 每60分钟 | 任务：要做什么」；「删掉触发器 名称」。\n" +
  "· 权限：「权限」看总览；「自动同意调到 2」「关掉自动同意」；「禁止微信写权限」「允许浏览器读权限」；「数据开关」。\n" +
  "· 成本：「成本」「最近 7 天花费」。\n" +
  "· 任务：「取消 #短号」「#短号 进度」「有什么要批的」。\n" +
  "查进度和设置这类消息不会建任务。";

function formatCostSummary(body) {
  const list = Array.isArray(body?.by_trigger) ? body.by_trigger : [];
  const total = list.reduce((acc, x) => acc + (Number(x?.tokens) || 0), 0);
  const days = Number(body?.days) || 7;
  const top = list.slice(0, 6).map((x) => {
    const name = String(x?.trigger ?? "未知");
    const failed = Number(x?.failed) || 0;
    const extra = Number(x?.max) > 0 ? `，中位 ${formatTokens(x?.median)}、最高 ${formatTokens(x?.max)}` : "";
    return `· ${name}：${formatTokens(x?.tokens)} token（${Number(x?.tasks) || 0} 单${failed > 0 ? `，失败 ${failed}` : ""}${extra}）`;
  });
  return (
    `最近 ${days} 天共花 ${formatTokens(total)} token（${Number(body?.total_tasks) || 0} 个根任务）。\n` +
    (top.length === 0 ? "这段时间还没有任务花费。" : `按来源：\n${top.join("\n")}`)
  );
}

function formatDataClasses(body) {
  const dc = body?.data_classes && typeof body.data_classes === "object" ? body.data_classes : {};
  const lines = Object.keys(DATA_CLASS_LABEL).map(
    (key) => `· ${DATA_CLASS_LABEL[key]}：${DATA_CLASS_MODE[String(dc[key] ?? "ask")] ?? String(dc[key] ?? "ask")}`,
  );
  return (
    `敏感数据开关：\n${lines.join("\n")}\n` +
    "改法：「把聊天记录设为拒绝」「允许交易账户」「聊天数据改成每次问」。"
  );
}

function formatTriggerList(body) {
  const list = Array.isArray(body?.triggers) ? body.triggers : [];
  if (list.length === 0) return "现在没有配置触发器。";
  const lines = list.slice(0, 15).map((t) => {
    const idx = Number(t.index) || 0;
    const name = String(t.name ?? `触发器 ${idx}`);
    const when = everyMinutesText(t.every_minutes);
    return `${idx}. ${name}（${when}，${t.enabled === true ? "开着" : "已暂停"}）`;
  });
  const more = list.length > 15 ? `\n…还有 ${list.length - 15} 个` : "";
  const on = list.filter((t) => t.enabled === true).length;
  return (
    `现在有 ${list.length} 个触发器，${on} 个开着：\n${lines.join("\n")}${more}\n` +
    "要暂停或恢复就说「暂停触发器 1」或「恢复触发器 名字」；改间隔说「把触发器 名字 改成每 60 分钟」；删掉说「删掉触发器 名字」；新建说「新建触发器 名字 | 每60分钟 | 任务：要做什么」。"
  );
}

function formatPermissions(body) {
  const tier = Number(body?.auto_approve_max_tier) || 0;
  const tierText =
    tier === 0
      ? "关（每件事都要你点头）"
      : `${tier} 档及以下直接办（5 档身份/钱、6 档危险永远问你）`;
  const dc = body?.data_classes && typeof body.data_classes === "object" ? body.data_classes : {};
  const dcLines = Object.keys(DATA_CLASS_LABEL)
    .map((key) => `· ${DATA_CLASS_LABEL[key]}：${DATA_CLASS_MODE[String(dc[key] ?? "ask")] ?? String(dc[key] ?? "ask")}`)
    .join("\n");
  const sentinel = body?.sentinel && typeof body.sentinel === "object" ? body.sentinel : {};
  const groups = { no: [], read: [], write: [], exec: [] };
  for (const [key, perm] of Object.entries(sentinel)) {
    if (!perm || typeof perm !== "object") continue;
    const label = serviceLabel(key);
    if (perm.read === true && perm.write === true) groups.no.push(label);
    else if (perm.read === true) groups.read.push(label);
    else if (perm.write === true) groups.write.push(label);
    else if (perm.exec === true) groups.exec.push(label);
  }
  const sentinelLines = [];
  if (groups.no.length > 0) sentinelLines.push(`· 可读可写：${groups.no.join("、")}`);
  if (groups.read.length > 0) sentinelLines.push(`· 只读：${groups.read.join("、")}`);
  if (groups.write.length > 0) sentinelLines.push(`· 只写：${groups.write.join("、")}`);
  if (groups.exec.length > 0) sentinelLines.push(`· 只可执行：${groups.exec.join("、")}`);
  return (
    `自动同意：${tierText}\n` +
    `敏感数据：\n${dcLines}\n` +
    `工具权限：\n${sentinelLines.join("\n")}\n` +
    "改自动同意：说「自动同意调到 2」或「关掉自动同意」。\n" +
    "改工具权限：说「禁止微信写权限」「允许浏览器读权限」这类话。"
  );
}

/** 触发器与权限设置命令（2026-12-15）：飞书白话查/改，全部经桥写回并留事件。 */
async function handleSettingsCommand(msg, text, state, kind, cmd) {
  const say = state?.send ?? ((t) => replyText(msg, t));
  if (!privateAllowed(msg)) { await say(PRIVATE_ONLY_TEXT); return; }
  if (cmd === null || typeof cmd !== "object") { await say("这句我没听明白。"); return; }

  if (kind === "triggers") {
    const r = await bridgeRequest("/bridge/triggers");
    if (r.status !== 200 || r.body?.ok !== true) {
      log("读触发器失败", `status=${r.status} error=${String(r.body?.error ?? "")}`);
      await say("触发器读不了，稍后再试。");
      return;
    }
    await say(formatTriggerList(r.body));
    return;
  }
  if (kind === "trigger_pause" || kind === "trigger_resume") {
    const wantEnabled = kind === "trigger_resume";
    const target = String(cmd.target ?? "").trim();
    if (target === "") {
      await say(`要${wantEnabled ? "恢复" : "暂停"}哪个触发器？先说「触发器」看列表，再说「${wantEnabled ? "恢复" : "暂停"}触发器 序号或名字」。`);
      return;
    }
    const r = await bridgeRequest(`/bridge/triggers/${encodeURIComponent(target)}/state`, {
      method: "POST",
      body: { enabled: wantEnabled },
    });
    if (r.status === 200 && r.body?.ok === true) {
      const name = String(r.body?.trigger?.name ?? target);
      if (r.body?.changed === false) await say(`${name} 本来就是${wantEnabled ? "开着" : "暂停"}的。`);
      else await say(`${name} 已${wantEnabled ? "恢复" : "暂停"}。`);
      return;
    }
    if (r.status === 404) {
      const names = (Array.isArray(r.body?.triggers) ? r.body.triggers : [])
        .slice(0, 10)
        .map((t) => `${t.index}. ${t.name}`)
        .join("、");
      await say(`没找到触发器「${target}」${names === "" ? "" : `。现有：${names}`}`);
      return;
    }
    if (r.status === 409) {
      const names = (Array.isArray(r.body?.triggers) ? r.body.triggers : [])
        .map((t) => `${t.index}. ${t.name}`)
        .join("、");
      await say(`「${target}」对上了多个触发器：${names}。请说序号或全名。`);
      return;
    }
    log("改触发器失败", `status=${r.status} error=${String(r.body?.error ?? "")}`);
    await say("没改成，稍后再试。");
    return;
  }
  if (kind === "permissions") {
    const r = await bridgeRequest("/bridge/permissions");
    if (r.status !== 200 || r.body?.ok !== true) {
      log("读权限失败", `status=${r.status} error=${String(r.body?.error ?? "")}`);
      await say("权限读不了，稍后再试。");
      return;
    }
    await say(formatPermissions(r.body));
    return;
  }
  if (kind === "auto_approve_help") {
    await say("要开到几档？回「自动同意调到 4」（1~4，数字越大自动办的越多；0 是每件事都问你）。");
    return;
  }
  if (kind === "auto_approve_set") {
    const tier = Number(cmd.tier);
    const r = await bridgeRequest("/bridge/settings", {
      method: "POST",
      body: { auto_approve_max_tier: tier },
    });
    if (r.status === 200 && r.body?.ok === true) {
      await say(
        tier === 0
          ? "好，自动同意已关：以后每件事都要你点头。"
          : `好，自动同意开到 ${tier} 档：${tier} 档及以下直接办，5 档身份/钱和 6 档危险还是会问你。`,
      );
      return;
    }
    log("改自动同意失败", `status=${r.status} error=${String(r.body?.error ?? "")}`);
    await say("没改成，稍后再试。");
    return;
  }
  if (kind === "trigger_update") {
    const target = String(cmd.target ?? "").trim();
    if (target === "") {
      await say("要改哪个触发器？先说「触发器」看列表，再说「把触发器 名字 改成每 60 分钟」。");
      return;
    }
    const r = await bridgeRequest("/bridge/triggers", {
      method: "POST",
      body: { key: target, every_minutes: Number(cmd.everyMinutes) },
    });
    if (r.status === 200 && r.body?.ok === true) {
      await say(`好，${String(r.body?.trigger?.name ?? target)} 改成每 ${everyMinutesText(r.body?.trigger?.every_minutes).replace(/^每 /, "")} 了。`);
      return;
    }
    if (r.status === 404 || r.status === 409) {
      await say(String(r.body?.message ?? "没找到这个触发器。").slice(0, 160));
      return;
    }
    log("改触发器失败", `status=${r.status} error=${String(r.body?.error ?? "")}`);
    await say("没改成，稍后再试。");
    return;
  }
  if (kind === "trigger_create") {
    const r = await bridgeRequest("/bridge/triggers", {
      method: "POST",
      body: {
        name: String(cmd.name ?? "").trim(),
        every_minutes: Number(cmd.everyMinutes),
        task_template: String(cmd.taskTemplate ?? "").trim(),
        enabled: true,
      },
    });
    if ((r.status === 200 || r.status === 201) && r.body?.ok === true) {
      await say(`好，建了触发器「${String(r.body?.trigger?.name ?? cmd.name)}」，每 ${everyMinutesText(r.body?.trigger?.every_minutes).replace(/^每 /, "")} 跑一次。`);
      return;
    }
    if (r.status === 400 && typeof r.body?.message === "string") {
      await say(r.body.message.slice(0, 140));
      return;
    }
    log("建触发器失败", `status=${r.status} error=${String(r.body?.error ?? "")}`);
    await say("没建成，稍后再试。");
    return;
  }
  if (kind === "trigger_delete") {
    const target = String(cmd.target ?? "").trim();
    if (target === "") {
      await say("要删哪个触发器？先说「触发器」看列表，再说「删掉触发器 名字」。");
      return;
    }
    const r = await bridgeRequest(`/bridge/triggers/${encodeURIComponent(target)}`, { method: "DELETE" });
    if (r.status === 200 && r.body?.ok === true) {
      await say(`删了触发器「${String(r.body?.deleted?.name ?? target)}」。`);
      return;
    }
    if ((r.status === 404 || r.status === 409) && typeof r.body?.message === "string") {
      await say(r.body.message.slice(0, 160));
      return;
    }
    log("删触发器失败", `status=${r.status} error=${String(r.body?.error ?? "")}`);
    await say("没删成，稍后再试。");
    return;
  }
  if (kind === "cost") {
    const days = Math.max(1, Math.min(90, Number(cmd.days) || 7));
    const r = await bridgeRequest(`/bridge/cost/summary?days=${days}`);
    if (r.status !== 200 || r.body?.ok !== true) {
      log("查成本失败", `status=${r.status} error=${String(r.body?.error ?? "")}`);
      await say("成本暂时查不了，稍后再试。");
      return;
    }
    await say(formatCostSummary(r.body));
    return;
  }
  if (kind === "help") {
    await say(SETTINGS_HELP_TEXT);
    return;
  }
  if (kind === "data_classes") {
    const r = await bridgeRequest("/bridge/data-classes");
    if (r.status !== 200 || r.body?.ok !== true) {
      log("读数据开关失败", `status=${r.status} error=${String(r.body?.error ?? "")}`);
      await say("数据开关读不了，稍后再试。");
      return;
    }
    await say(formatDataClasses(r.body));
    return;
  }
  if (kind === "data_class_set") {
    const cls = String(cmd.cls ?? "");
    const mode = String(cmd.mode ?? "");
    if (!cls || !mode) {
      await say("没听明白要改哪个数据开关。");
      return;
    }
    const r = await bridgeRequest("/bridge/data-classes", {
      method: "POST",
      body: { data_classes: { [cls]: mode } },
    });
    if (r.status === 200 && r.body?.ok === true) {
      await say(`好，${DATA_CLASS_LABEL[cls] ?? cls}改成「${DATA_CLASS_MODE[mode] ?? mode}」了。`);
      return;
    }
    log("改数据开关失败", `status=${r.status} error=${String(r.body?.error ?? "")}`);
    await say("没改成，稍后再试。");
    return;
  }
  if (kind === "sentinel_set") {
    const service = String(cmd.service ?? "");
    const category = String(cmd.category ?? "");
    if (service === "" || !["read", "write", "exec"].includes(category)) {
      await say("没听明白要改哪个权限。");
      return;
    }
    const r = await bridgeRequest("/bridge/permissions/sentinel", {
      method: "POST",
      body: { service, [category]: cmd.allowed === true },
    });
    if (r.status === 200 && r.body?.ok === true) {
      await say(`好，已${cmd.allowed === true ? "允许" : "禁止"}「${serviceLabel(service)}」${CATEGORY_LABEL[category]}操作。`);
      return;
    }
    if (r.status === 400 && typeof r.body?.message === "string") {
      await say(r.body.message.slice(0, 140));
      return;
    }
    log("改工具权限失败", `status=${r.status} error=${String(r.body?.error ?? "")}`);
    await say("没改成，稍后再试。");
    return;
  }
  await say("这个设置命令我还没学会。");
}

const ws = new lark.WSClient({ appId: creds.appId, appSecret: creds.appSecret, domain: creds.domain, loggerLevel: "info" });
log("启动长连接", `appId=${creds.appId}`);
await ws.start({ eventDispatcher });
log("长连接已建立，等消息");
