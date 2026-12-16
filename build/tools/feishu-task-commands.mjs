// 飞书任务命令的纯逻辑：识别命令、短号解析、路径/档位解析、私聊限制。
// 这里不读凭据、不挂长连接、不 import feishu-ws.mjs；文件系统操作由调用方注入。

import { dirname } from "node:path";

const TRAILING_PUNCT = /[。！？!?.,，；;、）)]+$/;
const TRAILING_PARTICLE = /(吗|呢|吧|呀|啊|啦)+$/;
const HEX_SHORT = "[0-9a-f]{6,12}";
const CANCEL_VERBS = "取消|停|停止|停掉|停下|别做了|别跑了|终止|算了";

// 触发器/权限命令（2026-12-15：对标 Muse 的 Settings > Permissions / 主动任务入口）。
const TRIGGER_PAUSE_VERBS = "暂停|停用|关掉|关闭|停掉|停";
const TRIGGER_RESUME_VERBS = "恢复|启用|打开|开启|重新打开|开";
const SERVICE_ALIASES = new Map([
  ["文件", "files"],
  ["files", "files"],
  ["浏览器", "logged_browser"],
  ["browser", "browser"],
  ["已登录浏览器", "logged_browser"],
  ["logged_browser", "logged_browser"],
  ["干净浏览器", "clean_browser"],
  ["clean_browser", "clean_browser"],
  ["桌面", "desktop"],
  ["desktop", "desktop"],
  ["微信", "wechat"],
  ["wechat", "wechat"],
  ["企微", "wecom"],
  ["企业微信", "wecom"],
  ["wecom", "wecom"],
  ["飞书", "feishu"],
  ["feishu", "feishu"],
  ["邮箱", "email"],
  ["邮件", "email"],
  ["email", "email"],
  ["命令", "exec"],
  ["执行", "exec"],
  ["终端", "terminal"],
  ["exec", "exec"],
  ["terminal", "terminal"],
  ["快照", "snapshot"],
  ["snapshot", "snapshot"],
  ["练习", "practice"],
  ["practice", "practice"],
  ["待办", "todo_rules"],
  ["待办口径", "todo_rules"],
  ["todo_rules", "todo_rules"],
]);
// 先匹配长的，避免「读取」被「读」截走。
const PERMISSION_CATEGORY_WORDS = [
  ["读取", "read"],
  ["查看", "read"],
  ["写入", "write"],
  ["修改", "write"],
  ["执行", "exec"],
  ["命令", "exec"],
  ["read", "read"],
  ["write", "write"],
  ["exec", "exec"],
  ["读", "read"],
  ["写", "write"],
];

const DATA_CLASS_ALIASES = new Map([
  ["凭据", "credential"], ["密钥", "credential"], ["credential", "credential"],
  ["浏览器登录态", "browser_session"], ["浏览器", "browser_session"], ["登录态", "browser_session"],
  ["browser_session", "browser_session"],
  ["聊天记录", "chat_db"], ["聊天数据", "chat_db"], ["聊天", "chat_db"], ["chat_db", "chat_db"],
  ["交易账户", "trading_account"], ["股票账户", "trading_account"], ["交易", "trading_account"],
  ["trading_account", "trading_account"],
]);
const DATA_CLASS_CN = "浏览器登录态|浏览器|登录态|聊天记录|聊天数据|聊天|交易账户|股票账户|交易|凭据|密钥";
const DATA_MODE_RE = "允许|放行|禁止|拒绝|关闭|关掉|每次问|询问|问我";
const DATA_MODE_WORDS = new Map([
  ["允许", "allow"], ["放行", "allow"],
  ["禁止", "off"], ["拒绝", "off"], ["关闭", "off"], ["关掉", "off"],
  ["每次问", "ask"], ["询问", "ask"], ["问我", "ask"],
]);

/** 「新建触发器 名称 | 每60分钟 | 任务：...」或「新建触发器 名称 每60分钟 任务：...」 */
function parseTriggerCreate(rawRest) {
  const raw = String(rawRest ?? "").trim();
  if (raw === "") return null;
  const parts = raw.split(/[|｜]/).map((x) => x.trim()).filter((x) => x !== "");
  let name = "";
  let taskTemplate = "";
  let every = null;
  if (parts.length >= 3) {
    name = parts[0];
    every = /每\s*(\d+)\s*(分钟|小时)/.exec(parts[1]);
    taskTemplate = parts.slice(2).join(" ").replace(/^任务(?:内容|描述|模板)?\s*[：:]?\s*/, "").trim();
  } else {
    every = /每\s*(\d+)\s*(分钟|小时)/.exec(raw);
    const taskMatch = /任务(?:内容|描述|模板)?\s*[：:]\s*(.+)$/.exec(raw);
    taskTemplate = taskMatch === null ? "" : taskMatch[1].trim();
    if (every !== null && taskMatch !== null) {
      const cut = Math.min(every.index, taskMatch.index);
      name = raw.slice(0, cut).replace(/^名称\s*[：:]?\s*/, "").replace(/[，,。；;:：\s]+$/u, "").trim();
    }
  }
  if (name === "" || taskTemplate === "" || every === null) return null;
  const rawMinutes = Number(every[1]) * (every[2] === "小时" ? 60 : 1);
  const minutes = Number.isFinite(rawMinutes) ? rawMinutes : 0;
  if (minutes < 10) return null;
  return { kind: "trigger_create", name: name.slice(0, 40), everyMinutes: Math.min(43200, Math.floor(minutes)), taskTemplate: taskTemplate.slice(0, 500) };
}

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

  // ── 设置帮助 / 成本 / 数据开关 ──
  if (/^(帮助|设置帮助|命令帮助|使用帮助|怎么设置|设置命令|有哪些命令|命令列表|设置|你能控制什么)$/.test(t)) {
    return { kind: "help" };
  }
  let cm = /^(?:查|看看|看|查一下)?\s*(?:最近\s*)?(?:(\d+)\s*天)?\s*(?:的)?\s*(?:花了多少(?:\s*(?:钱|token))?|成本|花费|费用|token)(?:\s*token)?$/i.exec(t);
  if (cm === null) cm = /^(?:成本|花费|费用|花费查询)(?:\s*(\d+)\s*天)?$/.exec(t);
  if (cm === null && /^(?:哪个|哪个是|哪个触发器|哪个定时任务).*(?:最贵|最花钱|花得最多|烧钱最多)$/.test(t)) {
    return { kind: "cost", days: 30 };
  }
  if (cm !== null) {
    const days = cm[1] === undefined || cm[1] === "" ? 7 : Math.max(1, Math.min(90, Number(cm[1])));
    return { kind: "cost", days };
  }
  if (/^(数据开关|数据权限|敏感数据|数据分类|数据设置)$/.test(t)) return { kind: "data_classes" };
  let dm = new RegExp(`^(?:把|将)?(${DATA_CLASS_CN})(?:数据|权限|消息)?(?:设为|改成|改为|调成|设成|设置成)?\\s*(${DATA_MODE_RE})$`).exec(t);
  if (dm === null) dm = new RegExp(`^(${DATA_MODE_RE})(${DATA_CLASS_CN})(?:数据|权限|消息)?$`).exec(t);
  if (dm !== null) {
    const a = dm[1];
    const b = dm[2];
    const clsWord = DATA_CLASS_ALIASES.has(a) ? a : b;
    const modeWord = DATA_MODE_WORDS.has(a) ? a : b;
    const cls = DATA_CLASS_ALIASES.get(clsWord);
    const mode = DATA_MODE_WORDS.get(modeWord);
    if (cls !== undefined && mode !== undefined) return { kind: "data_class_set", cls, mode };
  }

  // ── 触发器：列 / 暂停 / 恢复 / 改间隔 / 新建 / 删除 ──
  if (/^(触发器|定时任务|触发器列表|定时任务列表|查看触发器|看看触发器|有哪些触发器|看触发器|我的触发器)$/.test(t)) {
    return { kind: "triggers" };
  }
  let tm = new RegExp(`^(?:${TRIGGER_PAUSE_VERBS})\\s*(?:触发器|定时任务)[\\s:：]*(.*)$`).exec(t);
  if (tm !== null) return { kind: "trigger_pause", target: tm[1].trim().replace(/^#/, "") };
  tm = new RegExp(`^把\\s*(?:触发器|定时任务)[\\s:：]*(.+?)\\s*(?:${TRIGGER_PAUSE_VERBS})$`).exec(t);
  if (tm !== null) return { kind: "trigger_pause", target: tm[1].trim().replace(/^#/, "") };
  tm = new RegExp(`^(?:触发器|定时任务)[\\s:：]*(.+?)\\s*(?:${TRIGGER_PAUSE_VERBS})$`).exec(t);
  if (tm !== null) return { kind: "trigger_pause", target: tm[1].trim().replace(/^#/, "") };
  tm = new RegExp(`^(?:${TRIGGER_RESUME_VERBS})\\s*(?:触发器|定时任务)[\\s:：]*(.*)$`).exec(t);
  if (tm !== null) return { kind: "trigger_resume", target: tm[1].trim().replace(/^#/, "") };
  tm = new RegExp(`^把\\s*(?:触发器|定时任务)[\\s:：]*(.+?)\\s*(?:${TRIGGER_RESUME_VERBS})$`).exec(t);
  if (tm !== null) return { kind: "trigger_resume", target: tm[1].trim().replace(/^#/, "") };
  tm = new RegExp(`^(?:触发器|定时任务)[\\s:：]*(.+?)\\s*(?:${TRIGGER_RESUME_VERBS})$`).exec(t);
  if (tm !== null) return { kind: "trigger_resume", target: tm[1].trim().replace(/^#/, "") };

  // 新建/删除/改间隔：只认明确句式，判不准交回普通消息或设问。
  let tc = /^(?:新建|创建|新增|加一个|加个)\s*(?:触发器|定时任务)\s*[:：]?\s*(.+)$/.exec(t);
  if (tc !== null) {
    const parsed = parseTriggerCreate(tc[1]);
    if (parsed !== null) return parsed;
  }
  let td = /^(?:删除|删掉|删了|去掉|移除)\s*(?:触发器|定时任务)\s*[:：]?\s*(.+)$/.exec(t);
  if (td !== null) return { kind: "trigger_delete", target: td[1].trim().replace(/^#/, "") };
  let tu = /^(?:把|将)?(?:触发器|定时任务)\s+(.+?)\s*(?:改成|改为|调整为|调到|设为|设置成)\s*每\s*(\d+)\s*(分钟|小时)(?:一次)?$/.exec(t);
  if (tu === null) tu = /^(?:修改|改)\s*(?:触发器|定时任务)\s+(.+?)\s*(?:为|成)?\s*每\s*(\d+)\s*(分钟|小时)(?:一次)?$/.exec(t);
  if (tu !== null) {
    const minutes = Number(tu[2]) * (tu[3] === "小时" ? 60 : 1);
    if (Number.isFinite(minutes) && minutes >= 10) {
      return { kind: "trigger_update", target: tu[1].trim().replace(/^#/, ""), everyMinutes: Math.min(43200, Math.floor(minutes)) };
    }
  }

  // ── 权限：总览 / 自动同意档 / 工具读写执行开关 ──
  if (/^(权限|权限设置|我的权限|当前权限|审批设置|审批权限|看权限|看看权限|设置权限)$/.test(t)) {
    return { kind: "permissions" };
  }
  let am = /^(?:把)?自动同意(?:档位|档|上限|审批)?(?:调到|改成|改为|设为|设到|开到|放到|到)?\s*([0-4])\s*档?$/.exec(t);
  if (am !== null) return { kind: "auto_approve_set", tier: Number(am[1]) };
  if (
    /^(?:(?:把)?自动同意(?:档位|档|上限|审批)?(?:关掉|关闭|关了|关|取消|停掉|停用|停)|(?:关掉|关闭|停用|停掉)(?:自动同意)(?:档位|档|上限|审批)?)$/.test(
      t,
    )
  ) {
    return { kind: "auto_approve_set", tier: 0 };
  }
  if (
    /^(?:(?:把)?自动同意(?:档位|档|上限|审批)?(?:打开|开启|开|恢复)|(?:打开|开启|恢复)(?:自动同意)(?:档位|档|上限|审批)?)$/.test(
      t,
    )
  ) {
    return { kind: "auto_approve_help" };
  }
  const permVerb = /^(允许|开启|打开|恢复|禁止|关闭|关掉|停用|禁用)\s*(.+)$/.exec(t);
  if (permVerb !== null) {
    const allowed = ["允许", "开启", "打开", "恢复"].includes(permVerb[1]);
    let rest = permVerb[2].trim().replace(/(?:的)?(?:权限|操作|功能)$/u, "").trim();
    let category = null;
    for (const [word, cat] of PERMISSION_CATEGORY_WORDS) {
      if (rest.endsWith(word)) {
        category = cat;
        rest = rest.slice(0, -word.length).trim();
        break;
      }
    }
    if (category !== null) {
      const service = SERVICE_ALIASES.get(rest.toLowerCase());
      if (service !== undefined) return { kind: "sentinel_set", service, category, allowed };
    }
  }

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
