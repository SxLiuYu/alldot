/**
 * src/bridge/message-commands.ts —— 大脑里的白话命令解析（从飞书工具侧迁入）。
 *
 * 规则与文案逐字保留自 build/tools/feishu-task-commands.mjs（parseFeishuCommand /
 * normalizeCommandText）与 build/tools/feishu-profile-commands.mjs（parseProfileCommand）；
 * 飞书工具侧现在只 re-export 这里，统一消息入口直接用大脑这一份。
 */

import { toAliasMap } from "../hands/registry.ts";

// ── 任务 / 设置命令（触发器、权限、记忆、人设、成本、数据开关、取消/进度/审批清单） ──

const TRAILING_PUNCT = /[。！？!?.,，；;、）)]+$/;
const TRAILING_PARTICLE = /(吗|呢|吧|呀|啊|啦)+$/;
const HEX_SHORT = "[0-9a-f]{6,12}";
const CANCEL_VERBS = "取消|停|停止|停掉|停下|别做了|别跑了|终止|算了";

const TRIGGER_PAUSE_VERBS = "暂停|停用|关掉|关闭|停掉|停";
const TRIGGER_RESUME_VERBS = "恢复|启用|打开|开启|重新打开|开";
/** 非手工具的别名（手别名由 hands/registry.ts 的 aliases 派生，不在这里手写）。 */
const NON_HAND_SERVICE_ALIASES: Array<[string, string]> = [
  ["browser", "browser"],
  ["终端", "terminal"],
  ["terminal", "terminal"],
  ["快照", "snapshot"],
  ["snapshot", "snapshot"],
];
const SERVICE_ALIASES = new Map<string, string>([...toAliasMap(), ...NON_HAND_SERVICE_ALIASES]);
const PERMISSION_CATEGORY_WORDS: Array<[string, "read" | "write" | "exec"]> = [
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
  ["凭据", "credential"],
  ["密钥", "credential"],
  ["credential", "credential"],
  ["浏览器登录态", "browser_session"],
  ["浏览器", "browser_session"],
  ["登录态", "browser_session"],
  ["browser_session", "browser_session"],
  ["聊天记录", "chat_db"],
  ["聊天数据", "chat_db"],
  ["聊天", "chat_db"],
  ["chat_db", "chat_db"],
  ["交易账户", "trading_account"],
  ["股票账户", "trading_account"],
  ["交易", "trading_account"],
  ["trading_account", "trading_account"],
]);
const DATA_CLASS_CN = "浏览器登录态|浏览器|登录态|聊天记录|聊天数据|聊天|交易账户|股票账户|交易|凭据|密钥";
const DATA_MODE_RE = "允许|放行|禁止|拒绝|关闭|关掉|每次问|询问|问我";
const DATA_MODE_WORDS = new Map([
  ["允许", "allow"],
  ["放行", "allow"],
  ["禁止", "off"],
  ["拒绝", "off"],
  ["关闭", "off"],
  ["关掉", "off"],
  ["每次问", "ask"],
  ["询问", "ask"],
  ["问我", "ask"],
]);

export type FeishuCommand =
  | { kind: "cancel"; shortId: string }
  | { kind: "cancel_ambiguous"; mode: "list" | "usage"; stopAll?: boolean }
  | { kind: "task_status"; shortId: string }
  | { kind: "approvals" }
  | { kind: "help" }
  | { kind: "cost"; days: number }
  | { kind: "data_classes" }
  | { kind: "data_class_set"; cls: string; mode: string }
  | { kind: "triggers" }
  | { kind: "trigger_pause"; target: string }
  | { kind: "trigger_resume"; target: string }
  | { kind: "trigger_create"; name: string; everyMinutes: number; taskTemplate: string }
  | { kind: "trigger_delete"; target: string }
  | { kind: "trigger_update"; target: string; everyMinutes: number }
  | { kind: "permissions" }
  | { kind: "auto_approve_set"; tier: number }
  | { kind: "auto_approve_help" }
  | { kind: "sentinel_set"; service: string; category: "read" | "write" | "exec"; allowed: boolean }
  | LocalTodoCommand;

/** 「新建触发器 名称 | 每60分钟 | 任务：...」或「新建触发器 名称 每60分钟 任务：...」 */
function parseTriggerCreate(
  rawRest: unknown,
): { kind: "trigger_create"; name: string; everyMinutes: number; taskTemplate: string } | null {
  const raw = String(rawRest ?? "").trim();
  if (raw === "") return null;
  const parts = raw
    .split(/[|｜]/)
    .map((x) => x.trim())
    .filter((x) => x !== "");
  let name = "";
  let taskTemplate = "";
  let every: RegExpExecArray | null = null;
  if (parts.length >= 3) {
    name = parts[0] ?? "";
    every = /每\s*(\d+)\s*(分钟|小时)/.exec(parts[1] ?? "");
    taskTemplate = parts
      .slice(2)
      .join(" ")
      .replace(/^任务(?:内容|描述|模板)?\s*[：:]?\s*/, "")
      .trim();
  } else {
    every = /每\s*(\d+)\s*(分钟|小时)/.exec(raw);
    const taskMatch = /任务(?:内容|描述|模板)?\s*[：:]\s*(.+)$/.exec(raw);
    taskTemplate = taskMatch === null ? "" : taskMatch[1]!.trim();
    if (every !== null && taskMatch !== null) {
      const cut = Math.min(every.index, taskMatch.index);
      name = raw
        .slice(0, cut)
        .replace(/^名称\s*[：:]?\s*/, "")
        .replace(/[，,。；;:：\s]+$/u, "")
        .trim();
    }
  }
  if (name === "" || taskTemplate === "" || every === null) return null;
  const rawMinutes = Number(every[1]) * (every[2] === "小时" ? 60 : 1);
  const minutes = Number.isFinite(rawMinutes) ? rawMinutes : 0;
  if (minutes < 10) return null;
  return {
    kind: "trigger_create",
    name: name.slice(0, 40),
    everyMinutes: Math.min(43200, Math.floor(minutes)),
    taskTemplate: taskTemplate.slice(0, 500),
  };
}

/** 命令文字归一：去 @、全角 #、尾部语气词/标点、task_ 前缀、十六进制小写。 */
export function normalizeCommandText(text: unknown): string {
  let t = String(text ?? "")
    .trim()
    .replace(/@_user_\d+/g, "")
    .replace(/＃/g, "#")
    .trim();
  let prev: string;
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
 * 认不出返回 null，交给直答/建任务。
 */
/** 取消类命令的二义/急停判定（拆出来避免把 parseFeishuCommand 的复杂度推高）。 */
function parseCancelAmbiguous(
  t: string,
  cancelStart: boolean,
  hasShort: boolean,
  cancelShape: boolean,
): FeishuCommand | null {
  // 紧急停止：裸「停/停止/急停」或明确全部停的短句直接叫停在跑/在等的任务，不再追问停哪一个。
  if (/^(?:停|停下|停一下|停一停|停止|急停|停掉|别做了|别跑了|都停下|都停|全都停|全部停|停止当前任务|停止正在跑的任务|停止正在执行的任务|停止所有任务|停止全部任务|停掉所有任务|停掉全部任务|取消当前任务|取消正在跑的任务|取消正在执行的任务|取消所有任务|取消全部任务|把当前任务停了|把正在跑的任务停了)$/.test(t)) {
    return { kind: "cancel_ambiguous", mode: "usage", stopAll: true };
  }
  if ((cancelStart && hasShort) || cancelShape) return { kind: "cancel_ambiguous", mode: "usage" };
  return null;
}

export function parseFeishuCommand(text: unknown): FeishuCommand | null {
  const t = normalizeCommandText(text);
  if (t === "") return null;

  const cancel = new RegExp(`^(${CANCEL_VERBS})\\s*(任务)?\\s*#(${HEX_SHORT})$`).exec(t);
  if (cancel !== null) return { kind: "cancel", shortId: cancel[3]! };

  const baCancel = new RegExp(`^把\\s*(任务)?\\s*#(${HEX_SHORT})\\s*(取消|取消掉|停掉|停了|停|终止|别做了|别跑了)$`).exec(t);
  if (baCancel !== null) return { kind: "cancel", shortId: baCancel[2]! };

  const noNumber = new RegExp(`^(${CANCEL_VERBS})\\s*(当前|这个|刚才那个|正在跑的)?任务$`).exec(t);
  if (noNumber !== null) return { kind: "cancel_ambiguous", mode: "list" };

  const cancelStart = new RegExp(`^(${CANCEL_VERBS})`).test(t);
  const cancelShape = new RegExp(`^(${CANCEL_VERBS})\s*(当前|这个|刚才那个|正在跑的)?任务?$`).test(t);
  const hasShort = new RegExp(`#(${HEX_SHORT})`).test(t);
  const ambiguous = parseCancelAmbiguous(t, cancelStart, hasShort, cancelShape);
  if (ambiguous !== null) return ambiguous;

  const status = new RegExp(`^(?:#|任务\\s*)#?(${HEX_SHORT})\\s*(到哪了|进度|怎么样了|好了吗|详情)$`).exec(t);
  if (status !== null) return { kind: "task_status", shortId: status[1]! };

  if (/^(有什么要批的|待批|要批的|审批清单)$/.test(t)) return { kind: "approvals" };

  // ── 设置帮助 / 成本 / 数据开关 ──
  if (/^(帮助|设置帮助|命令帮助|使用帮助|怎么设置|设置命令|有哪些命令|命令列表|设置|你能控制什么)$/.test(t)) {
    return { kind: "help" };
  }
  let cm = /^(?:查|看看|看|查一下)?\s*(?:最近\s*)?(?:(\d+)\s*天)?\s*(?:的)?\s*(?:花了多少(?:\s*(?:钱|token))?|成本|花费|费用|token)(?:\s*token)?$/i.exec(
    t,
  );
  if (cm === null) cm = /^(?:成本|花费|费用|花费查询)(?:\s*(\d+)\s*天)?$/.exec(t);
  if (cm === null && /^(?:哪个|哪个是|哪个触发器|哪个定时任务).*(?:最贵|最花钱|花得最多|烧钱最多)$/.test(t)) {
    return { kind: "cost", days: 30 };
  }
  if (cm !== null) {
    const days = cm[1] === undefined || cm[1] === "" ? 7 : Math.max(1, Math.min(90, Number(cm[1])));
    return { kind: "cost", days };
  }
  if (/^(数据开关|数据权限|敏感数据|数据分类|数据设置)$/.test(t)) return { kind: "data_classes" };
  let dm = new RegExp(`^(?:把|将)?(${DATA_CLASS_CN})(?:数据|权限|消息)?(?:设为|改成|改为|调成|设成|设置成)?\\s*(${DATA_MODE_RE})$`).exec(
    t,
  );
  if (dm === null) dm = new RegExp(`^(${DATA_MODE_RE})(${DATA_CLASS_CN})(?:数据|权限|消息)?$`).exec(t);
  if (dm !== null) {
    const a = dm[1] ?? "";
    const b = dm[2] ?? "";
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
  if (tm !== null) return { kind: "trigger_pause", target: tm[1]!.trim().replace(/^#/, "") };
  tm = new RegExp(`^把\\s*(?:触发器|定时任务)[\\s:：]*(.+?)\\s*(?:${TRIGGER_PAUSE_VERBS})$`).exec(t);
  if (tm !== null) return { kind: "trigger_pause", target: tm[1]!.trim().replace(/^#/, "") };
  tm = new RegExp(`^(?:触发器|定时任务)[\\s:：]*(.+?)\\s*(?:${TRIGGER_PAUSE_VERBS})$`).exec(t);
  if (tm !== null) return { kind: "trigger_pause", target: tm[1]!.trim().replace(/^#/, "") };
  tm = new RegExp(`^(?:${TRIGGER_RESUME_VERBS})\\s*(?:触发器|定时任务)[\\s:：]*(.*)$`).exec(t);
  if (tm !== null) return { kind: "trigger_resume", target: tm[1]!.trim().replace(/^#/, "") };
  tm = new RegExp(`^把\\s*(?:触发器|定时任务)[\\s:：]*(.+?)\\s*(?:${TRIGGER_RESUME_VERBS})$`).exec(t);
  if (tm !== null) return { kind: "trigger_resume", target: tm[1]!.trim().replace(/^#/, "") };
  tm = new RegExp(`^(?:触发器|定时任务)[\\s:：]*(.+?)\\s*(?:${TRIGGER_RESUME_VERBS})$`).exec(t);
  if (tm !== null) return { kind: "trigger_resume", target: tm[1]!.trim().replace(/^#/, "") };

  const tc = /^(?:新建|创建|新增|加一个|加个)\s*(?:触发器|定时任务)\s*[:：]?\s*(.+)$/.exec(t);
  if (tc !== null) {
    const parsed = parseTriggerCreate(tc[1]);
    if (parsed !== null) return parsed;
  }
  const td = /^(?:删除|删掉|删了|去掉|移除)\s*(?:触发器|定时任务)\s*[:：]?\s*(.+)$/.exec(t);
  if (td !== null) return { kind: "trigger_delete", target: td[1]!.trim().replace(/^#/, "") };
  let tu = /^(?:把|将)?(?:触发器|定时任务)\s+(.+?)\s*(?:改成|改为|调整为|调到|设为|设置成)\s*每\s*(\d+)\s*(分钟|小时)(?:一次)?$/.exec(
    t,
  );
  if (tu === null) tu = /^(?:修改|改)\s*(?:触发器|定时任务)\s+(.+?)\s*(?:为|成)?\s*每\s*(\d+)\s*(分钟|小时)(?:一次)?$/.exec(t);
  if (tu !== null) {
    const minutes = Number(tu[2]) * (tu[3] === "小时" ? 60 : 1);
    if (Number.isFinite(minutes) && minutes >= 10) {
      return {
        kind: "trigger_update",
        target: tu[1]!.trim().replace(/^#/, ""),
        everyMinutes: Math.min(43200, Math.floor(minutes)),
      };
    }
  }

  // ── 权限：总览 / 自动同意档 / 工具读写执行开关 ──
  if (/^(权限|权限设置|我的权限|当前权限|审批设置|审批权限|看权限|看看权限|设置权限)$/.test(t)) {
    return { kind: "permissions" };
  }
  const am = /^(?:把)?自动同意(?:档位|档|上限|审批)?(?:调到|改成|改为|设为|设到|开到|放到|到)?\s*([0-4])\s*档?$/.exec(t);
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
    const allowed = ["允许", "开启", "打开", "恢复"].includes(permVerb[1]!);
    let rest = permVerb[2]!.trim().replace(/(?:的)?(?:权限|操作|功能)$/u, "").trim();
    let category: "read" | "write" | "exec" | null = null;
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

// ── 本机待办固定命令（不建任务、不调模型，直接读写本机待办表） ──

export type LocalTodoCommand =
  | { kind: "todo_list" }
  | { kind: "todo_add"; text: string }
  | { kind: "todo_done"; key: string };

/** 「本机待办」「记待办 明天交电费」「完成待办 #1 / 交电费」；认不出返回 null。 */
export function parseLocalTodoCommand(text: unknown): LocalTodoCommand | null {
  const raw = String(text ?? "").trim().replace(/＃/g, "#");
  if (raw === "") return null;
  const t = raw.replace(TRAILING_PUNCT, "").trim();
  const lead = "(?:帮我|请)?";
  if (new RegExp(`^${lead}(?:查看|看看|看|列出)?(?:本机|本地)待办(?:列表|清单)?$`).test(t)) {
    return { kind: "todo_list" };
  }
  const add = new RegExp(
    `^${lead}(?:记|加|添加|新增|写)(?:一个|一条|个|条)?(?:本机|本地)?待办\\s*[:：]?\\s*(.+)$`,
  ).exec(t);
  if (add !== null) return { kind: "todo_add", text: add[1]!.trim() };
  const done = new RegExp(
    `^${lead}(?:完成|做完|勾掉|划掉|关掉|销掉)(?:一个|一条|个|条)?(?:本机|本地)?待办\\s*[:：]?\\s*(.+)$`,
  ).exec(t);
  if (done !== null) return { kind: "todo_done", key: done[1]!.trim() };
  return null;
}

export function parseUnifiedCommand(text: unknown): FeishuCommand | null {
  return parseFeishuCommand(text) ?? parseLocalTodoCommand(text);
}

// ── 人设 / 记忆白话命令 ──

const MAX_CHARS = 40;
const NAME_MAX = 20;
const AVATAR_MAX = 8;

const NAME_BLACKLIST =
  /(起床|开会|吃饭|过去|回来|一声|一下|提醒|帮忙|做|去|睡|等|看|听|说|别|不要|什么|啥|名字|电话|外卖|醒|我|你|他|她)/;

const NAME_CHARS = /^[\p{L}\p{N}_\-·. ]{1,20}$/u;

const STYLE_WORDS = new Map([
  ["友好", "friendly"],
  ["亲切", "friendly"],
  ["友善", "friendly"],
  ["专业", "professional"],
  ["正式", "professional"],
  ["严谨", "professional"],
  ["简洁", "concise"],
  ["简短", "concise"],
  ["精简", "concise"],
  ["精炼", "concise"],
  ["幽默", "humorous"],
  ["风趣", "humorous"],
  ["搞笑", "humorous"],
  ["技术", "technical"],
  ["技术范", "technical"],
]);

const STYLE_LABEL: Record<string, string> = {
  friendly: "友好亲切",
  professional: "专业",
  concise: "简洁",
  humorous: "幽默",
  technical: "技术",
};

const TONE_WORDS = new Map([
  ["直接", 4],
  ["直白", 4],
  ["直爽", 4],
  ["温和", 2],
  ["温柔", 2],
  ["委婉", 2],
  ["客气", 2],
]);

const PROFILE_FACT_RE =
  /^(?:我叫|我的名字|我是|我喜欢|我不喜欢|我偏好|我习惯|我平时|我一般|我通常|我在.{1,20}(?:工作|上班|公司|单位)|我住|我的(?:生日|职业|公司|单位|家乡|口味|邮箱|电话|时区|习惯|偏好))/u;

export type ProfileCommand =
  | {
      kind: "persona";
      patch: Record<string, unknown>;
      notice: string;
    }
  | {
      kind: "memory";
      content: string;
      notice: string;
    }
  | { kind: "memory_list" }
  | { kind: "memory_forget"; index?: number; query?: string };

function parseDeliveryPreference(t: string): ProfileCommand | null {
  if (!/(截图|图片|结果图|文件|附件)/.test(t)) return null;
  if (/[A-Za-z]:[\\/]|\.(?:png|jpe?g|gif|webp|bmp|pdf|docx?|xlsx?|pptx?|zip|txt)\b/i.test(t)) return null;
  if (/把[^，,。]{0,12}的/.test(t)) return null;
  if (/群|(?:发给|传给|送给)(?!我)/.test(t)) return null;
  const hasFeishu = /飞书/.test(t);
  const wantsSelf = /(?:发|传|送)[^，,。]{0,12}给?我/.test(t);
  const cue = /(以后|今后|往后|也|都|可以|用飞书|飞书)/.test(t);
  const followUp =
    /^(?:截图|图片|文件|附件)(?:也是|也一样|也|都)?[，,\s]*(?:(?:以后|今后|都|也|可以|能|直接|用飞书|消息|把|截图|图片|文件|附件)\s*)*(?:发|传|送)(?:给)?(?:截图|图片|文件|附件)?(?:给)?我(?:就行|就好|吧)?$/u.test(
      t,
    );
  const feishuSelf = hasFeishu && wantsSelf && /(?:发|传|送)/.test(t);
  if (!cue || (!followUp && !feishuSelf)) return null;
  const imgs = /(截图|图片|结果图)/.test(t);
  const files = /(文件|附件)/.test(t);
  const what = imgs && files ? "截图、图片和文件" : imgs ? "截图和图片" : "文件";
  return {
    kind: "memory",
    content: `用户希望任务里的${what}直接用飞书发给他，不要只给本地路径`,
    notice: `好，以后${what}直接发飞书给你。`,
  };
}

function cleanName(raw: unknown): string | null {
  const s = String(raw ?? "").trim();
  if (s === "") return null;
  if ([...s].length > NAME_MAX) return null;
  if (!NAME_CHARS.test(s)) return null;
  if (NAME_BLACKLIST.test(s)) return null;
  return s;
}

function cleanAvatar(raw: unknown): string | null {
  const s = String(raw ?? "").trim();
  if (s === "") return null;
  if ([...s].length > AVATAR_MAX) return null;
  return s;
}

function parseMemoryCommand(raw: string): ProfileCommand | null {
  const t = raw.replace(/[。！!～~…\s]+$/u, "").trim();
  if (
    /^(?:你记得我什么|你记得什么|你了解我什么|你知道我什么|我的档案|我的记忆|看看你记得什么|你记得我哪些|你记着我什么|你记住了我什么)[吗呢]?$/.test(
      t,
    )
  ) {
    return { kind: "memory_list" };
  }
  let m = /^(?:忘掉|忘记|删除|删掉|清掉)\s*第?\s*(\d+)\s*(?:条|个)?(?:记忆)?$/u.exec(t);
  if (m !== null) return { kind: "memory_forget", index: Number(m[1]) };
  m = /^(?:忘掉|忘记|别记|不要记|删掉记忆|删除记忆|删掉关于|清掉)\s*[：:，,]?\s*(?:关于)?\s*(.+)$/u.exec(t);
  if (m !== null) {
    const q = m[1]!.trim().replace(/(?:这条|那条|吧|就行|就好|的记忆|记忆|了)+$/u, "").trim();
    if (q !== "" && [...q].length <= 60) return { kind: "memory_forget", query: q };
  }
  return null;
}

/** 解析自然语言设置指令。不是这类话返回 null。 */
export function parseProfileCommand(text: unknown): ProfileCommand | null {
  const raw = String(text ?? "").trim();
  if (raw === "") return null;
  const memoryCmd = parseMemoryCommand(raw);
  if (memoryCmd !== null) return memoryCmd;
  if ([...raw].length > MAX_CHARS) return null;
  const t = raw.replace(/[。！!～~…\s]+$/u, "");

  const delivery = parseDeliveryPreference(t);
  if (delivery !== null) return delivery;

  let m = /^(?:把你的?|你的?)?头像(?:换成|改成|改为|设为|换为)\s*([^\s，,。！!？?]{1,8})$/u.exec(t);
  if (m !== null) {
    const avatar = cleanAvatar(m[1]);
    if (avatar !== null) return { kind: "persona", patch: { avatar }, notice: `好，头像换成 ${avatar} 了。` };
  }

  m = /^(?:(?:以后|今后|往后|从今天起|你|就)\s*)*(?:叫|喊)我\s*([^\s，,。！!？?]{1,20})$/u.exec(t);
  if (m !== null) {
    const name = cleanName(m[1]);
    if (name !== null) {
      return {
        kind: "memory",
        content: `用户希望被称为「${name}」`,
        notice: `好，以后叫你${name}。`,
      };
    }
  }

  m = /^记住[，,：:\s]*(.+)$/u.exec(t);
  if (m !== null) {
    const content = m[1]!.trim();
    const len = [...content].length;
    if (len >= 2 && len <= 200 && PROFILE_FACT_RE.test(content)) {
      return {
        kind: "memory",
        content,
        notice: `好，记住了：${content}${/[。！!？?]$/.test(content) ? "" : "。"}`,
      };
    }
    return null;
  }

  m = /^自定义指令[：:]\s*(.{2,200})$/u.exec(raw);
  if (m !== null) {
    return {
      kind: "persona",
      patch: { customInstructions: m[1]!.trim() },
      notice: "好，记进自定义指令了。",
    };
  }

  m =
    /^(?:以后|今后|往后)?(?:你|你的)?(?:以后|今后|往后)?(?:就)?(?:叫|名字(?:改成|改为|设为|叫))\s*([^\s，,。！!？?]{1,20})$/u.exec(
      t,
    );
  if (m !== null) {
    const name = cleanName(m[1]);
    if (name !== null) return { kind: "persona", patch: { name }, notice: `好，我以后叫${name}。` };
  }

  m = /^(?:以后|今后)?(?:请|都)?(?:用|说|讲)?\s*(英文|英语|中文|汉语)(?:回复|回答|交流|说话)?$/u.exec(t);
  if (m !== null) {
    const en = m[1] === "英文" || m[1] === "英语";
    return {
      kind: "persona",
      patch: { language: en ? "en-US" : "zh-CN" },
      notice: en ? "好，以后用英文回复。" : "好，以后用中文回复。",
    };
  }

  m = /^(?:把)?语气(?:强度)?(?:调到|改成|改为|设为|到)?\s*([1-5])$/u.exec(t);
  if (m !== null) {
    const level = Number(m[1]);
    return {
      kind: "persona",
      patch: { toneIntensity: level },
      notice: `好，语气强度调到 ${level} 了。`,
    };
  }

  m =
    /^(?:以后|今后)?(?:说话|回复|回答|语气)?(?:的)?(?:风格)?(?:换成|改成|改为|设为|用|采用)?\s*(友好|亲切|友善|专业|正式|严谨|简洁|简短|精简|精炼|幽默|风趣|搞笑|技术范?|直接|直白|直爽|温和|温柔|委婉|客气)(?:一点|点|一些|些)?(?:的)?(?:风格|语气)?$/u.exec(
      t,
    );
  if (m !== null) {
    const word = m[1]!;
    const tone = TONE_WORDS.get(word);
    if (tone !== undefined) {
      return {
        kind: "persona",
        patch: { toneIntensity: tone },
        notice: tone >= 4 ? "好，以后说话直接点。" : "好，以后说话温和点。",
      };
    }
    const style = STYLE_WORDS.get(word);
    if (style !== undefined) {
      return {
        kind: "persona",
        patch: { style },
        notice: `好，以后说话${STYLE_LABEL[style]}点。`,
      };
    }
  }

  return null;
}
