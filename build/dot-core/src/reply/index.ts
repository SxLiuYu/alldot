/**
 * src/reply/index.ts —— 「只回答、不派活」的只回答通道（brain_reply 的大脑一侧）。
 *
 * 和工人（src/dispatch/local-worker.ts）共用同一个模型池，但语义完全不同：
 *   - 不建任务、不写 tasks / steps / approvals / milestones；不挂工具时只调一次模型、tools 恒空；
 *     挂了只读查询工具（toolRunner）时按「模型要工具 → 回喂结果」最多再走 REPLY_MAX_TOOL_ROUNDS 轮；
 *   - 成功时只写两处账：spend_ledger 一行（task_id=NULL、worker_id='bridge-reply'）
 *     与 events 里的 spend_recorded（recordSpend 内写）+ reply_answered（这里写）；
 *     D12 例外：调过待办工具（query_personal_todo）时，收集器自己写 todo_items 与 todo_* 事件；
 *   - 失败/超时不记账（拿不到 usage），只在 dot-core 日志留一行 warn；
 *   - 永不抛（返回 ReplyOutcome），调用方（bridge/routes.ts）只管按 status 回 HTTP。
 *
 * 超时口径（D1）：模型调用与工具执行共用同一个总墙钟预算（默认 150s），
 * 每次模型调用都传 per-call 超时（首调 55s，之后 min(剩余预算, 75s)），
 * 预算不够（剩余 < 最小段）就**不发起**那一步，最后如实说「预算用尽」。
 *
 * 文案唯一生成器：replyErrorMessage()。routes 的校验错误与模型错误都从这里取字，
 * 别在别处另抄一份。
 */

import { createHash } from "node:crypto";

import { appendEvent, recordSpend, type LedgerDb } from "../ledger/index.ts";
import {
  DEFAULT_MODEL,
  ModelPoolError,
  type ModelComplete,
  type ModelTurn,
  type WorkerMessage,
} from "../dispatch/local-worker.ts";
import {
  HAND_CATALOG,
  clipHands,
  identityInjection,
  listReplyTools,
  type HandCatalogEntry,
} from "../hands/catalog.ts";
import type { PersonaSegments } from "../personalize/index.ts";

/** 工具轮之后模型调用的单次上限（2026-12-15 从 55s 抬到 75s：查完邮箱再组织答案常超过 55s），也是文案里的默认秒数。 */
export const REPLY_TIMEOUT_MS = 75_000;
/**
 * 单条直答的总墙钟预算（模型调用 + 工具执行，D1）：150s。
 * 比客户端 170s（bridge/upstream.ts 的 REPLY_CLIENT_TIMEOUT_MS）小 20s，
 * 留出记账与回包的时间，用户不会再收到「reply 侧成功、客户端已超时」。
 */
export const REPLY_DEADLINE_MS = 150_000;
/** 首调超时上限：保持今天的 55s（不追求「快失败」，真实延迟由模型池决定）。 */
export const REPLY_FIRST_CALL_TIMEOUT_MS = 55_000;
/** 预算够不够发起一次模型调用的最小段。 */
export const REPLY_MIN_CALL_MS = 15_000;
/** 预算够不够执行一个工具的最小段。 */
export const REPLY_MIN_TOOL_MS = 3_000;
/** 留给记账与回包的余量。 */
export const REPLY_RESERVE_MS = 5_000;
/** 回答长度上限：默认 500，允许 40..2000。 */
export const REPLY_DEFAULT_MAX_CHARS = 500;
export const REPLY_MIN_MAX_CHARS = 40;
export const REPLY_MAX_MAX_CHARS = 2000;
/** 上文上限。 */
export const REPLY_MAX_CONTEXT_CHARS = 4000;
/** intent 上限。 */
export const REPLY_MAX_INTENT_CHARS = 2000;
/**
 * 工具轮数上限：每轮一次模型调用 + 一次工具回喂。2026-12-11 第四轮从 2 抬到 3：
 * 挂齐了日历/企微/邮箱/微信/飞书群五路只读查询后，问「企微、邮箱和微信各有什么」
 * 模型可能一路一路串行要工具（能并行要则一轮就够），三轮才够用。
 * 上限本身仍挡「模型反复要工具」把超时预算吃穿（首调最多 55s，工具轮之后每次 complete 最多 REPLY_TIMEOUT_MS=75s）。
 */
export const REPLY_MAX_TOOL_ROUNDS = 3;
/** 单条工具回喂文本上限：电脑/蓝牙/局域网这类列表再长也不能把上下文撑爆（截断后仍保留失败点名判断）。 */
export const REPLY_MAX_TOOL_RESULT_CHARS = 3000;

export interface ReplyInput {
  intent: string;
  context?: string;
  maxChars: number;
  via: string;
  /** 来源消息编号（可选；2026-12-16 评估：透传给记忆提炼做出处）。 */
  messageId?: string;
}

export type ReplyErrorCode =
  | "model_unavailable"
  | "model_failed"
  | "model_invalid"
  | "model_empty"
  | "model_timeout";

/** routes 自己的校验错误码，文案同样出自 replyErrorMessage()。 */
export type ReplyRouteErrorCode = "bad_intent" | "bad_context" | "bad_max_chars" | "bad_via" | "reply_not_wired";

export type ReplyAnyErrorCode = ReplyErrorCode | ReplyRouteErrorCode;

/**
 * 失败分支的来源清单（D12，范围成本 r4 §4 第 2 条把口径写清）：
 * - `failed_sources`：本次请求里**回喂文本被判成失败**的工具（中文名，未知回落原名）；
 * - `attempted_sources`：本次请求**实际调过**的工具（中文名，按调用顺序去重）；
 * - `todo_sources`：本次请求调过待办工具时，收集器最近一次的逐来源状态
 *   （source/status/detail，来源名固定四个：邮箱/微信/企业微信/飞书）。
 * 三个都只在本次请求真的走到对应那一步时出现；没调工具就不带空数组。
 */
export type ReplyOutcome =
  | {
      ok: true;
      reply: string;
      model: string | null;
      usage: { input_tokens: number; output_tokens: number };
      spend_id: string;
      event_seq: number | null;
      elapsed_ms: number;
      truncated: boolean;
    }
  | {
      ok: false;
      error: ReplyErrorCode;
      message: string;
      status: number;
      elapsed_ms: number;
      failed_sources?: string[];
      attempted_sources?: string[];
      todo_sources?: Array<{ source: string; status: string; detail?: string }>;
    };

/** 永不抛。 */
export type ReplyFn = (input: ReplyInput) => Promise<ReplyOutcome>;

/**
 * 文案唯一生成器（C 表逐字）。status 是**模型池实际回的 HTTP**（不是本通道返回的 502）。
 * model_failed 文案里要写模型池的状态码，所以单独用 status 参数传。
 * 第四个参数 `timeoutSec`（D1）只给 model_timeout 用：秒数取「最后一次实际发起调用的超时」，
 * 不传仍回默认秒数（REPLY_TIMEOUT_MS/1000）；`detail` 只在预算用尽这类有话说时拼进括号（模型池自己的 timeout 错误码
 * 不往用户文案里塞原始报错）。
 */
export function replyErrorMessage(
  code: ReplyAnyErrorCode,
  detail?: string,
  status?: number,
  timeoutSec?: number,
): string {
  const withDetail = (prefix: string): string =>
    `${prefix}${detail !== undefined && detail !== "" ? `（${detail}）` : ""}。`;
  switch (code) {
    case "bad_intent":
      return "回答不了：intent 必填，且要是 ≤2000 字的非空字符串。";
    case "bad_context":
      return "回答不了：context 要是 ≤4000 字的字符串。";
    case "bad_max_chars":
      return "回答不了：max_chars 要是 40..2000 的整数。";
    case "bad_via":
      return "回答不了：via 只能是 1..32 位小写字母/数字/下划线/连字符。";
    case "reply_not_wired":
      return "回答不了：dot-core 没接模型，这条通道用不了。";
    case "model_unavailable":
      return withDetail("回答不了：模型池现在连不上") + "这次没记账，等它起来再问。";
    case "model_failed":
      return withDetail(`回答不了：模型池回了 HTTP ${status ?? "?"}`);
    case "model_invalid":
      return "回答不了：模型池回的内容读不懂，再试一次。";
    case "model_empty":
      return "回答不了：模型只思考没出正文，换个问法或稍后再试。";
    case "model_timeout":
      return `回答不了：模型 ${timeoutSec ?? Math.round(REPLY_TIMEOUT_MS / 1000)} 秒没答完${
        detail !== undefined && detail !== "" ? `（${detail}）` : ""
      }。`;
  }
}

/**
 * 直答通道能挂的只读查询工具（名字 → 能查什么）。提示词第 4 条按**实际挂上的**生成，
 * 末尾再按**实际缺的**说一句「查不了」——不把没工具说成权限或故障，也不教用户查后台。
 * 工具定义在 reply/feishu-schedule.ts、wecom-query.ts、email-query.ts、wechat-query.ts、feishu-im.ts；
 * 第六项 query_personal_todo 由 D12 追加（前五项的名字与 can 描述一字不动）。
 */
export const REPLY_QUERY_TOOLS: ReadonlyArray<{ name: string; can: string }> = Object.freeze(
  // 手目录是唯一来源（工单 04）：直答的只读工具清单/顺序/描述从这里派生，不另抄一份。
  // 注意对外形状固定为 {name, can}（既有测试按对象逐字比对），label/actions 留在目录里。
  listReplyTools().map((t) => ({ name: t.name, can: t.can })),
);

/**
 * 工具名 → 中文来源名（失败点名用）。N10：未知名字回落原名，不丢来源；
 * 待办来源名固定四个（邮箱/微信/企业微信/飞书），由 todo-source.ts 自己的中文名表出。
 * 同一份手目录派生（工单 04）。
 */
export const TOOL_SOURCE_LABELS: Readonly<Record<string, string>> = Object.freeze(
  Object.fromEntries(listReplyTools().map((t) => [t.name, t.label])),
);

export function toolSourceLabel(name: string): string {
  return TOOL_SOURCE_LABELS[name] ?? name;
}

/**
 * 工具回喂文本是不是「失败」。各工具的失败都折成固定前缀文本（run 永不抛）：
 * `<中文名>查询失败：…`（邮箱/微信/企微/飞书/日程/待办）、`<中文名>取不到：…`（日程的真实前缀，
 * F3：feishu-schedule.ts 写的是「日程取不到：…」）、`工具执行失败：…`、`没有这个工具：…`，
 * 以及预算用尽时的 `工具没查成：<name>（时间预算用尽）`。
 * 只用来给失败分支点名，不改回喂文本本身。
 */
export function isToolFailureText(text: string): boolean {
  const t = text.trim();
  if (t.startsWith("没有这个工具：") || t.startsWith("工具执行失败：") || t.startsWith("工具没查成：")) return true;
  return /^[^：\n]{1,16}(?:失败|取不到)：/.test(t);
}

/**
 * 按实际挂上的工具生成系统提示词。规矩：不建任务、不知道就说不知道、短答、
 * 数据用挂上的只读工具查（列清各自能查什么）、要动手办的事打回【要办】、
 * 没挂的工具如实说查不了（不说成权限或故障）。
 */
export function buildReplySystemPrompt(
  mountedToolNames: readonly string[],
  persona?: PersonaSegments | null,
  catalog: readonly HandCatalogEntry[] = HAND_CATALOG,
): string {
  // 与工人共用同一份手目录 + 裁剪函数（工单 04）：直答只看到只读工具，写手永远不进。
  const clipped = clipHands("reply", mountedToolNames, catalog);
  const mounted = clipped.mountedReplyTools;
  const missing = clipped.missingReplyTools;
  const rule4 =
    mounted.length === 0
      ? "4) 你现在没有任何查询工具：问数据就如实说查不了，不要编。"
      : `4) 查数据先调挂给你的只读查询工具（只读不写；工具回「…取不到/…失败」就照实说取不到，不要编）：${mounted
          .map((t) => `${t.name}（${t.can}）`)
          .join("；")}。一次问几家就一次把几个工具都调上。工具回「取不到/失败」时要点名是哪一家没查成，不要笼统说没查到。`;
  // 规则 4.1（2026-12-20）：天气必须走专门的 query_weather（query_web 实测会超时/模型不肯调）。
  const hasWeather = mountedToolNames.includes("query_weather");
  const weatherLine = hasWeather
    ? "4.1) 用户问天气、温度、多少度、下雨/下雪/冷不冷，直接调 query_weather（city 传中文城市名，如北京）；不要调 query_web 去搜，也不要当成要办的事建任务。用户没说城市就用上下文里最近提到的城市，没提过就问一句在哪个城市。"
    : "";
  const missingLine =
    `没挂的工具（按实际缺失：${missing.length === 0 ? "无" : missing.map((t) => t.name).join("、")}）` +
    "如实说查不了，不说成权限或故障，也不教用户去查后台配置。";
  // 身份行（与工人共用 identityInjection，工单 04）：有 persona 时把名字合进本通道自己的身份句，
  // 不照抄 personalize 的「你是 X（Y）。」（否则提示词里会出现两句「你是」）。
  // persona 缺省时这一行与改造前逐字一致。
  const identityLines = identityInjection("reply", persona ?? null);
  // 规则 6 分两套文案（D12）：挂了待办工具就只认它给的三态结论；没挂就照旧如实说没接来源。
  const rule6 = mountedToolNames.includes("query_personal_todo")
    ? "6) 个人待办只认 query_personal_todo 给的结论。用户问待办时必须调它，并照它给的口径和措辞转述，不要自己推断『本来没有』或『全部完成』，不要把日程、聊天记录、邮件正文或 Charlie 自己的执行任务当待办。工具说某些来源没查成，就点名说哪些没查成。回复里不要出现判定依据、出处编号、哈希或工具名。"
    : "6) 日程、聊天记录、邮件和 Charlie 自己的执行任务都不是用户个人待办。当前没有接入可靠的个人待办来源；用户问待办时，不能根据日历为空、没查到消息或内部任务状态推断『本来没有』或『全部完成』。直接说『我目前没接你的个人待办来源，没法确认今天是没有、都完成了，还是还有剩余』；查到的日程可以另外说明，但不能把它当待办。";
  return [
    ...identityLines,
    "别人问起身份：用一两句说清自己是谁就够了，不要报功能清单；被问是不是 Charlie 大脑时直接承认是同一个大脑、同一本账，不说「我只是 Charlie」「看不到 Charlie 大脑」「不是我在管」「我只是聊天助手」这类推责的话。",
    "口吻：先说结论，再补一句要紧的；像熟人发微信，自然、不客套、不写公文腔，也别用客服式问句结尾；闲聊就一两句，别列功能清单，别人没要清单时不要主动罗列一串能帮他做什么；回复里不出现任务号、工具名、步骤号、token 这类内部词，平时不主动讲内部架构。",
    "规矩：",
    "1) 你自己不当场动手，也不自己建任务：不派活、不写任务、绝不写任何东西，只用给你的只读查询工具；需要动手的事按第 5 条交回同一个大脑去办。",
    "2) 不知道就说不知道，不要编。",
    "3) 用人话短答，一两句能说清就别长篇。",
    rule4,
    ...(weatherLine === "" ? [] : [weatherLine]),
    "5) 这句话不是查询、是需要动手办的事（操作电脑：开关蓝牙/装软件/改设置/重启服务；执行命令、改东西/发消息/建日程/整理文件等）：不要硬答也不要道歉，整条回复必须最开头就是【要办】，紧跟一句话说明要办什么；不要先解释「我这边看不到」「只能查数据」「得由系统另外建任务」。这都是同一个大脑、同一本账去办，不要说成第三方系统。",
    "5.1) 用户先表达情绪（累、焦虑、烦）再问数据：先用半句接住情绪，再查再答；纯情绪不查数据。",
    missingLine,
    rule6,
  ].join("\n");
}

/** 语音通道（ESP32 的 xiaozhi、桌面 OpenSky、手机 phone）共用同一套说人话口吻。 */
export const VOICE_VIA = new Set(["xiaozhi", "opensky", "phone"]);
export const VOICE_REPLY_HINT =
  "语音对话，你的回复会被朗读：口语短句，最多两句、80 字以内；先给结论，不写列表、编号、Markdown、链接或表情符号；不复述用户问题或规则；不知道就说不知道，不编。只有明确要你动手办事（操作电脑、开关设备、发消息、建日程、整理文件等）才在整条回复最开头写【要办】，紧跟一句要办什么，不要念「好，我去办：」这类交接前缀；解释、聊天、查询都不要带【要办】。工具没查成就直说「没查成」或「没查到」，不要念括号里的报错原文。";
/** 语音通道记忆注入上限（字）：语音只念短句，记忆多了拖慢首字节又不一定念到。 */
export const VOICE_MEMORY_MAX_CHARS = 300;
/** 语音通道上文（近期对话等）总预算（字），非语音仍用 REPLY_MAX_CONTEXT_CHARS。 */
export const VOICE_MAX_CONTEXT_CHARS = 1200;
/** 语音通道读共享近期对话的轮数/字数上限（非语音用 conversation 默认值）。 */
export const VOICE_CONVERSATION_TURNS = 3;
export const VOICE_CONVERSATION_MAX_CHARS = 600;

/**
 * 语音通道专用短提示词（2026-12-20 提速）：只保留核心规矩——身份一句、可用工具名、
 * 天气走 query_weather、资料走 query_web、说人话与【要办】打回；长示例和逐条规矩留给文字通道。
 * 非语音通道仍用 buildReplySystemPrompt，逐字不变。
 */
export function buildVoiceReplySystemPrompt(
  mountedToolNames: readonly string[],
  persona?: PersonaSegments | null,
  catalog: readonly HandCatalogEntry[] = HAND_CATALOG,
): string {
  const clipped = clipHands("reply", mountedToolNames, catalog);
  const mounted = clipped.mountedReplyTools;
  const hasWeather = mountedToolNames.includes("query_weather");
  const hasWeb = mountedToolNames.includes("query_web");
  const identityLines = identityInjection("reply", persona ?? null);
  const toolLine =
    mounted.length === 0
      ? "现在没有查询工具：问数据就如实说查不了，不要编。"
      : `可用的只读查询工具：${mounted.map((t) => t.name).join("、")}；查数据先调对应工具，工具回「取不到/失败」就照实说没查到，不编。`;
  const weatherLine = hasWeather
    ? "天气、温度、多少度、下雨下雪一律调 query_weather（city 传中文城市名；没说城市就按上文最近提到的，没有就问在哪个城市），不要用 query_web 搜天气，也不要当成要办的事。"
    : "";
  const webLine = hasWeb ? "新闻、资料、网页内容调 query_web。" : "";
  return [...identityLines, toolLine, weatherLine, webLine, VOICE_REPLY_HINT].filter((l) => l !== "").join("\n");
}

export function withVoiceReplyHint(systemPrompt: string, via: string): string {
  return VOICE_VIA.has(via) ? `${systemPrompt}\n${VOICE_REPLY_HINT}` : systemPrompt;
}

/** 全部工具挂上时的提示词（测试与没注入 toolRunner 时共用这份文字）。 */
export const REPLY_SYSTEM_PROMPT = buildReplySystemPrompt(REPLY_QUERY_TOOLS.map((t) => t.name));

/**
 * 纯情绪/闲聊识别（2026-12-16）：这类句子不查数据、不调工具，直接用一两句回应。
 * 只要带数据/办事线索就返回 false，仍然把工具交给模型判断，避免把查询误当闲聊。
 */
export const REPLY_DATA_HINT_RE =
  /(日程|日历|会议|安排|待办|todo|要做|没做|完成|邮件|邮箱|微信|企微|企业微信|飞书|消息|群|记录|查|看看|列|汇总|总结|报告|几点|什么时候|有没有|哪些|发我|帮我|提醒|通知|文件|工资|报销|审批|电脑|本机|蓝牙|局域网|网络|进程|磁盘|目录|设备|手机|小智|esp32|pc2|电量|状态|端口|服务|系统|天气|多少度|下雨|下雪|气温|温度|冷不冷|热不热|刮风)/i;
export const REPLY_SMALLTALK_RE =
  /(累(?!计|积)|焦虑|(?<!麻)烦|难受|开心|高兴|难过|郁闷|压力|崩溃|困(?!难|境)|无聊|辛苦|好忙|工作好多|心情|感觉|睡不着|不想上班|想哭|生气|委屈|孤独|迷茫|撑不住|你好|在吗|早上好|早安|晚安|谢谢|你是谁|你叫什么|聊聊|陪我|笑话)/;

export function isSmallTalkNoTools(intent: string): boolean {
  const t = intent.trim();
  if (t === "") return false;
  if (REPLY_DATA_HINT_RE.test(t)) return false;
  return REPLY_SMALLTALK_RE.test(t);
}

/** 出口兜底清洗：去掉工具/内部判定留下的字段、出处编号与哈希，不让它们出现在用户可见回复里。 */
export function sanitizeReplyForUser(raw: string): string {
  let s = raw;
  // 整段「（判定：…；出处 …）」或「（…；出处 wecom:…）」
  s = s.replace(/[（(]判定：(?:[^（）()\n]|[（(][^（）()\n]*[）)])*[）)]/g, "");
  s = s.replace(/[（(][^（）()\n]*(?:(?:[（(][^（）()\n]*[）)])[^（）()\n]*)*[；;]\s*出处\s+(?:[^（）()\n]|[（(][^（）()\n]*[）)])*[）)]/g, "");
  // 没包在括号里的残留
  s = s.replace(/判定：指向我[^；。\n]*[；;]?\s*/g, "");
  s = s.replace(/出处\s+(?:wecom|email|wechat|feishu|schedule|todo):[^\s，。；、）)]+/gi, "");
  s = s.replace(/\b(?:wecom|email|wechat|feishu):[A-Za-z0-9_#/.\-]+/gi, "");
  // 任务号、步骤号、内部工具名也不进用户可见文本
  s = s.replace(/\btask_[0-9a-f]{6,}\b/gi, "");
  s = s.replace(/\b(?:query_[a-z_]+|dot_recall|skillbook)\b/g, "");
  s = s.replace(/步骤\s*\d+/g, "");
  s = s.replace(/\btoken\b/gi, "用量");
  // 清理标签残留与多余空行
  s = s.replace(/[（(]\s*[）)]/g, "");
  s = s.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  return s;
}

function buildMessages(intent: string, context: string | undefined, systemPrompt: string): WorkerMessage[] {
  const user =
    context !== undefined && context.trim() !== ""
      ? `用户问：${intent}\n\n上文：\n${context}`
      : `用户问：${intent}`;
  return [
    { role: "system", content: systemPrompt },
    { role: "user", content: user },
  ];
}

export const REPLY_TASK_HANDOFF_PREFIX = "【要办】";
export const REPLY_TRUNCATE_NOTE = "（内容有点长，先说到这）";
export const REPLY_TRUNCATE_ONLY = "内容有点长，先说到这；请让我分段回答。";

const REPLY_HANDOFF_FALLBACK_WINDOW = 10;
const REPLY_HANDOFF_REJECT_LEAD_RE =
  /(不用|不要|不是|不需要|不能|没法|没有|别|拒绝|比如|例如|引用|提到|写着|说到|规则|协议|最开头|开头|[「」『』“”"'【】])/;
const REPLY_HANDOFF_AFFIRM_LEAD_RE = /^(?:好的|好|好嘞|行|嗯|嗯嗯|明白|收到|可以|没问题|OK|ok)[，,、：:！!。.\s]*$/;

/**
 * 回复是不是【要办】打回：要求最开头；兜底允许 trim 后前 10 个字内出现
 * （「好的，【要办】…」），但跨句、否定、引用/解释语境不算，避免误建任务。
 */
export function isTaskHandoffReply(reply: string): boolean {
  const text = reply.trim();
  if (text.startsWith(REPLY_TASK_HANDOFF_PREFIX)) return true;
  const index = text.indexOf(REPLY_TASK_HANDOFF_PREFIX);
  if (index <= 0 || index > REPLY_HANDOFF_FALLBACK_WINDOW) return false;
  const before = text.slice(0, index);
  if (REPLY_HANDOFF_REJECT_LEAD_RE.test(before)) return false;
  // 跨句只在整句就是简短肯定（「好的！【要办】…」）时认；别的句子不认，避免引用误判。
  if (/[。！？!?\n]/.test(before) && !REPLY_HANDOFF_AFFIRM_LEAD_RE.test(before)) return false;
  return true;
}

// ── 语音出口清洗（xiaozhi / opensky）──

export const VOICE_REPLY_MAX_CHARS = 80;
/** 语音直答单次模型调用的输出上限：语音回复最多 80 字（约 120 token）；512 留足工具调用/收尾余量，仍能挡住长篇。 */
export const VOICE_REPLY_MAX_TOKENS = 512;
export const VOICE_TRUNCATE_TAIL = "先说到这。";
/** 纯交接句（只有「我去办：」没有内容）在语音里给的短确认。 */
export const VOICE_HANDOFF_CONFIRM = "好的，我去安排。";

// 交接前缀：可选的肯定语 + 可选主语/方式 + 动作 + 冒号（「好，我去办：」「好的，我安排：」
// 「交给我办：」「我这就去办：」）。只认带冒号的回执式前缀，避免误伤「我去看看屏幕」这类正常句。
const VOICE_HANDOFF_ACK = "(?:好的?|好嘞|行|嗯+|明白|收到|可以|没问题|OK|ok)";
const VOICE_HANDOFF_SUBJ = "(?:交给我|我来|我这就|我马上|我立刻|我现在|我)?";
const VOICE_HANDOFF_MANNER = "(?:去|来|帮你|替你|给你)?";
const VOICE_HANDOFF_VERB = "(?:办|安排|处理|搞定|弄|做|看一下|看看)";
const VOICE_HANDOFF_PREFIX_RE = new RegExp(
  `^(?:${VOICE_HANDOFF_ACK}[，,、！!。.\\s]*)?${VOICE_HANDOFF_SUBJ}${VOICE_HANDOFF_MANNER}${VOICE_HANDOFF_VERB}[：:]\\s*`,
  "u",
);
// 整条就是一句纯交接（「好的，我去安排。」「我去办。」），没有内容可念。
const VOICE_HANDOFF_ONLY_RE = new RegExp(
  `^(?:${VOICE_HANDOFF_ACK}[，,、！!。.\\s]*)?${VOICE_HANDOFF_SUBJ}${VOICE_HANDOFF_MANNER}${VOICE_HANDOFF_VERB}(?:一下|了)?[。！!.：:\\s]*$`,
  "u",
);
const VOICE_ACK_ONLY_RE = new RegExp(`^(?:${VOICE_HANDOFF_ACK}[，,、！!。.\\s]*)+$`, "u");
const VOICE_HANDOFF_TAG_RE = /^(?:【要办】\s*)+/u;

function stripVoiceHandoffPrefix(text: string): string {
  let s = text.trim();
  if (s === "") return s;
  const pure = VOICE_HANDOFF_ONLY_RE.test(s);
  let stripped = false;
  for (let i = 0; i < 3; i += 1) {
    const next = s.replace(VOICE_HANDOFF_TAG_RE, "").replace(VOICE_HANDOFF_PREFIX_RE, "");
    if (next === s) break;
    s = next.trim();
    stripped = true;
  }
  if (stripped && (s === "" || VOICE_ACK_ONLY_RE.test(s))) return VOICE_HANDOFF_CONFIRM;
  if (pure) return VOICE_HANDOFF_CONFIRM;
  return s === "" ? VOICE_HANDOFF_CONFIRM : s;
}

const VOICE_EMOJI_RE = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{200D}\u{20E3}]/gu;
const VOICE_FAILURE_BRACKET_RE =
  /[（(][^（）()\n]{0,80}?(?:失败|取不到|没查成|没查到|错误|异常|超时|查不了)[^（）()\n]{0,80}?[）)]/g;

/** 语音超长：在句号/问号等句末截断，补一句口语收尾；没句末就退到逗号，避免切半句。 */
export function truncateVoiceReply(text: string, maxChars: number = VOICE_REPLY_MAX_CHARS): string {
  if (text.length <= maxChars) return text;
  const tail = VOICE_TRUNCATE_TAIL;
  const budget = Math.max(1, maxChars - tail.length);
  const head = text.slice(0, budget);
  let cut = -1;
  for (let i = head.length - 1; i >= 0; i -= 1) {
    const ch = head[i];
    if (ch === "。" || ch === "！" || ch === "？" || ch === "!" || ch === "?") {
      let end = i + 1;
      while (end < head.length && /[”’」』）)】]/.test(head[end] ?? "")) end += 1;
      cut = end;
      break;
    }
  }
  if (cut <= 0) {
    for (let i = head.length - 1; i >= 0; i -= 1) {
      if ("，、；,;".includes(head[i] ?? "")) {
        cut = i;
        break;
      }
    }
  }
  let base: string;
  if (cut > 0) {
    base = text.slice(0, cut).replace(/[\s，,、；;]+$/u, "");
  } else {
    base = head.replace(/[\s，,、；;]+$/u, "");
    if (base.length > 0 && isLowSurrogate(base.charCodeAt(base.length - 1))) base = base.slice(0, -1);
  }
  if (base === "") return tail;
  return `${base}${tail}`;
}

/**
 * 语音出口清洗：去表情符号；把「（查询失败：…）」这类括号报错原文换成「没查到」或删掉
 * （旁边已说没查到就不重复）；去掉模型/回执带出来的任务交接前缀（「好，我去办：」「【要办】」
 * 等），有实质内容就只留内容，纯交接句给一句自然短确认；合并空白；超 180 字按句界截断。
 * 非语音通道不走这个函数。
 */
export function cleanVoiceReply(raw: string): string {
  let text = raw.replace(VOICE_EMOJI_RE, "");
  text = text.replace(VOICE_FAILURE_BRACKET_RE, (match: string, offset: number, whole: string) => {
    const before = whole.slice(Math.max(0, offset - 12), offset);
    const after = whole.slice(offset + match.length, offset + match.length + 8);
    return /没查[到成]|查不到|查不了/.test(before + after) ? "" : "没查到";
  });
  text = text.replace(/[（(]\s*[）)]/g, "").replace(/\s+/g, " ").trim();
  text = stripVoiceHandoffPrefix(text);
  return truncateVoiceReply(text, VOICE_REPLY_MAX_CHARS);
}

const REPLY_CLOSERS = new Set([")", "]", "}", "\"", "'", "」", "』", "”", "’", "】"]);
const WEAK_REJECT_END = /[，、；：,;:（(「『“[\-—]$/;

function strongEndAt(text: string, i: number): number {
  const ch = text[i];
  if (ch === "。" || ch === "！" || ch === "？") return i + 1;
  if (ch === "…") return i > 0 && text[i - 1] === "…" ? i + 1 : -1;
  if (ch === "." || ch === "!" || ch === "?") {
    const prev = i > 0 ? text[i - 1] : "";
    if (prev === "" || /\d/.test(prev) || /\s/.test(prev)) return -1;
    const next = i + 1 < text.length ? text[i + 1] : "";
    if (next === "" || /\s/.test(next) || REPLY_CLOSERS.has(next)) return i + 1;
  }
  return -1;
}

/** 从上限往前找最近的完整句末；只落在标点之后，不切开句子。 */
function lastStrongBoundary(text: string, budget: number): number {
  for (let i = budget - 1; i >= 0; i -= 1) {
    const end = strongEndAt(text, i);
    if (end <= 0 || end > budget) continue;
    let cut = end;
    while (cut < budget && REPLY_CLOSERS.has(text[cut])) cut += 1;
    return cut;
  }
  return -1;
}

/** 换行弱边界：整行是语义单元才算，半行（逗号/冒号/开括号结尾）不算。 */
function lastWeakBoundary(text: string, budget: number): number {
  for (let i = budget - 1; i >= 0; i -= 1) {
    if (text[i] !== "\n") continue;
    const start = text.lastIndexOf("\n", i - 1) + 1;
    const line = text.slice(start, i).replace(/\s+$/, "");
    if (line === "" || !WEAK_REJECT_END.test(line)) return i + 1;
  }
  return -1;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

/**
 * 超长时按句子边界截断，并补一句完整说明；上限内不截断。
 * onlyText 给「只发完整说明」时用，附录路径传 REPLY_TRUNCATE_NOTE（无问答口吻）。
 */
export function truncateReplyText(
  text: string,
  maxChars: number,
  onlyText: string = REPLY_TRUNCATE_ONLY,
): { text: string; truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false };
  const prefix = text.startsWith(REPLY_TASK_HANDOFF_PREFIX) ? REPLY_TASK_HANDOFF_PREFIX : "";
  const only = prefix + onlyText;
  if (maxChars < only.length) return { text: "", truncated: true };
  const budget = maxChars - REPLY_TRUNCATE_NOTE.length;
  const strong = lastStrongBoundary(text, budget);
  const weak = lastWeakBoundary(text, budget);
  let cut = -1;
  if (strong >= 0 && (weak < 0 || strong >= weak || strong >= Math.floor(budget * 0.6))) cut = strong;
  else if (weak >= 0) cut = weak;
  else if (strong >= 0) cut = strong;
  if (cut >= 0) {
    // 切点不能落在 UTF-16 代理对中间。
    if (cut > 0 && cut < text.length && isLowSurrogate(text.charCodeAt(cut)) && isHighSurrogate(text.charCodeAt(cut - 1))) cut -= 1;
    const head = text.slice(0, cut).replace(/\s+$/, "");
    const crossedPrefix = prefix === "" ? head.length > 0 : head.length > prefix.length && head.startsWith(prefix);
    if (head !== "" && crossedPrefix) return { text: head + REPLY_TRUNCATE_NOTE, truncated: true };
  }
  return { text: only, truncated: true };
}

function cleanReply(raw: string, maxChars: number): { text: string; truncated: boolean } {
  const text = sanitizeReplyForUser(raw);
  if (text.length === 0) return { text: "", truncated: false };
  return truncateReplyText(text, maxChars);
}

interface Classified {
  code: ReplyErrorCode;
  /** 本通道返回的 HTTP 状态。 */
  status: number;
  /** model_failed 文案里的模型池状态码。 */
  messageStatus?: number;
  detail: string;
}

function classify(err: unknown): Classified {
  if (err instanceof ModelPoolError) {
    switch (err.kind) {
      case "config":
      case "unreachable":
        return { code: "model_unavailable", status: 503, detail: err.message };
      case "http": {
        const prefix = `模型池回了 ${err.status}：`;
        const detail = err.message.startsWith(prefix) ? err.message.slice(prefix.length) : err.message;
        return {
          code: "model_failed",
          status: 502,
          detail,
          ...(err.status === null ? {} : { messageStatus: err.status }),
        };
      }
      case "invalid":
        return { code: "model_invalid", status: 502, detail: err.message };
      case "timeout":
        return { code: "model_timeout", status: 504, detail: err.message };
    }
  }
  // 不是模型池的错，也按「模型调用失败」归，不编新码。
  return { code: "model_failed", status: 502, detail: err instanceof Error ? err.message : String(err) };
}

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/**
 * 待办收集结果的「最小视图」：reply 只关心逐来源状态（给 todo_sources 与护栏点名句用）。
 * 完整结构（条目、三态、回答）在 reply/todo-source.ts；这里用结构类型，不反向 import
 * （避免 index.ts ↔ todo-source.ts 的运行时循环）。
 */
export interface TodoCollectionView {
  sources: Array<{ source: string; status: string; detail?: string }>;
  /** 收集器的三态结论原文（F1/F2 系统级保底：非 ok 且模型声称全清时用它替换）。 */
  answer?: string;
  state?: "remaining" | "all_done" | "none" | "unknown";
}

/**
 * 四个来源结构化取数的统一返回（D12）：成功给条目数组；失败只有三种——
 * `not_configured`（没接这个来源：凭据不在/开关关/库不在）、`failed`（查询报错）、
 * `unparsed`（查到了内容但结构认不出，按「查到了但没认出条目」如实说，不冒充「没有」）。
 * `timeout` 由收集器在等这个结果时补。成功时可以带一句 `detail` 说明数据的情况
 * （企微快照滞后时用：滞后不是失败，但回答里要说出来）；`partial` 表示来源查到了但
 * 只读到一部分（微信部分会话没读成），按新增来源状态如实说，不冒充「没查成」。
 */
export type SourceFetch<T> =
  | { ok: true; items: T[]; detail?: string; partial?: boolean }
  | { ok: false; status: "not_configured" | "failed" | "unparsed"; detail?: string };

/**
 * 只读查询工具（reply 通道挂的日历查询等）。
 * tools 原样进模型请求；run 永不抛——失败折成「日程取不到：…」这类文本回喂，让模型照实说。
 * 只准挂读工具：这通道的契约是「只回答」，写动作一律不给（系统提示词也这么写）。
 * `run` 的第三个参数 `token`（可选，CODE-01/L6）：本次工具调用的唯一标识（含请求前缀 +
 * tool_call_id）。实现方（待办工具）按它保存本次结构化结果，reply 用同一 token 读取，
 * 两个并发直答互不覆盖。旧实现忽略第三个参数即可。
 * `collectionFor(token)`（可选，待办工具专用）：按 token 取本次收集的结构化结果。
 * `lastCollection` 只留给诊断/既有测试，reply 不再读它（不跨请求串状态）。
 */
export interface ReplyToolRunner {
  /** OpenAI function 工具定义，原样传给 deps.complete。 */
  tools: unknown[];
  /** 执行一次工具调用，返回回喂给模型的文本。 */
  run(name: string, argumentsJson: string, token?: string): Promise<string>;
  /** 可选：按本次工具调用的 token 取结构化结果（待办工具专用，CODE-01/L6）。 */
  collectionFor?(token: string): TodoCollectionView | null;
  /** 可选：最近一次结构化结果（诊断/既有测试用；reply 不读）。 */
  lastCollection?(): TodoCollectionView | null;
}

/** 从工具定义里取 function.name（提示词按名字生成、聚合按名字分发）。 */
function toolNamesOf(tools: readonly unknown[]): string[] {
  const names: string[] = [];
  for (const t of tools) {
    const fn = (t as { function?: { name?: unknown } } | null)?.function;
    if (fn !== undefined && typeof fn.name === "string" && fn.name !== "") names.push(fn.name);
  }
  return names;
}

/**
 * 聚合多个只读查询工具成一个 ReplyToolRunner：tools 数组拼接、run 按工具名分发给
 * 拥有该工具的 runner。谁没挂上（undefined/null）就不参与；一个都没有返回 undefined
 * （createReplyService 就当没挂工具，tools 恒空）。永不抛：子 runner 抽风也折成文本。
 */
export function mergeReplyToolRunners(
  runners: ReadonlyArray<ReplyToolRunner | undefined | null>,
): ReplyToolRunner | undefined {
  const list = runners.filter((r): r is ReplyToolRunner => r !== undefined && r !== null);
  if (list.length === 0) return undefined;
  const byName = new Map<string, ReplyToolRunner>();
  const tools: unknown[] = [];
  for (const r of list) {
    tools.push(...r.tools);
    for (const name of toolNamesOf(r.tools)) {
      if (!byName.has(name)) byName.set(name, r);
    }
  }
  // 待办工具是唯一带结构化读数的子 runner：把它的 collectionFor 透出来（别的子 runner 没有）。
  const withCollection = list.find((r) => typeof r.collectionFor === "function");
  const withLast = list.find((r) => typeof r.lastCollection === "function");
  return {
    tools,
    async run(name: string, argumentsJson: string, token?: string): Promise<string> {
      const owner = byName.get(name);
      if (owner === undefined) return `没有这个工具：${name}`;
      try {
        return await owner.run(name, argumentsJson, token);
      } catch (err) {
        return `工具执行失败：${err instanceof Error ? err.message : String(err)}`;
      }
    },
    ...(withCollection === undefined
      ? {}
      : { collectionFor: (token: string): TodoCollectionView | null => withCollection.collectionFor?.(token) ?? null }),
    ...(withLast === undefined
      ? {}
      : { lastCollection: (): TodoCollectionView | null => withLast.lastCollection?.() ?? null }),
  };
}

export interface ReplyServiceDeps {
  db: LedgerDb;
  complete: ModelComplete;
  model?: string;
  maxTokens?: number;
  /** 语音通道（xiaozhi/opensky）单次模型调用的输出上限，默认 VOICE_REPLY_MAX_TOKENS。 */
  voiceMaxTokens?: number;
  /** 单条直答总墙钟预算（模型 + 工具），默认 REPLY_DEADLINE_MS；生产值来自 config.reply.deadline_ms。 */
  deadlineMs?: number;
  /** 首调超时上限，默认 REPLY_FIRST_CALL_TIMEOUT_MS；生产值来自 config.reply.first_call_timeout_ms。 */
  firstCallTimeoutMs?: number;
  /** 预算够不够发起一次模型调用的最小段（测试可调）。 */
  minCallMs?: number;
  /** 预算够不够执行一个工具的最小段（测试可调）。 */
  minToolMs?: number;
  /** 留给记账与回包的余量（测试可调）。 */
  reserveMs?: number;
  /** 只读查询工具；不传时 tools 恒空数组、只调一次模型（原行为）。 */
  toolRunner?: ReplyToolRunner;
  /** 工具轮数上限，默认 REPLY_MAX_TOOL_ROUNDS。 */
  maxToolRounds?: number;
  /**
   * 个性化（名字/风格/语气）。每次请求现取：改完 profile.json 下一次直答就生效
   * （不在这里构造时固化，否则要重启）。不传 = 提示词与改造前逐字一致。
   */
  personaProvider?: () => PersonaSegments | null;
  /**
   * 待办护栏（D12）。入参是**本次请求**的收集结果（只在本请求调过待办工具时非 null，
   * F4：不拿「收集器最近一次结果」做跨请求状态）；返回点名句或 null。
   * 注意：F2 收口后护栏不再按模型措辞触发（改为按收集器 state 决策：remaining 一律用清单、
   * unknown 有非 ok 时用收集器答案、all_done/none 全 ok 时保留模型正文），
   * 本字段当前不被服务读取，保留给既有调用方与测试（10-复核 2-4）；删除属单独的接口清理。
   */
  todoCaveat?: (collection: TodoCollectionView | null) => string | null;
  /**
   * 记忆注入（D9）：每次请求现取（`getMemoryStore().reloadIfStale()` + 只取 profile/user 两段）。
   * 返回值拼在系统提示词末尾，与 context 共用 REPLY_MAX_CONTEXT_CHARS 预算（注入优先）。
   * 不传 = 提示词与改造前逐字一致。
   */
  memoryProvider?: (intent: string) => string;
  /**
   * 直答成功后异步提炼记忆（D9）。显式注入：不传就不提炼（既有测试不会多出模型调用）。
   * 类型是 `void | Promise<void>`（N6）：实现方可以同步返回，调用方先 Promise.resolve 再 .catch。
   */
  extract?: (input: { userText: string; replyText: string; via: string; messageId?: string }) => void | Promise<void>;
  now?: () => Date;
  logger?: (level: "info" | "warn" | "error", message: string) => void;
}

/**
 * 识别模型肯定式全清措辞的辅助正则，供测试与诊断用，不是事实清单的裁决器。
 * 待办护栏按结构化 state 决策后不再用它裁决正文（K8-1：它会把含「都完成了」否定引用的
 * 权威文案也命中，留着当裁决器会把 K2 的完成数白修掉）。
 */
export const CLAIMS_ALL_CLEAR_RE =
  /(全部完成|都完成了|都做完了|没有待办|没有要办的事|没有你的待办|(?:没有|暂无|无)[^，。；！？\n]{0,8}待办|(?:所有|全部)[^，。；！？\n]{0,6}待办[^，。；！？\n]{0,6}(?:已完成|完成|做完))/;

/**
 * 来源 detail 是否已经被正文转述：至少要有来源名，并且 detail 里有一段足够长的
 * 关键内容原样出现（按标点/空白切段，任一段 ≥4 字即可；detail 本身很短就要求原样出现）。
 * F1：不能用「结论可能不全」这种泛话当成 detail 已转述的证据。
 */
function lagDetailCovered(replyText: string, source: string, detail: string): boolean {
  if (!replyText.includes(source)) return false;
  if (detail === "" || replyText.includes(detail)) return true;
  const fragments = detail
    .split(/[，,。；;、\s]+/u)
    .map((s) => s.trim())
    .filter((s) => s.length >= 4);
  return fragments.some((f) => replyText.includes(f));
}

/**
 * 预算用尽时给用户的话（错误码仍是 model_timeout）。与「模型 N 秒没答完」分开：
 * 这里是整条直答的墙钟用满，不是单次模型调用超时。
 */
export function replyBudgetExhaustedMessage(deadlineMs: number, timeoutSec: number): string {
  return `回答不了：这次查询用完了 ${Math.round(deadlineMs / 1000)} 秒总预算，查到的部分没来得及说清（最后一次模型调用给了 ${timeoutSec} 秒）。`;
}

/**
 * 造一个只回答通道。永不抛：所有失败都折成 ReplyOutcome。
 * 记账只用 ledger 公开函数 recordSpend + appendEvent（不先 createTask 再 settle：
 * settle 会把零步骤判 failed(no_steps)）。
 *
 * 超时（D1）：模型调用与工具执行共用 deadlineMs 一个预算；每次模型调用都传 per-call 超时；
 * 剩余预算不够最小段就**不发起**那一步。时钟走 deps.now（测试可注入假时钟）。
 */
export function createReplyService(deps: ReplyServiceDeps): ReplyFn {
  const model = deps.model ?? DEFAULT_MODEL;
  const log = deps.logger ?? (() => {});
  // 挂上的工具名在构造时定型；提示词每次请求现拼（persona 现取，改完下一次就生效）。
  const mountedNames = toolNamesOf(deps.toolRunner?.tools ?? []);
  const deadlineMs = deps.deadlineMs ?? REPLY_DEADLINE_MS;
  const firstCallTimeoutMs = deps.firstCallTimeoutMs ?? REPLY_FIRST_CALL_TIMEOUT_MS;
  const minCallMs = deps.minCallMs ?? REPLY_MIN_CALL_MS;
  const minToolMs = deps.minToolMs ?? REPLY_MIN_TOOL_MS;
  const reserveMs = deps.reserveMs ?? REPLY_RESERVE_MS;
  const voiceMaxTokens = deps.voiceMaxTokens ?? VOICE_REPLY_MAX_TOKENS;
  const nowMs = (): number => (deps.now?.() ?? new Date()).getTime();

  let requestSeq = 0;
  return async (input: ReplyInput): Promise<ReplyOutcome> => {
    // CODE-04：个性化/记忆注入器抛错、或返回坏形状，不能击穿「永不抛」——
    // 降级为无 persona/无记忆并记一行 warn，直答照常进行。
    let persona: PersonaSegments | null = null;
    try {
      const p = deps.personaProvider?.() ?? null;
      persona = p !== null && Array.isArray(p.rest) && typeof p.name === "string" && typeof p.avatar === "string" ? p : null;
    } catch (err) {
      log("warn", `直答个性化注入失败（降级为默认）：${err instanceof Error ? err.message : String(err)}`);
    }
    let memory = "";
    try {
      const m = deps.memoryProvider?.(input.intent);
      memory = typeof m === "string" ? m.trim() : "";
    } catch (err) {
      log("warn", `直答记忆注入失败（降级为不注入）：${err instanceof Error ? err.message : String(err)}`);
    }
    const voice = VOICE_VIA.has(input.via);
    // 语音通道：记忆只注入前 VOICE_MEMORY_MAX_CHARS 字（按行截，尽量不切断条目），
    // 系统提示词用短版 buildVoiceReplySystemPrompt；非语音保持原行为逐字不变。
    if (voice && memory.length > VOICE_MEMORY_MAX_CHARS) {
      const cut = memory.slice(0, VOICE_MEMORY_MAX_CHARS);
      const lastNl = cut.lastIndexOf("\n");
      memory = (lastNl > VOICE_MEMORY_MAX_CHARS / 2 ? cut.slice(0, lastNl) : cut).trim();
    }
    const promptBuilder = voice ? buildVoiceReplySystemPrompt : buildReplySystemPrompt;
    let systemPrompt: string;
    try {
      systemPrompt =
        memory === ""
          ? promptBuilder(mountedNames, persona)
          : `${promptBuilder(mountedNames, persona)}\n\n${memory}\n这些是你自己记下的用户信息；不确定就说不确定，不要编。`;
    } catch (err) {
      // 坏 persona 理论上已被上面的形状校验挡住；这里再兜一层，保证提示词构造不抛。
      log("warn", `直答提示词构造失败（降级为默认提示词）：${err instanceof Error ? err.message : String(err)}`);
      systemPrompt = promptBuilder(mountedNames, null);
    }
    if (!voice) systemPrompt = withVoiceReplyHint(systemPrompt, input.via);
    // 注入与 context 共用同一个上文预算：注入优先，context 超长截断。语音通道预算更小。
    const contextBudget = Math.max(0, (voice ? VOICE_MAX_CONTEXT_CHARS : REPLY_MAX_CONTEXT_CHARS) - memory.length);
    const context =
      input.context !== undefined && input.context.length > contextBudget
        ? input.context.slice(0, contextBudget)
        : input.context;
    const startedAt = nowMs();
    /** 剩余预算（扣掉留给记账/回包的余量）；不够 min 就返回 null = 不发起。 */
    const budgetFor = (min: number): number | null => {
      const left = deadlineMs - (nowMs() - startedAt) - reserveMs;
      return left >= min ? left : null;
    };
    const messages = buildMessages(input.intent, context, systemPrompt);
    const callMaxTokens = voice ? voiceMaxTokens : undefined;
    const noTools = isSmallTalkNoTools(input.intent);
    if (noTools && messages[0] !== undefined) {
      messages[0].content = `${String(messages[0].content)}
这句话是情绪或闲聊：不要查数据、不要调工具，直接用一两句自然回应。`;
    }
    const runner = deps.toolRunner;
    const tools = noTools ? [] : (runner?.tools ?? []);
    const maxToolRounds = deps.maxToolRounds ?? REPLY_MAX_TOOL_ROUNDS;
    const usage = { input_tokens: 0, output_tokens: 0 };
    let usageMissing = false;
    const accumulate = (t: ModelTurn): void => {
      if (t.usage === undefined) {
        usageMissing = true;
        return;
      }
      usage.input_tokens += t.usage.input_tokens;
      usage.output_tokens += t.usage.output_tokens;
    };
    // 失败点名（D12）：只统计**本次请求**的调用与结果，不跨请求串。
    const attempted: string[] = [];
    const failed: string[] = [];
    // 成功的非待办工具结果（10-复核 2-2：待办护栏整段替换时不丢这些事实）。
    // 只存工具直出的文本，不存模型转述——替换掉的正是模型的话，能信的只有工具结果。
    // 同名工具调多次留最后一次（最新）。
    const ordinaryResults = new Map<string, string>();
    let todoToolCalled = false;
    let budgetExhausted = false;
    let lastCallTimeoutMs = firstCallTimeoutMs;
    // CODE-01/L6：本次请求的待办收集结果按「请求 token + tool_call_id」绑定到本次调用，
    // 不再从 runner 单例的「最后一次」读——两个并发直答互不覆盖。
    const requestToken = `req${++requestSeq}`;
    let requestCollection: TodoCollectionView | null = null;
    const currentCollection = (): TodoCollectionView | null => requestCollection;
    const failureFields = (): {
      failed_sources?: string[];
      attempted_sources?: string[];
      todo_sources?: Array<{ source: string; status: string; detail?: string }>;
    } => {
      const out: {
        failed_sources?: string[];
        attempted_sources?: string[];
        todo_sources?: Array<{ source: string; status: string; detail?: string }>;
      } = {};
      if (attempted.length > 0) out.attempted_sources = attempted.map(toolSourceLabel);
      if (failed.length > 0) out.failed_sources = failed.map(toolSourceLabel);
      const collection = currentCollection();
      if (collection !== null) {
        out.todo_sources = collection.sources.map((s) => ({
          source: s.source,
          status: s.status,
          ...(s.detail === undefined ? {} : { detail: s.detail }),
        }));
      }
      return out;
    };
    const budgetFailure = (elapsed: number): ReplyOutcome => {
      log("warn", `只回答通道：时间预算用尽（${elapsed}ms）`);
      return {
        ok: false,
        error: "model_timeout",
        message: replyBudgetExhaustedMessage(deadlineMs, Math.round(lastCallTimeoutMs / 1000)),
        status: 504,
        elapsed_ms: elapsed,
        ...failureFields(),
      };
    };
    let turn: ModelTurn;
    // 可观测（reply_answered 事件）：实际跑了几轮工具（至少执行了一个工具的轮）、
    // 模型请求的工具调用总数（含 tool_ms 截断与预算用尽未执行的）、每次工具调用耗时（按调用顺序，轻量上限）。
    let toolRounds = 0;
    let toolRoundAttempts = 0;
    let toolCallsTotal = 0;
    const toolMs: number[] = [];
    const maxToolMsEntries = 16;
    try {
      // 首调：剩余预算与首调上限取小；一开始就不够就压根不发起（不烧一次必然超时的调用）。
      const firstBudget = budgetFor(minCallMs);
      if (firstBudget === null) return budgetFailure(nowMs() - startedAt);
      lastCallTimeoutMs = Math.min(firstBudget, firstCallTimeoutMs);
      turn = await deps.complete({
        messages,
        tools,
        timeoutMs: lastCallTimeoutMs,
        ...(callMaxTokens === undefined ? {} : { maxTokens: callMaxTokens }),
      });
      accumulate(turn);
      while (turn.toolCalls.length > 0 && runner !== undefined && toolRoundAttempts < maxToolRounds) {
        toolRoundAttempts += 1;
        // assistant 这条要把 tool_calls 原样回灌（与工人循环同因：少了它模型会重复调用）。
        messages.push({
          role: "assistant",
          content: turn.text,
          tool_calls: turn.toolCalls.map((call) => ({
            id: call.id,
            type: "function" as const,
            function: { name: call.name, arguments: call.arguments },
          })),
        });
        // 同轮多个 tool_calls 并发执行（Promise.all）：每个 call 独立兜底，抛错/超时折成
        // 该 call 的失败文本，不连累同轮其它 call，也不抛整轮；回喂结果按原 toolCalls 顺序处理。
        const roundCalls = turn.toolCalls;
        const results = await Promise.all(
          roundCalls.map(async (call) => {
            // 本次调用的唯一 token：待办工具按它保存结构化结果，这里按同一个 token 取回。
            const callToken = `${requestToken}:${call.id}`;
            const callStartedAt = nowMs();
            const toolBudget = budgetFor(minToolMs);
            let result: string;
            let budgetNull = false;
            try {
              if (toolBudget === null) {
                // 预算尾段：不发起这次工具，如实回喂「没查成」。
                budgetNull = true;
                result = `工具没查成：${call.name}（时间预算用尽）`;
              } else {
                const p = Promise.resolve().then(() => runner.run(call.name, call.arguments, callToken));
                // 被 race 掐断的那条仍会自己跑完（只读工具无副作用）：挂个 catch，别变 unhandled rejection。
                p.catch(() => undefined);
                result = await new Promise<string>((resolve) => {
                  const timer = setTimeout(
                    () => resolve(`工具没查成：${call.name}（时间预算用尽）`),
                    toolBudget,
                  );
                  p.then(
                    (text) => {
                      clearTimeout(timer);
                      resolve(text);
                    },
                    (err: unknown) => {
                      clearTimeout(timer);
                      resolve(`工具执行失败：${err instanceof Error ? err.message : String(err)}`);
                    },
                  );
                });
              }
            } catch (err) {
              // 极端同步异常也只折成这次调用失败，不抛整轮。
              result = `工具执行失败：${err instanceof Error ? err.message : String(err)}`;
            }
            // 取回**这一次调用**的收集结果（超时/没跑完时为空，按「没查成」处理）。
            const collected = runner.collectionFor?.(callToken) ?? null;
            return { result, collected, budgetNull, elapsedMs: Math.max(0, nowMs() - callStartedAt) };
          }),
        );
        // tool_rounds 只算实际执行了工具的轮：预算用尽全被折成「没查成」的空轮不算。
        if (results.some((r) => !r.budgetNull)) toolRounds += 1;
        toolCallsTotal += roundCalls.length;
        for (let idx = 0; idx < roundCalls.length; idx += 1) {
          const call = roundCalls[idx]!;
          const { result, collected, budgetNull, elapsedMs } = results[idx]!;
          if (!attempted.includes(call.name)) attempted.push(call.name);
          if (call.name === "query_personal_todo") todoToolCalled = true;
          if (budgetNull || result.includes("时间预算用尽")) budgetExhausted = true;
          if (toolMs.length < maxToolMsEntries) toolMs.push(elapsedMs);
          if (collected !== null) requestCollection = collected;
          if (isToolFailureText(result) && !failed.includes(call.name)) failed.push(call.name);
          // 10-复核 2-2：成功的非待办工具结果留一份，待办护栏整段替换时作为附录带上。
          // 日程/企微/邮箱/微信/飞书群都算；待办工具自己的结果由收集器口径出，不重复记。
          if (call.name !== "query_personal_todo" && !isToolFailureText(result)) {
            ordinaryResults.set(call.name, result);
          }
          // 全局工具结果截断：单条回喂最多 3000 字，避免长列表/长正文把上下文和下一轮开销撑爆。
          const toolContent =
            result.length > REPLY_MAX_TOOL_RESULT_CHARS
              ? `${result.slice(0, REPLY_MAX_TOOL_RESULT_CHARS)}…（工具结果过长，已截断）`
              : result;
          messages.push({ role: "tool", tool_call_id: call.id, content: toolContent });
        }
        const nextBudget = budgetFor(minCallMs);
        if (nextBudget === null) {
          budgetExhausted = true;
          break;
        }
        lastCallTimeoutMs = Math.min(nextBudget, REPLY_TIMEOUT_MS);
        turn = await deps.complete({
          messages,
          tools,
          timeoutMs: lastCallTimeoutMs,
          ...(callMaxTokens === undefined ? {} : { maxTokens: callMaxTokens }),
        });
        accumulate(turn);
      }
      // 轮数用尽时模型可能还在伸手要工具、正文是空的（2026-12-11 用户实测「今天还有待办吗」：
      // 三轮查完它还要工具、没写正文）。这时做一次不带工具的收尾调用，让它把已经查到的结果说成人话。
      // 没有这一下就只剩 model_empty，用户只会收到查询失败说明。
      // L2：只要还剩没执行的 tool_call，**不论正文是否非空**都强制收尾——不能把
      // 「我还需要再查一次」这类过渡话术当成最终答案。
      // （收尾那次不算工具轮，tools 传空数组：没工具可要，只能出正文）。
      if (runner !== undefined && turn.toolCalls.length > 0) {
        const tailBudget = budgetFor(minCallMs);
        if (tailBudget === null) {
          // R2-L2：还剩没执行的 tool_call、收尾又发不出去时，这一轮的正文只是过渡话术
          // （可能是空的，也可能是「我还需要再查一次」），不能当最终答案成功返回。
          // 直接返回带本次来源字段的预算失败；不再发起模型调用。
          return budgetFailure(nowMs() - startedAt);
        }
        messages.push({
          role: "user",
          content: "工具已经查完了，不要再调工具。现在把上面查到的结果直接说给用户听；没查到的部分如实说没查到。",
        });
        lastCallTimeoutMs = Math.min(tailBudget, REPLY_TIMEOUT_MS);
        turn = await deps.complete({
          messages,
          tools: [],
          timeoutMs: lastCallTimeoutMs,
          ...(callMaxTokens === undefined ? {} : { maxTokens: callMaxTokens }),
        });
        accumulate(turn);
      }
    } catch (err) {
      const elapsed = nowMs() - startedAt;
      const c = classify(err);
      // model_timeout 的秒数按最后一次实际发起调用的超时；模型池自己的原始报错不往用户文案里塞。
      const message = replyErrorMessage(
        c.code,
        c.code === "model_timeout" ? undefined : c.detail,
        c.messageStatus,
        c.code === "model_timeout" ? Math.round(lastCallTimeoutMs / 1000) : undefined,
      );
      log("warn", `只回答通道失败（${c.code}，${elapsed}ms）：${err instanceof Error ? err.message : String(err)}`);
      return { ok: false, error: c.code, message, status: c.status, elapsed_ms: elapsed, ...failureFields() };
    }

    const elapsed = nowMs() - startedAt;
    const cleaned = cleanReply(turn.text, input.maxChars);
    if (cleaned.text === "") {
      if (budgetExhausted) return budgetFailure(elapsed);
      const message = replyErrorMessage("model_empty", turn.toolCalls.length > 0 ? "只有 tool_calls，没有正文" : undefined);
      log("warn", `只回答通道：模型没出正文（tool_calls=${turn.toolCalls.length}，${elapsed}ms）`);
      return { ok: false, error: "model_empty", message, status: 502, elapsed_ms: elapsed, ...failureFields() };
    }

    // D12 护栏（F1/F2 口径，系统级保证，不依赖模型转述自觉）。本次调过待办工具时按结构化
    // state 决策（K1/K2/K8-1，设计包 §3.2）：
    // - remaining：一律用收集器清单（不看来源 ok 与否），没有清单时给安全的「还有剩余但没清单」句；
    // - unknown：有来源非 ok 时用收集器答案（K2 的「已确认完成 N 条」由此到达用户），全 ok 却说不出结论给坏视图句；
    // - all_done/none：全 ok 时保留模型正文（本批只保证 remaining/unknown 方向，边界见 §3.6），有非 ok 时不信全清；
    // - 全清正则不再参与裁决（它会命中权威文案里的否定引用「都完成了」，留着会把 K2 的完成数白修掉）。
    // - 有来源 ok 但带 detail（企微快照滞后）→ 最终文本必须含滞后说明与「结论可能不全」。
    let replyText = cleaned.text;
    if (todoToolCalled) {
      const collection = requestCollection;
      const nonOkSources =
        collection === null ? [] : collection.sources.filter((s) => s.status !== "ok");
      const nonOk = collection === null ? ["待办"] : nonOkSources.map((s) => s.source);
      const nonOkNames =
        collection === null
          ? ["待办"]
          : nonOkSources.filter((s) => s.status !== "partial").map((s) => s.source);
      const partialNames = nonOkSources.filter((s) => s.status === "partial").map((s) => s.source);
      const lagging =
        collection === null
          ? []
          : collection.sources.filter((s) => s.status === "ok" && typeof s.detail === "string" && s.detail !== "");
      const safeNonOkText = (): string => {
        const parts: string[] = [];
        if (nonOkNames.length > 0) parts.push(`${nonOkNames.join("、")}没查成`);
        if (partialNames.length > 0) parts.push(`${partialNames.join("、")}只读到一部分`);
        return `这次待办没查全：${parts.join("，")}，所以我给不了完整结论。你稍后再问一次。`;
      };
      const unknownBadViewText =
        "这次待办没拿到可信结论（收集器状态异常），我不能说『本来没有』或『都完成了』。请稍后再问一次。";
      const remainingNoListText = "收集器确认还有剩余事项，但这次没返回清单，我不能替你下结论。请稍后再问一次。";
      const hasAnswer =
        collection !== null && typeof collection.answer === "string" && collection.answer.trim() !== "";
      const state = collection?.state;
      let replaced = false;
      if (collection === null) {
        // 规则 1：没有结构化结果 → 安全的「没查全」（nonOk 是伪来源名「待办」）。
        replyText = safeNonOkText();
        replaced = true;
      } else if (state === "remaining") {
        // 规则 2/3：一律以收集器清单为准；清单缺失是坏视图，不能编全清也不能编「没查成」。
        replyText = hasAnswer ? collection.answer! : remainingNoListText;
        replaced = true;
      } else if (state === "unknown") {
        // 规则 4/5/6：有非 ok 时用收集器答案；全 ok 却说不出结论是坏视图。
        replyText = nonOk.length > 0 ? (hasAnswer ? collection.answer! : safeNonOkText()) : unknownBadViewText;
        replaced = true;
      } else if (state === "all_done" || state === "none") {
        // 规则 7/8：全 ok 保留模型正文；有非 ok 时不信收集器的全清。
        if (nonOk.length > 0) {
          replyText = safeNonOkText();
          replaced = true;
        }
      } else {
        // 规则 9：state 缺失或非法 → 有非 ok 给安全句，否则给坏视图句。
        replyText = nonOk.length > 0 ? safeNonOkText() : unknownBadViewText;
        replaced = true;
      }
      // 固定动作 2：整段替换且本次还有别的工具直出结果时补一节附录（不引用模型原话）。
      // 10-复核 2-2：整段替换会吞掉同一回答里非待办的事实（例如日程）。每个工具截 300 字，
      // 最多带 5 个，附录超不过正文上限的量级。
      if (replaced && ordinaryResults.size > 0) {
        const facts = [...ordinaryResults.entries()].slice(0, 5).map(([name, text]) => {
          const one = text.replace(/\s+/g, " ").trim();
          // 主协调裁定（对齐 §六.1）：附录不再硬切，改用与模型正文同一套句界截断；上限仍是 300 字。
          // 工具输出折叠空白后没有换行，弱边界不可达；没有句末标点时只留完整说明（不带问答口吻）。
          return `${toolSourceLabel(name)}：${truncateReplyText(one, 300, REPLY_TRUNCATE_NOTE).text}`;
        });
        replyText = `${replyText}\n\n另外查到的（待办以上面的结论为准）：\n${facts.join("\n")}`;
      }
      // R2-F1：逐来源核对 detail 是否真的被正文转述，而不是按「结论可能不全」整段跳过。
      // 模型只写了泛泛 caveat、没写来源和滞后原因时，这里仍要补上具体明细。
      const laggingMissing = lagging.filter((s) => !lagDetailCovered(replyText, s.source, s.detail ?? ""));
      if (laggingMissing.length > 0) {
        replyText = `${replyText}\n注意：${laggingMissing.map((s) => `${s.source}：${s.detail ?? ""}`).join("、")}，结论可能不全。`;
      }
    }

    // FUNC-R2-04：普通只读工具（日程/邮箱/微信/企微/飞书群）真实失败或工具预算超时时，
    // 模型仍可能给「明天没有日程」这类肯定答案。成功路径也要确定性点名没查成的工具，
    // 不依赖模型自觉；多来源部分成功时保留部分答案，但必须点名。
    const failedOrdinary = failed.filter((name) => name !== "query_personal_todo");
    if (failedOrdinary.length > 0) {
      const missing = failedOrdinary
        .map((name) => toolSourceLabel(name))
        .filter(
          (label) =>
            !replyText.includes(`${label}没查成`) &&
            !replyText.includes(`${label}取不到`) &&
            !replyText.includes(`${label}失败`),
        );
      if (missing.length > 0) {
        replyText = `${replyText}\n注意：${missing.join("、")}没查成，所以上面不是完整结论。`;
      }
    }

    // 出口兜底：护栏替换/模型转述后再清理一次内部字段与出处编号。
    replyText = sanitizeReplyForUser(replyText);

    // 只写 spend_ledger + events；task_id 恒为 NULL（recordSpend 对 null 不碰 tasks）。
    // 账本写入各自 try/catch：DB 异常不能打破「永不抛」契约（桥回 500）。
    // 模型本身的失败语义在上面已经折成 ReplyOutcome，这里只兜账本。
    let spendId: string | null = null;
    try {
      const spend = recordSpend(deps.db, {
        task_id: null,
        worker_id: "bridge-reply",
        model,
        input_tokens: usage.input_tokens,
        output_tokens: usage.output_tokens,
      });
      spendId = spend.id;
    } catch (err) {
      log("error", `只回答通道：记 spend 失败（${elapsed}ms）：${err instanceof Error ? err.message : String(err)}`);
    }

    let eventSeq: number | null = null;
    if (spendId !== null) {
      try {
        const event = appendEvent(deps.db, {
          type: "reply_answered",
          task_id: null,
          payload: {
            reply_id: spendId,
            model,
            chars: replyText.length,
            elapsed_ms: elapsed,
            truncated: cleaned.truncated,
            via: input.via,
            intent_sha256: sha256(input.intent),
            usage_missing: usageMissing,
            tool_rounds: toolRounds,
            tool_calls: toolCallsTotal,
            tool_ms: toolMs,
          },
        });
        eventSeq = event.seq;
      } catch (err) {
        log("error", `只回答通道：记 reply_answered 事件失败（${elapsed}ms）：${err instanceof Error ? err.message : String(err)}`);
      }
    }

    // D9：成功返回后异步提炼记忆，不阻塞回包、不影响直答结果。
    // `extract` 可能同步返回 void（没有 .catch），所以先 Promise.resolve 再挂 catch（N6）。
    if (deps.extract !== undefined) {
      try {
        void Promise.resolve(
          deps.extract({
            userText: input.intent,
            replyText,
            via: input.via,
            ...(input.messageId === undefined ? {} : { messageId: input.messageId }),
          }),
        ).catch((err: unknown) => {
          log("warn", `直答记忆提炼失败（不影响直答）：${err instanceof Error ? err.message : String(err)}`);
        });
      } catch (err) {
        log("warn", `直答记忆提炼失败（不影响直答）：${err instanceof Error ? err.message : String(err)}`);
      }
    }

    return {
      ok: true,
      reply: replyText,
      model,
      usage,
      spend_id: spendId ?? "spend_unrecorded",
      event_seq: eventSeq,
      elapsed_ms: elapsed,
      truncated: cleaned.truncated,
    };
  };
}
