// 飞书任务命令的纯逻辑：识别命令、短号解析、路径/档位解析、私聊限制。
// 这里不读凭据、不挂长连接、不 import feishu-ws.mjs；文件系统操作由调用方注入。

import { dirname } from "node:path";

const TRAILING_PUNCT = /[。！？!?.,，；;、）)]+$/;
const TRAILING_PARTICLE = /(吗|呢|吧|呀|啊|啦)+$/;
const HEX_SHORT = "[0-9a-f]{6,12}";
const CANCEL_VERBS = "取消|停|停止|停掉|停下|别做了|别跑了|终止|算了";

/** 命令文字归一：去 @、全角 #、尾部语气词/标点、task_ 前缀、十六进制小写。 */
export function normalizeCommandText(text) {
  let t = String(text ?? "").trim().replace(/@_user_\d+/g, "").replace(/＃/g, "#").trim();
  let prev;
  do {
    prev = t;
    t = t.replace(TRAILING_PUNCT, "").replace(TRAILING_PARTICLE, "").trim();
  } while (t !== prev);
  if (/^task_/i.test(t)) t = `#${t.slice(5)}`;
  return t.toLowerCase();
}

/**
 * 认命令。返回：
 * - { kind:"cancel", shortId }
 * - { kind:"cancel_ambiguous", mode:"list" | "usage" }
 * - { kind:"task_status", shortId }
 * - { kind:"approvals" }
 * 认不出返回 null，交给原分流（只有 task 兜底）。
 */
export function parseFeishuCommand(text) {
  const t = normalizeCommandText(text);
  if (t === "") return null;

  const cancel = new RegExp(`^(${CANCEL_VERBS})\\s*(任务)?\\s*#(${HEX_SHORT})$`).exec(t);
  if (cancel !== null) return { kind: "cancel", shortId: cancel[3] };

  // 「把 #xxxx 取消」「把任务 #xxxx 停掉」：动词在后面的说法，认不出就会建成一条新任务。
  const baCancel = new RegExp(`^把\\s*(任务)?\\s*#(${HEX_SHORT})\\s*(取消|取消掉|停掉|停了|停|终止|别做了|别跑了)$`).exec(t);
  if (baCancel !== null) return { kind: "cancel", shortId: baCancel[2] };

  const noNumber = new RegExp(`^(${CANCEL_VERBS})\\s*(当前|这个|刚才那个|正在跑的)?任务$`).exec(t);
  if (noNumber !== null) return { kind: "cancel_ambiguous", mode: "list" };

  const cancelStart = new RegExp(`^(${CANCEL_VERBS})`).test(t);
  const cancelShape = new RegExp(`^(${CANCEL_VERBS})\\s*(当前|这个|刚才那个|正在跑的)?任务?$`).test(t);
  const hasShort = new RegExp(`#(${HEX_SHORT})`).test(t);
  if ((cancelStart && hasShort) || cancelShape) return { kind: "cancel_ambiguous", mode: "usage" };

  const status = new RegExp(`^(?:#|任务\\s*)#?(${HEX_SHORT})\\s*(到哪了|进度|怎么样了|好了吗|详情)$`).exec(t);
  if (status !== null) return { kind: "task_status", shortId: status[1] };

  if (/^(有什么要批的|待批|要批的|审批清单)$/.test(t)) return { kind: "approvals" };
  return null;
}

function briefIntent(value, max = 20) {
  const s = String(value ?? "").replace(/\s+/g, " ").trim();
  return s.length <= max ? s : `${s.slice(0, max)}…`;
}

/**
 * 按短号查任务。子任务也算：推送里带的是子任务短号，必须能查到并取消。
 * 撞号不猜，列出来（子任务带标记）。
 */
export function findTaskByShort(db, short) {
  const rows = db
    .prepare("SELECT id, state, intent, parent_id FROM tasks WHERE id LIKE ?")
    .all(`task_${String(short ?? "").toLowerCase()}%`) || [];
  const mark = (r) => {
    const child = r.parent_id !== null && r.parent_id !== undefined && String(r.parent_id) !== "";
    return `#${String(r.id).slice(5, 13)} ${String(r.state)}${child ? "（子任务）" : ""} ${briefIntent(r.intent)}`;
  };
  if (rows.length === 0) return { ok: false, message: `没找到 #${short}` };
  if (rows.length > 1) {
    return { ok: false, message: `#${short} 撞号，有这些：\n${rows.map((r) => `· ${mark(r)}`).join("\n")}` };
  }
  const row = rows[0];
  return {
    ok: true,
    taskId: String(row.id),
    row,
    isChild: row.parent_id !== null && row.parent_id !== undefined && String(row.parent_id) !== "",
  };
}

/** 给「不带号的取消」列候选：短号 + 状态 + 意图前 20 字。 */
export function listCancelCandidates(rows) {
  const list = (Array.isArray(rows) ? rows : [])
    .filter((r) => r && r.parent_id === null || r && r.parent_id === undefined || r && r.parent_id === "")
    .filter((r) => ["queued", "running", "awaiting_approval", "paused"].includes(String(r.state)))
    .slice(0, 10)
    .map((r) => `· #${String(r.id).slice(5, 13)} ${String(r.state)} ${briefIntent(r.intent)}`)
    .join("\n");
  return list === "" ? "现在没有能叫停的任务。" : `要停哪一个？回「取消 #短号」：\n${list}`;
}

const QUOTED_PATH_RE = /["“]([^"”]+)["”]/g;
const BARE_PATH_RE = /[A-Za-z]:[\\/][^\s"'“”，。；;、）)]+/;
// 引号里只有「开头就是绝对路径」才当路径：盘符、UNC、/ 或 ~ 开头。
// 句中带斜杠不够（"A/B 测试"、网址都会被误判成路径）。
const PATH_LIKE_RE = /^(?:[A-Za-z]:[\\/]|\\\\|\/|~)/;

function normalizedPath(value) {
  return String(value ?? "").replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

/**
 * 从整句话里提路径。引号优先；否则取 Windows 绝对路径，右边界排除空格与中文标点。
 * realpathSync / statSync 由调用方注入，测试不碰真文件。
 */
export function resolveWorkspaceFromText(text, deps = {}) {
  const quotes = [...text.matchAll(QUOTED_PATH_RE)].map((m) => String(m[1] ?? "").trim());
  const quoted = quotes.find((q) => q !== "" && PATH_LIKE_RE.test(q)) ?? "";
  const raw = quoted !== "" ? quoted : BARE_PATH_RE.exec(text)?.[0] ?? "";
  if (raw === "") return { found: false };

  let real;
  try {
    real = (deps.realpathSync ?? ((p) => p))(raw);
  } catch {
    return { found: true, ok: false, message: `没这个目录：${raw}，任务没建` };
  }
  let st;
  try {
    st = (deps.statSync ?? (() => ({ isDirectory: () => true, isFile: () => false })))(real);
  } catch {
    return { found: true, ok: false, message: `没这个目录：${raw}，任务没建` };
  }
  if (typeof st?.isFile === "function" && st.isFile()) real = dirname(real);

  const p = normalizedPath(real);
  const forbidden = [deps.homeDir, deps.appDataDir, deps.repoRoot]
    .filter((v) => typeof v === "string" && v.trim() !== "")
    .map(normalizedPath);
  if (forbidden.some((f) => p === f || p.startsWith(`${f}/`))) {
    return { found: true, ok: false, message: "这个目录不能当工作区" };
  }
  return { found: true, ok: true, workspace: real };
}

/** 建任务的 argv：始终走数组，不拼 shell 字符串。 */
export function buildDispatchArgs(intent, workspace, profile) {
  return ["build/tools/run-dispatcher.mjs", "dispatch", intent, "--workspace", workspace, "--profile", profile];
}

/** 档位只认显式说法：省钱档 / cheap 档、认真档 / strong 档；零散词不算。 */
export function parseProfileFromText(text) {
  const t = String(text ?? "").toLowerCase();
  if (/省钱档|cheap\s*档/.test(t)) return "cheap";
  if (/认真档|strong\s*档/.test(t)) return "strong";
  return "balanced";
}

/** 读私聊命令白名单：loadConfig 读同一份 dot 配置；失败时只读旧推送目标兜底。 */
export function readCommandChatIds(configPath, deps = {}) {
  try {
    const cfg = deps.loadConfig(configPath, { missingOk: true });
    const ids = Array.isArray(cfg?.feishu?.command_chat_ids)
      ? cfg.feishu.command_chat_ids.filter((v) => typeof v === "string" && v.trim() !== "").map((v) => v.trim())
      : [];
    if (ids.length > 0) return ids;
    const fallback = typeof cfg?.notify?.feishu_app_chat_id === "string" ? cfg.notify.feishu_app_chat_id.trim() : "";
    return fallback === "" ? [] : [fallback];
  } catch (err) {
    deps.log?.("读命令白名单失败，回落 notify.feishu_app_chat_id", String(err).slice(0, 160));
    try {
      const raw = JSON.parse(deps.readFileSync(configPath, "utf8"));
      const fallback = typeof raw?.notify?.feishu_app_chat_id === "string" ? raw.notify.feishu_app_chat_id.trim() : "";
      return fallback === "" ? [] : [fallback];
    } catch {
      return [];
    }
  }
}

export const PRIVATE_ONLY_TEXT = "这个命令只在私聊里用";

/** 命令和消息里的路径只在 p2p + 白名单会话里生效。 */
export function isPrivateCommandAllowed(msg, chatIds) {
  if (msg?.chat_type !== "p2p") return false;
  const id = typeof msg?.chat_id === "string" ? msg.chat_id : "";
  return Array.isArray(chatIds) && chatIds.includes(id);
}
