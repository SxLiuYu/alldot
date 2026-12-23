/**
 * src/dispatch/local-worker.ts —— 本机工人：不靠宿主运行时，自己带着模型循环干活。
 *
 * 为什么不让宿主起工人会话（2026-11-25 真机实测，两条都堵死）：
 *   1) `api.runtime` 取 `.subagent` 抛「Unable to resolve plugin runtime module」——
 *      这套安装的插件运行时模块解析不到（官方 feishu 通道报同一个错）；
 *   2) 退一步自己连网关 WS 也不成：共享令牌连上来是**没有权限**的
 *      （allbot 自己的测试名就叫「operator + valid shared token => connected with cleared scopes」，
 *      带 `agent` 方法会回 `missing scope: operator.write`）。
 *
 * 所以工人由派发器自己带：一个循环 = 调模型（OpenAI 兼容）→ 解析 tool_calls →
 * 用我们自己的手执行（练习手/电脑手/浏览器手）→ 把结果喂回模型 → 直到模型不再要工具。
 * 这样不依赖宿主的运行时、钩子、WS 权限，闸门与记账仍然走 src/gate hands 那套。
 *
 * 对外形状刻意与 `PluginRuntimeLike["subagent"]` 一致（run + waitForRun），
 * 于是 scheduler 一行都不用改：把 subagent 换成这个就行。
 */

import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  DEFAULT_MODEL,
  DEFAULT_MODEL_ENDPOINT,
  DEFAULT_PROFILE_MODELS,
  resolveProfileModelDetailed,
} from "./profile-models.ts";
export { DEFAULT_MODEL, DEFAULT_MODEL_ENDPOINT } from "./profile-models.ts";
import { readPoolEndpoint } from "./pool-endpoint.ts";
export { readPoolEndpoint } from "./pool-endpoint.ts";
import { createMilestone, createTask, getTask, listOpenApprovals, revokeApproval, setTaskState, updateMilestone, type LedgerDb, type StepRow, type TaskRow } from "../ledger/index.ts";
import { beginStep, computeSubjectKey, endStep, putArtifact, getArtifact, appendEvent, listSteps } from "../ledger/index.ts";
import {
  buildCompactPrompt,
  buildCompactSummaryMessage,
  buildDefaultMicrocompactThreshold,
  estimateMessageTokens,
  formatCompactSummary,
  getAutoCompactThreshold,
  hasCompactSummaryBlock,
  maybeMicrocompactMessages,
  shouldAutoCompact,
  type AutoCompactDecision,
} from "../context/autocompact.ts";
import { BACKGROUND_DATA_RULE, scanUntrusted, UNTRUSTED_RULE, wrapUntrusted } from "../security/untrusted.ts";
import {
  buildExploreSystemPrompt,
  checkStall,
  formatAgentNotification,
  formatStallNotification,
  DEFAULT_STALL_FIRST_MS,
  DEFAULT_STALL_MAX_INTERVAL_MS,
} from "./background-agent.ts";
import { parseContract, nextDeliverable } from "../plan/contract.ts";
import { autoPlan } from "../plan/auto-plan.ts";
import type { DotCoreConfig } from "../config.ts";
import { buildInjection, executeRecallTool, workspaceFromDeclared, RECALL_TIER, RECALL_TOOL_DEFINITION, RECALL_TOOL_NAME } from "../context/index.ts";
import { buildEnvSection, collectInstructionFiles, renderInstructionAnnouncement } from "../context/sections.ts";
import {
  formatToolSearchResults,
  searchToolDeclarations,
  shouldEnableToolSearch,
  TOOL_SEARCH_DECL,
  TOOL_SEARCH_TOOL_NAME,
  type ToolDeclarationLike,
} from "../context/tool-search.ts";
import { executeSkillbook, SKILLBOOK_TOOL_DEFINITION, SKILLBOOK_TOOL_NAME } from "../skills/index.ts";
import { runPracticeHand, type HandDeps, type HandOutcome } from "../hands/hand.ts";
import { clipHands, identityInjection } from "../hands/catalog.ts";
import {
  BASH_TOOL_NAME,
  CLEAN_BROWSER_TOOL_NAME,
  DESKTOP_TOOL_NAME,
  EMAIL_TOOL_NAME,
  EXEC_TOOL_NAME,
  FEISHU_TOOL_NAME,
  FILES_TOOL_NAME,
  LOCALMCP_TOOL_NAME,
  LOGGED_BROWSER_TOOL_NAME,
  PHONE_TASK_TOOL_NAME,
  PHONE_TOOL_NAME,
  PRACTICE_TOOL_NAME,
  WECHAT_TOOL_NAME,
  WECOM_TOOL_NAME,
} from "../hands/tool-names.ts";
import { TODO_RULES_TOOL_NAME } from "../hands/todo-rules.ts";
import { checkRootAllowed, workspaceGateRefusal } from "../hands/files.ts";
import { judgeTier } from "../gate/judge.ts";
import type { GateInput, TierVerdict } from "../gate/types.ts";
import type { HandToolSpec } from "../hands/hand-tool.ts";
import type { ZCodeForeman } from "./zcode-foreman.ts";
import { StartQueue, DEFAULT_MAX_WAITING } from "./background-queue.ts";
import { NEEDS_INPUT_PREFIX, REPEAT_LIMIT } from "./settle.ts";
import { ProgressTracker } from "../progress/index.ts";
import { declaredAllowedTools, declaredAuxCalls } from "../task-declared.ts";

/** 与 scheduler.USER_CONTROL_PREFIX 同值；这里不反向 import scheduler 避免循环依赖。 */
const USER_CONTROL_ERR_PREFIX = "[user_control]";

/**
 * 「补一句信息或改个配置就能继续」的硬失败码（施工单 C1，用户决定 1）。
 * 命中时给会话报错打 [needs-input] 前缀，settle 落 paused + blocked_on 等人补，
 * 不判 failed；其余硬失败码（denied / human_required / captcha_handoff /
 * identity_missing / control_unavailable / stale_run）要人亲自操作或已被拒，
 * 保持原来的 failed 通道。user_control 有自己的 [user_control] 前缀通道，不在这里。
 */
const NEEDS_INPUT_CODES = new Set([
  "workspace_missing",
  "scope_missing",
  "auth_failed",
  "practice_root_missing",
]);

/** 四个码拼进 detail 的中文短名（settle 那边看不到码，文案里必须带码名）。 */
const NEEDS_INPUT_CODE_LABELS: Record<string, string> = {
  workspace_missing: "缺工作区",
  scope_missing: "缺权限范围",
  auth_failed: "缺认证",
  practice_root_missing: "缺练习目录",
};

/**
 * 从工具调用参数里抽出 Sentinel 分类用的动作名。
 *
 * 2026-12-03：工人原来只传工具名，`files({"action":"read"})` 被当成 write，
 * 于是「收紧 read 无效、收紧 write 连读一起拦」。这里按 action / op / method
 * 的顺序取字符串字段。解析失败、没有这些字段时返回 undefined，Sentinel 按原行为
 * （只按工具名）分类，避免误伤历史调用。
 */
export function sentinelActionForCall(name: string, args: string): string | undefined {
  void name; // 目前只从参数取；保留签名便于单测与其它工具复用
  let parsed: unknown;
  try {
    parsed = JSON.parse(args === "" ? "{}" : args);
  } catch {
    return undefined;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const obj = parsed as Record<string, unknown>;
  for (const key of ["action", "op", "method"] as const) {
    const value = obj[key];
    if (typeof value === "string" && value.trim() !== "") return value.trim();
  }
  return undefined;
}

/** 父工人持有的后台登记（队列只对 explore 后台生效；general 后台不排队）。 */
interface BackgroundState {
  runs: Map<string, BackgroundChildRun>;
  queue: StartQueue;
}

interface LogFn {
  (level: "info" | "warn" | "error", message: string): void;
}

/**
 * delegate：把一块独立的活交给另一个工人（子任务）。
 *
 * 为什么要有：合并方案里写的是「子助手（写代码）：allbot subagent，父会话是工人」
 * （dot-合并方案-v2-定稿.md 第 675 行）。这套安装里 allbot 的 subagent 运行时解析不到
 * （见文件头第 1 条），所以这一层得自己给：子任务就是账本里一条 parent_id 指向父任务的
 * 任务，跑在独立的上下文里，父工人拿到它的结论再往下走。
 *
 * 边界（刻意收窄，先跑通一层）：
 * - 只到一层，子任务里没有 delegate（防止一个任务无限繁殖）；
 * - 子任务步数上限比父任务小（DELEGATE_MAX_STEPS），花超了照样收；
 * - 子任务的步骤记在它自己的任务号下，账本里父子关系一眼能查。
 */
export const DELEGATE_TOOL_NAME = "delegate";
/** 子任务最多几步。它只该做一小块边界清楚的活。 */
export const DELEGATE_MAX_STEPS = 15;
/**
 * 交给 ZCode 工头时没传 budget_minutes 的默认时长（分钟）。
 * 工头契约要求 tokens/timeMs 至少一项 >0，runner 又拿 timeMs 当进程超时
 * （null 会退成 120 秒）；给 15 分钟，与子任务步数上限同量级。
 */
export const DEFAULT_DELEGATE_BUDGET_MINUTES = 15;
/**
 * 上一轮只派了后台调研时，下一次模型请求前最多等这么久，让终态通知先落地。
 * 不等的话父模型只看到「已派出」，会以为没派成、把同一批调研再派一遍
 * （2026-12-02 真机：一个 4 调研任务最后派了 3 批共 12 个）。
 */
export const BACKGROUND_NOTIFY_WAIT_MS = 45_000;

/** 去掉空白与标点，只留下用来比较的内容。 */
function compactBrief(text: string): string {
  return String(text ?? "").toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "");
}

function bigrams(text: string): Set<string> {
  const out = new Set<string>();
  for (let i = 0; i + 1 < text.length; i += 1) out.add(text.slice(i, i + 2));
  return out;
}

/**
 * 两个 brief 的相似度（字符 bigram，交集 / 较短集合）。
 *
 * 为什么需要：父任务跨 run_epoch 重跑时，模型看不到上一轮派过谁，会把同一批调研
 * 再派一遍（2026-12-02 真机：一个 4 调研任务跨多个 epoch 派了 16 个子任务）。
 * 只用来挡 explore 后台调研的重复派，不挡正常换个角度再查。
 */
export function briefSimilarity(a: string, b: string): number {
  const x = compactBrief(a);
  const y = compactBrief(b);
  if (x === "" || y === "") return 0;
  if (x === y) return 1;
  // 太短的 brief 不做模糊匹配，避免「列出文件」这类泛词互相挡。
  if (Math.min(x.length, y.length) < 8) return 0;
  const A = bigrams(x);
  const B = bigrams(y);
  let shared = 0;
  for (const g of A) if (B.has(g)) shared += 1;
  return shared / Math.min(A.size, B.size);
}

export function isSimilarBrief(a: string, b: string, threshold = 0.6): boolean {
  return briefSimilarity(a, b) >= threshold;
}

/**
 * 从 brief 里抽「硬标识」：路径、文件名、扩展名、命令行参数。
 *
 * 字符 bigram 只认换几个字的改写；真机上父任务换 epoch 后会把同一批调研整段重写，
 * 相似度只有 0.43~0.49，按 0.6 阈值挡不住（2026-12-02 实测一个 4 调研任务派了 7 个）。
 * 文件路径和参数换措辞也不会变，拿它们兜底。
 */
export function researchAnchors(text: string): {
  paths: Set<string>;
  names: Set<string>;
  flags: Set<string>;
  exts: Set<string>;
} {
  const paths = new Set<string>();
  const names = new Set<string>();
  const flags = new Set<string>();
  const exts = new Set<string>();
  const raw = String(text ?? "").toLowerCase().replace(/\\/gu, "/");
  for (const m of raw.matchAll(/[\p{L}\p{N}_.\/-]{4,}/gu)) {
    const tok = m[0].replace(/^[._/-]+|[._/-]+$/gu, "");
    if (tok.length < 4) continue;
    const parts = tok.split("/");
    const last = parts[parts.length - 1] ?? tok;
    const looksLikeFile = /\.[a-z][a-z0-9]{1,5}$/u.test(last);
    if (!tok.includes("/") && !looksLikeFile) continue;
    // 只留至少两段的路径后缀：单段的 tools/dispatch 太泛，会把不同问题互相挡掉。
    for (let i = 0; i < parts.length; i += 1) {
      const suffix = parts.slice(i).join("/");
      if (suffix.includes("/") && suffix.length >= 4) paths.add(suffix);
    }
    if (looksLikeFile) names.add(last);
  }
  for (const m of raw.matchAll(/--[a-z][a-z0-9-]{1,30}/gu)) flags.add(m[0]);
  for (const m of raw.matchAll(/\.[a-z][a-z0-9]{1,5}\b/gu)) exts.add(m[0]);
  return { paths, names, flags, exts };
}

/**
 * 两段 brief 是不是同一件调研：先看文字相似度，再看硬标识。
 *
 * 命中规则（从严到宽）：
 * - 同一个文件名（wechat_read.py）→ 同一件；
 * - 同一个目录 + 同一种扩展名（build/tools 里的 .mjs 清单）→ 同一件；
 * - 单看同一个参数（--wechat）不算，避免「同一个开关的不同问题」被挡。
 */
export function isSameResearch(a: string, b: string): boolean {
  const A = researchAnchors(a);
  const B = researchAnchors(b);
  const shared = (x: Set<string>, y: Set<string>): boolean => [...x].some((item) => y.has(item));
  const intersects = {
    names: shared(A.names, B.names),
    paths: shared(A.paths, B.paths),
    exts: shared(A.exts, B.exts),
  };
  // 同一批派单常套同一个模板，只有中间的目标不同，「只读调研…做完回报…」这段让文字相似度虚高。
  // 硬标识明确对不上（不同文件/不同扩展名/不同目录）就是两件事，别再按相似度挡。
  const contradiction =
    (A.names.size > 0 && B.names.size > 0 && !intersects.names) ||
    (A.exts.size > 0 && B.exts.size > 0 && !intersects.exts) ||
    (A.paths.size > 0 && B.paths.size > 0 && !intersects.paths);
  if (contradiction) return false;
  if (isSimilarBrief(a, b)) return true;
  if (intersects.names) return true;
  if ([...A.flags].some((flag) => B.flags.has(flag)) && intersects.paths) return true;
  return intersects.paths && intersects.exts;
}
/** D5a/D5e 的默认后台规则取值（与 `config.dispatch.delegate_default_background` 同集合）。 */
export type DelegateDefaultBackground = "off" | "explore" | "general";

/** delegate 工具的参数表：三种默认规则共用，一字不动（不新增 wait 之类的参数）。 */
const DELEGATE_PARAMETERS = {
  type: "object",
  additionalProperties: false,
  required: ["brief"],
  properties: {
    brief: { type: "string", description: "交给子任务的话：做什么、做完怎么算成（要给判据）" },
    workspace: { type: "string", description: "子任务的工作区（相对路径或绝对路径），不填就沿用父任务的。调研/编码类子任务尽量显式给：父任务自己没声明工作区时，explore 子任务没这个键就只能靠 dispatch.default_workspace 兜底，没配就是 workspace_missing" },
    done_when: {
      type: "array",
      items: { type: "string" },
      description: "编码活可检验的完成标准；和 acceptance_commands 一起给才可能交给 ZCode 工头",
    },
    acceptance_commands: {
      type: "array",
      items: { type: "string" },
      description: "验收命令，例如 node build/tools/run-tests.mjs",
    },
    allowed_paths: {
      type: "array",
      items: { type: "string" },
      description: "允许改写的路径（相对工作区）；不填默认整个工作区",
    },
    budget_minutes: { type: "number", description: "这块活最多做几分钟" },
    budget_tokens: { type: "number", description: "这块活最多花多少 token" },
    skills: {
      type: "array",
      items: { type: "string" },
      description: "要沿用的 ZCode 技能名（只链接，不复制）",
    },
    background: {
      type: "boolean",
      description: "true = 后台跑：立刻返回「已派出」，完成/失败/被停时作为系统通知回到你的对话（移植自 ZCode 的后台 subagent）",
    },
    agent: {
      type: "string",
      enum: ["general", "explore"],
      description: "general=常规子工人（默认）；explore=只读探查代理（禁一切写操作，专做检索分析，快进快出）",
    },
  },
} as const;

/**
 * D5a：按配置生成 delegate 的工具说明书。
 *
 * 说明文字必须与实际分支一致（`backgroundRun` 的计算见 runDelegate）：
 * - `off`（默认）：默认同步，`background:true` 才进后台；
 * - `explore`：`agent:"explore"` 不带 background 也默认进后台，显式 `background:false` 才同步；
 * - `general`：任意 delegate 不带 background 都默认进后台（= 设计里的 `all` 变体，
 *   取值名跟已落地的配置键 `dispatch.delegate_default_background` 一致）。
 */
export function buildDelegateToolDecl(defaultBackground: DelegateDefaultBackground) {
  const description =
    defaultBackground === "explore"
      ? "**默认会把只读调研（`agent:\"explore\"`）立刻派到后台**：返回「已派出、尚未完成」，结论稍后作为系统通知回到你的对话；" +
        "需要它的结论才能继续下一步的，显式传 `background:false` 保持同步。常规子任务（`agent:\"general\"`）默认仍同步；" +
        "互相独立、可以同时跑的用 `background:true`。不要为同一件事重复派。"
      : defaultBackground === "general"
        ? "**默认会把所有子任务立刻派到后台**：返回「已派出、尚未完成」，结论稍后作为系统通知回到你的对话；" +
          "需要它的结论才能继续下一步的，显式传 `background:false` 保持同步。不要为同一件事重复派。"
        : "默认同步：等它做完，结论会进你的回复。互相独立、可以同时跑的用 `background:true`：" +
          "立刻返回已派出，做完会有一条系统通知回到你的对话；只读调研用 `agent:\"explore\"`。" +
          "需要它的结论才能继续下一步的，保持同步。不要为同一件事重复派。";
  return {
    type: "function",
    function: { name: DELEGATE_TOOL_NAME, description, parameters: DELEGATE_PARAMETERS },
  } as const;
}

/** `off` 变体（= 今天的行为）。既有 import 与测试不受影响。 */
export const DELEGATE_TOOL_DECL = buildDelegateToolDecl("off");

/** 后台子任务的引导/停止工具（父工人可见；对齐 ZCode 的 TaskStop / 消息 steering）。 */
export const SUBAGENT_SEND_TOOL_NAME = "subagent_send";
export const SUBAGENT_SEND_TOOL_DECL = {
  type: "function",
  function: {
    name: SUBAGENT_SEND_TOOL_NAME,
    description:
      "给一个还在跑的后台子任务捎话（引导它调整方向）。只交付消息，不打断它当前这一轮。" +
      "子任务做完会自动把结论通知你。",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["task_id", "message"],
      properties: {
        task_id: { type: "string", description: "后台子任务的任务号（派出时给你的）" },
        message: { type: "string", description: "要转达的引导：补充信息、修正方向、新的约束" },
      },
    },
  },
} as const;

export const SUBAGENT_STOP_TOOL_NAME = "subagent_stop";
export const SUBAGENT_STOP_TOOL_DECL = {
  type: "function",
  function: {
    name: SUBAGENT_STOP_TOOL_NAME,
    description:
      "停止一个还在跑的后台子任务。只在有具体理由认为它卡死（比如在等一个永远不会来的输入）时用；" +
      "测试、构建、带 sleep 的轮询跑得久是正常的。",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["task_id"],
      properties: {
        task_id: { type: "string", description: "要停止的后台子任务号" },
        reason: { type: "string", description: "为什么停（写进账本和通知）" },
      },
    },
  },
} as const;

/**
 * 一个任务最多几步工具调用。到顶就收，不无限转。
 * 2026-11-27 从 12 提到 40：真机账本里 4 个任务全是「到 12 步还没收工」判失败，
 * 而它们要做的（读几个文件、改多处代码、跑一次测试）12 步必然不够。
 * 真正防打转的是 REPEAT_LIMIT 和会话超时，不是这个粗上限。
 */
/**
 * 任务档位 → 模型（2026-11-27 加）。
 *
 * 账本里每个任务都记着 cheap/balanced/strong，但此前代码从来不看——工人永远用
 * DEFAULT_MODEL（deepseek-v4.1-flash），读代码、改多处这类活 30 多步全在试错。
 *
 * 原计划：strong 用阿里云的 qwen3-coder-plus。2026-11-27 实测该 key 返回
 * 401 invalid_api_key（token 失效），所以暂时回落到本地池里唯一另一个模型。
 * 阿里云 key 换新之后，把 strong 那一行改成 qwen3-coder-plus 即可。
 */
export const PROFILE_MODELS: Record<string, string> = DEFAULT_PROFILE_MODELS;
export const DEFAULT_MAX_STEPS = 40;
// REPEAT_LIMIT 从 settle.ts 同源 import 在此 re-export（2026-12-10 组 3）：
// 打转阈值只许有一处定义，桥的钩子计数与 settle 的账本兜底都从 settle 取。
export { REPEAT_LIMIT };
/**
 * 零动手收工的打回上限：全程没执行过任何动手操作就宣布完成时，打回这么多次后放行。
 * 纯问答/纯分析任务靠它兜底，不会无限转；dispatch.pushback_no_action=false 可整体关掉。
 */
export const NO_ACTION_PUSHBACK_LIMIT = 2;
/** 模型调用失败（超时/网络/429/502 等瞬时错误）时的总尝试次数（最多重试 2 次）。 */
export const MODEL_CALL_ATTEMPTS = 3;

/** 工具结果进模型上下文的上限（字符）。完整内容照旧写在 artifacts 里，靠 dot_recall 取。 */
export const TOOL_RESULT_MODEL_MAX_CHARS = 6_000;

/** 把工具结果裁到进模型的上限；完整原文不进模型，避免每轮重复重发几十 KB。 */
export function clipToolResultForModel(text: string, maxChars = TOOL_RESULT_MODEL_MAX_CHARS): string {
  if (maxChars <= 0 || text.length <= maxChars) return text;
  let cut = maxChars;
  // 不切开 UTF-16 代理对
  if (cut > 0 && cut < text.length) {
    const code = text.charCodeAt(cut - 1);
    if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
  }
  return (
    `${text.slice(0, cut)}\n\n…（结果太长，只显示前面 ${cut} 字；完整内容已存进任务产物，` +
    "需要细节时用 dot_recall 按步骤/明细编号取，不要重复同一个调用。）"
  );
}

/** 哪些模型池错误值得再用同一档重试：超时、断网、429/502/503/504。4xx（除 429）不重试。 */
export function isRetryableModelError(err: unknown): boolean {
  if (!(err instanceof ModelPoolError)) return false;
  if (err.kind === "timeout" || err.kind === "unreachable") return true;
  return err.kind === "http" && err.status !== null && [429, 502, 503, 504].includes(err.status);
}

/**
 * 工具名别名 → 我们的手。2026-11-30 真机：deepseek 按训练里的习惯喊 `command`
 * （第八轮第 59 步「没有这个工具：command」），白白吃一步还把上下文搞乱。
 * 只做名字归一，参数照旧按 exec 的 schema 校验；`bash` 现在有自己的手（完整 shell），
 * 不再指到 exec；`shell` 仍指到 exec，它那条「这里不经过 shell」的报错正是模型需要看到的。
 */
export const TOOL_ALIASES: Record<string, string> = {
  command: EXEC_TOOL_NAME,
  run_command: EXEC_TOOL_NAME,
  exec_command: EXEC_TOOL_NAME,
  execute: EXEC_TOOL_NAME,
  shell: EXEC_TOOL_NAME,
  cmd: EXEC_TOOL_NAME,
  terminal: EXEC_TOOL_NAME,
};

/** 工具声明（OpenAI 形状 {type:"function",function:{name}}）里的名字；认不出返回 null。 */
function toolDeclName(decl: unknown): string | null {
  if (decl === null || typeof decl !== "object") return null;
  const fn = (decl as { function?: unknown }).function;
  if (fn === null || typeof fn !== "object") return null;
  const name = (fn as { name?: unknown }).name;
  return typeof name === "string" ? name : null;
}

/**
 * 渠道手的只读动作（2026-12-16 优化）：跨轮已读清单也收这些工具。
 * 只收真正只读的动作；send / open / create / cancel / refresh 等有副作用的动作不短路。
 */
const CHANNEL_READONLY_ACTIONS: Record<string, ReadonlySet<string>> = {
  [WECOM_TOOL_NAME]: new Set(["status", "chats", "read", "history", "search"]),
  [EMAIL_TOOL_NAME]: new Set(["accounts", "list", "read"]),
  [WECHAT_TOOL_NAME]: new Set(["list", "chats", "read", "history"]),
  [FEISHU_TOOL_NAME]: new Set(["calendars", "events", "chats", "messages"]),
};

/**
 * 渠道读动作的「同一个读」匹配键：工具 + 动作 + 关键参数。
 * limit 这类每轮可能变的分页参数不进键（同一份查 30 条和 50 条算同一个读）。
 */
function channelReadKey(tool: string, action: string, inner: Record<string, unknown>): string {
  const stable = Object.keys(inner)
    .filter((k) => k !== "action" && k !== "limit")
    .sort()
    .map((k) => {
      const v = inner[k];
      return `${k}=${typeof v === "string" ? v : JSON.stringify(v)}`;
    })
    .join("&");
  return `${tool}|${action}|${stable}`;
}


/** 意图里显式写了产物扩展名（.md/.py/…）＝要交付文件的结构证据之一。 */
const FILE_EXT_RE = /\.(md|txt|mjs|cjs|js|ts|tsx|jsx|py|json|csv|html|htm|yaml|yml|bat|ps1)\b/i;

/**
 * 显式禁止写文件的否定式。闭集虚词（不需要|不要|不用|不必|不许|…|别|无需），不用开放间隔：
 * 「别忘了写文件」「不要忘了写文件」是要写，开放间隔会把它们误伤成禁止（2026-12-09 审查）。
 * 覆盖：不写 / 不要写 / 不用写 / 不需要写 / 不必写 / 不许写 / 别写 / 别再写 / 无需写…文件。
 */
const NO_WRITE_RE =
  /不(?:需要|要|用|得|需|必|许|该|能)?(?:写|产出|生成|创建)[^。\n]{0,6}(?:文件|文档|报告)|别(?:再|又|还)?(?:写|产出|生成|创建)[^。\n]{0,6}(?:文件|文档|报告)|无需(?:写|产出|生成|创建)[^。\n]{0,6}(?:文件|文档|报告)|勿(?:写|产出|生成|创建)[^。\n]{0,6}(?:文件|文档|报告)|无需写入/;

/** 纯回复型：只要答复当产物，不要文件。 */
const REPLY_ONLY_RE = /直接回复|仅回复/;

/**
 * 意图是否明说要产出文件。给「全读不写收工」守门用：
 * 显式写了扩展名（.md/.py/…）或「写/建/生成…＋文件类词」都算；
 * 纯问答/纯分析（「1+1 等于几」「对比一下这两个方案」）不算。
 * 启发式：宁可漏判（守门不触发）也不误判（把分析任务逼着写文件）。
 */
export function intentExpectsDeliverable(intent: string): boolean {
  // 纯分析语境里提到 `.ts`/`.md` 只是「读哪个文件」，不是要产出文件。
  // 2026-12-01 真机：任务写「只读分析 judge.ts，只用文字回答」被扩展名规则
  // 误判成要交付物，步数过半时催它 write 文件，与用户要求相反。
  const analysisOnly = /只读|只分析|仅分析|只看|只用文字|不用写|不要写|不要改|没有文件产出/.test(intent);
  if (analysisOnly && !/(写|生成|创建|保存|产出)[^。\n]{0,20}(文件|文档|报告)/.test(intent)) return false;
  // 显式禁止写文件的，一律不算要交付物。2026-12-09 真机 task_44f5b0f1…：「…直接回复，
  // 不写文件」被下面「写+文件」正则把「不写文件」自己匹配成「写+文件」，60% 催笔的
  // 「先落盘」和交付检查逼着工人自辩；同日审查又补出「不需要写文件/无需写文件/
  // 不必写文件/别写文件」四个漏网句式，虚词改闭集全接住。
  if (NO_WRITE_RE.test(intent)) return false;
  // 显式带产物扩展名＝真有交付文件，「直接回复」只指回报方式（2026-12-09 审查：
  // 「把结果写到 docs/report.md 后直接回复我路径」曾被孤立的「直接回复」翻成回复型）。
  if (FILE_EXT_RE.test(intent)) return true;
  // 纯回复型（上面没有文件证据）：答复就是产物。
  if (REPLY_ONLY_RE.test(intent)) return false;
  return /(写|建|生成|保存|导出|创建|新建|输出|整理|归档|补充|更新|修复)[^。\n]{0,30}(文件|文档|报告|清单|说明|指南|表格|页面|脚本|手册|笔记)/.test(
    intent,
  );
}

/**
 * 打转收尾的自述是不是「承认没做成」。
 *
 * 2026-11-30 真机踩坑：模型写「现在没做完：文档已经用 files.write 写出 xxx.md；
 * 随后我核对了……确认……」——整段是在回顾已经做完的活，但旧逻辑只看有没有
 * 「没做」三个字就判失败，任务活干完了还被记 failed。
 *
 * 规则：
 * - 明确的能力否定（做不到/完不成/无法/没能）永远算没做成；
 * - 「还差」算没做成，除非同一句里给出已完成的结果；
 * - 「没做完/没有做」若后面跟着完成信号（已经/写好了/写出了/做完了…），
 *   视为「起初没做完、后来做完了」的回顾，不算失败；
 * - 其余单独的否定词仍算没做成。
 */
export function wrapUpSaysIncomplete(text: string): boolean {
  if (/做不到|完不成|无法实现|无法完成|没能|没能做|均未|尚未完成/.test(text)) return true;
  const completed = /已经|已完成|完成了|做完了|做好了|写好了|写出了|写完了|建好了|创建好/.test(text);
  const neg = /还差|没做完|没有做|未完成|失败|不能/.test(text);
  if (!neg) return false;
  if (!completed) return true;
  // 「还差 X」即便有完成信号也多半是真没做完（还差一步）；「没做完：已经…」才是回顾。
  if (/还差/.test(text) && !/(还差[^。；]{0,40}(已经|已完成|做完了|写好了))/.test(text)) return true;
  return false;
}

export interface ToolCallRequest {
  id: string;
  name: string;
  arguments: string;
}

/** OpenAI 兼容的会话消息。assistant 那条必须把 tool_calls 原样带回去，否则模型不知道自己调过工具。 */
export interface WorkerMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  tool_call_id?: string;
  tool_calls?: Array<{ id: string; type: "function"; function: { name: string; arguments: string } }>;
}

export interface ModelTurn {
  /** 模型说的话（可能为空）。 */
  text: string;
  /** 模型要调的工具。空数组 = 它认为做完了。 */
  toolCalls: ToolCallRequest[];
  /** 这一轮的 token 用量（模型池给了才有）；用来记 spend，预算触发据此判八成。 */
  usage?: ModelUsage;
}

export interface ModelUsage {
  input_tokens: number;
  output_tokens: number;
}

/** 后台子任务的登记行（父 runLoop 持有；移植自 ZCode 后台 subagent 的任务快照）。 */
export interface BackgroundChildRun {
  taskId: string;
  description: string;
  agent: "general" | "explore";
  startedAt: number;
  /** 进展时间：模型请求/回复、工具调用结束都会推它（background-stall 的口径）。 */
  lastProgressAt: number;
  /** 停滞钟上次看到的进展时间；落后即说明有新进展，提醒计数清零。 */
  progressSeen: number;
  reminders: number;
  /** 上一次停滞提醒的时刻；停滞钟据此推下一次到期（background-stall 的 dueAt）。 */
  lastReminderAt?: number;
  aborted: boolean;
  stoppedBy?: "model";
  outcome?: { status: "ok" | "error"; error?: string; text?: string };
  inbox: { drain(): string[]; push(message: string): void };
  promise: Promise<{ status: "ok" | "error"; error?: string; text?: string }>;
}

/**
 * 模型池调用失败的分类。调用方按 kind 判别，不猜字符串（D 节）。
 * 工人侧只读 message，行为不变；只回答通道（src/reply/index.ts）按 kind 映射错误码。
 */
export type ModelPoolErrorKind = "config" | "unreachable" | "http" | "timeout" | "invalid";

export class ModelPoolError extends Error {
  readonly kind: ModelPoolErrorKind;
  readonly status: number | null;

  constructor(kind: ModelPoolErrorKind, message: string, status: number | null = null) {
    super(message);
    this.name = "ModelPoolError";
    this.kind = kind;
    this.status = status;
  }
}

/**
 * 模型调用：注入用（测试给假的），真实现在本文件底部。
 * `timeoutMs`（可选，D1）：这一次调用的墙钟中止点，覆盖池客户端构造时固化的基线。
 * 不传 = 沿用基线（工人主路与测试注入的假 complete 都不传）。
 */
export type ModelComplete = (input: {
  messages: WorkerMessage[];
  tools: unknown[];
  timeoutMs?: number;
  /** 这一次调用的输出上限，覆盖池客户端构造时的基线（语音直答用短预算）。 */
  maxTokens?: number;
  /**
   * 可选的会话标识：传了就作为 `X-Session-Id` 头发给模型池，让池把请求粘到同一账号上
   * （记忆提炼传固定常量，吃前缀缓存）。不传 = 请求头与以前逐字一致。
   */
  sessionId?: string;
}) => Promise<ModelTurn>;

/**
 * explore 只读代理的判档包装：tier ≥ 2 一律 deny。
 *
 * 2026-12-02 真机暴露：生产接线传给工人的 handDeps 里没有 judge，原来的
 * `explore && handDeps.judge !== undefined` 条件永远不成立，explore 实际跑的是
 * 普通判档——该 deny 的写动作照常出第 4 档审批卡，后台没人点，子任务就永远挂在
 * awaiting_approval。这里默认用 judgeTier，不再依赖调用方是否注入 judge。
 */
export function makeExploreJudge(
  base?: (input: GateInput) => TierVerdict,
): (input: GateInput) => TierVerdict {
  return (input: GateInput): TierVerdict => {
    const verdict = (base ?? judgeTier)(input);
    if (verdict.tier < 2) return verdict;
    return {
      ...verdict,
      handling: "deny",
      reason: `explore 只读：${verdict.reason}。写动作在本代理里不可用，不要重试，直接给出只读结论`,
    };
  };
}

export interface LocalWorkerDeps {
  db: LedgerDb;
  config: DotCoreConfig;
  /** 工人用的模型。 */
  model?: string;
  /** 注入的模型调用；不给就用本机模型池。 */
  complete?: ModelComplete;
  /**
   * 模型池地址/key 的取法；只给注入 complete 的调用方用，默认读 ~/.allbot/allbot.json。
   * --wait 的隔离路径靠它把 key 留在内存里：临时 home 里不再放 allbot.json 副本，
   * 进程被强杀（Windows 上 Ctrl+C 就是强杀，信号处理跑不到）时盘上也没有 key。
   */
  poolEndpoint?: () => { baseUrl: string; apiKey: string };
  logger?: (level: "info" | "warn" | "error", message: string) => void;
  /**
   * 手上能用的工具；默认只有练习手。
   * `identity` 要给：四只手都走「先取身份、再判任务」那七步（src/hands/hand.ts:resolveIdentity），
   * 身份表在、而这次 toolCallId 没登记过 = 一律 refusal("identity_missing")。
   * 2026-11-25 真机就是这么失败的：工人在 step 1 调 clean_browser，回 identity_missing，
   * 模型换了个说法再试一次，第三次干脆说「需要你确认一下」，账本上只有 no_steps。
   * 工人在执行每一次调用前把身份补登记进去（见 runLoop 里的 remember），
   * 语义与宿主会话一致：一次调用只能用一次，参数里的 task_id 也改不了归属。
   */
  handDeps?: Pick<HandDeps, "judge" | "notify" | "snapshotsRoot" | "now" | "identity" | "liveSettings">;
  /** 上一轮只派了后台调研时，下一轮请求前等终态通知的上限（测试注入用）；默认 45 秒。 */
  backgroundNotifyWaitMs?: number;
  /** 除练习手之外的手（desktop / logged_browser / clean_browser），按名字分派。 */
  extraHands?: HandToolSpec[];
  /** true = 把 dot_recall（按编号取回）挂进工具表。默认不挂，测试与老调用方不受影响。 */
  enableRecall?: boolean;
  /** 技能库索引路径（~/.allbot/dot/skills/index.json）。给了就把 skillbook 这条工具挂上。 */
  skillIndexPath?: string;
  /**
   * 每轮模型调用的 token 用量（模型池给了 usage 才有）。
   * 接线在 index.ts：写 spend_ledger，预算八成的触发点据此有分子。
   */
  onUsage?: (input: { taskId: string; model: string; usage: ModelUsage }) => void;
  maxSteps?: number;
  /**
   * 可选的 ZCode 编码工头。只在 delegate 的契约字段齐全（done_when +
   * acceptance_commands + workspace）时使用；它报告 unavailable 时整条链路
   * 回落到本机子工人，行为与没接 ZCode 时一致。
   */
  zcode?: ZCodeForeman;
  /**
   * 仅测试注入用：三档映射文件与 allbot.json 清单的路径。生产不传 → 走默认路径。
   * 有它们的原因：全量测试共享一个隔离 HOME，直接往 ~/.allbot/dot/models.json 写坏 id
   * 会污染别的测试文件（照 poolEndpoint 的既有写法）。
   */
  tierMapPath?: string;
  allbotConfigPath?: string;
}

/** 记忆整理的时机记录（~/.allbot/dot/memory-timings.json）。 */
interface MemoryTimings {
  lastConsolidatedAtMs: number;
  lastScanAtMs: number;
}

function readMemoryTimings(): MemoryTimings {
  try {
    const raw = readFileSync(join(homedir(), ".allbot", "dot", "memory-timings.json"), "utf8");
    const parsed = JSON.parse(raw) as Partial<MemoryTimings>;
    return {
      lastConsolidatedAtMs: Number(parsed.lastConsolidatedAtMs) || 0,
      lastScanAtMs: Number(parsed.lastScanAtMs) || 0,
    };
  } catch {
    return { lastConsolidatedAtMs: 0, lastScanAtMs: 0 };
  }
}

function writeMemoryTimings(timings: MemoryTimings): void {
  try {
    const file = join(homedir(), ".allbot", "dot", "memory-timings.json");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(timings), "utf8");
  } catch { /* 写不了就算了，下次再试 */ }
}

/** 模型给的数组参数：接受 JSON 数组，也接受单个字符串。 */
function stringList(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value
      .filter((item): item is string => typeof item === "string" && item.trim() !== "")
      .map((item) => item.trim());
  }
  if (typeof value === "string" && value.trim() !== "") return [value.trim()];
  return [];
}

interface LocalRun {
  promise: Promise<{ status: "ok" | "error" | "timeout"; error?: string }>;
  /** 调度器超时取消后置位；runLoop 下一轮开头退出。 */
  aborted: boolean;
}

/** 练习手的工具声明，喂给模型。 */
export const PRACTICE_TOOL_DECL = {
  type: "function",
  function: {
    name: PRACTICE_TOOL_NAME,
    description:
      "在练习文件夹里做事：列目录(list)、读文件(read)、建文件夹(mkdir)、写文本文件(write)。路径必须相对练习文件夹根。",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["list", "read", "mkdir", "write"], description: "要做的事" },
        path: { type: "string", description: "相对练习文件夹根的路径" },
        content: { type: "string", description: "write 时的文本内容" },
        overwrite: { type: "boolean", description: "write 时是否覆盖已有文件" },
      },
      required: ["action"],
    },
  },
} as const;

/** dot_recall 的工具声明：与插件工具同一个 schema（src/context/recall-tool.ts）。 */
export const RECALL_TOOL_DECL = {
  type: "function",
  function: {
    name: RECALL_TOOL_DEFINITION.name,
    description: RECALL_TOOL_DEFINITION.description,
    parameters: RECALL_TOOL_DEFINITION.parameters,
  },
} as const;

/** 每一步写进提示词时最多留多少字。12 步 × 90 字，约 1 千字，够模型认路又不撑爆。 */
const STEP_BRIEF_CHARS = 90;
/** 只带最后这么多步。更早的看里程碑小结。 */
const RECENT_STEPS_IN_PROMPT = 12;

function readJsonArtifact(db: LedgerDb, ref: string | null): Record<string, unknown> | null {
  if (ref === null) return null;
  try {
    const art = getArtifact(db, ref);
    if (!art.found || art.content == null) return null;
    const parsed = JSON.parse(String(art.content)) as unknown;
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function firstString(from: Record<string, unknown> | null | undefined, keys: string[]): string {
  if (from == null) return "";
  for (const key of keys) {
    const value = from[key];
    if (typeof value === "string" && value.trim() !== "") return value.trim().replace(/\s+/g, " ");
  }
  return "";
}

/** 一步干了什么：命令 / 路径 / 动作，失败再带上错误开头。 */
function stepBrief(db: LedgerDb, step: StepRow): string {
  const args = readJsonArtifact(db, step.args_ref);
  const res = readJsonArtifact(db, step.result_ref);
  const data = res === null ? null : (res["data"] as Record<string, unknown> | undefined) ?? null;
  const nested = args === null ? null : (args["params"] ?? args["args"]) as Record<string, unknown> | undefined;
  const action = firstString(args, ["action"]);
  const subject =
    firstString(data, ["cmd", "command"]) ||
    firstString(nested ?? null, ["cmd", "command", "path", "query", "url", "name"]) ||
    firstString(args, ["cmd", "command", "path"]);
  const out = firstString(data, ["stdout"]).slice(0, STEP_BRIEF_CHARS);
  const bits: string[] = [];
  if (action !== "" && subject !== "") bits.push(`${action} ${subject}`);
  else if (subject !== "") bits.push(subject);
  else if (action !== "") bits.push(action);
  if (out !== "") bits.push(`→ ${out}`);
  if (step.status !== "succeeded" && step.error !== null) bits.push(`✗ ${String(step.error).slice(0, 60)}`);
  return bits.join(" ").slice(0, STEP_BRIEF_CHARS * 2);
}

/**
 * 前面几轮做过的事。
 *
 * 为什么要有：批一张请示卡、或者进程崩过一次，任务都会**新开一轮**——模型手里的对话是空的，
 * 上一轮读过的文件、跑过的命令全忘了。2026-11-27 真机上就是这么白烧的：一个查代码的任务
 * 54 步全在读文件，批一次测试请示卡之后从第 1 步重新摸一遍。
 * 把最后几步的摘要喂回去，agent 才能接上，而不是重头再来。
 */
export function recentWorkText(db: LedgerDb, taskId: string): string {
  let steps: StepRow[] = [];
  try {
    steps = listSteps(db, taskId);
  } catch {
    return "";
  }
  if (steps.length === 0) return "";
  const tail = steps.slice(-RECENT_STEPS_IN_PROMPT);
  const lines = [
    `这个任务前面已经做了 ${steps.length} 步，最近 ${tail.length} 步是（已经成功过的别重做，接着往下做）：`,
  ];
  for (const s of tail) {
    const brief = stepBrief(db, s);
    lines.push(`  ${s.seq}. ${s.tool ?? s.kind} ${s.status}${brief === "" ? "" : `：${brief}`}`);
  }
  return lines.join("\n");
}

/**
 * 已批未用的审批单，点名让工人原样再调一次。
 *
 * 2026-12-17 真机实测：请示卡点同意后任务重排，本机工人新开一轮只带 task.intent，
 * 派发器拼的「这些动作已经有人批过了，原样再调一次」在 message 里没进本机工人
 * （zcode 工人能看到）。工人只看得到上一步的「awaiting_approval（pending）」和
 * 「别重复猛试」，于是换成 list 查一下就收工，批准的动作从没执行，任务还被判了 done。
 * 这里从账本把 approved/executing 的审批单写进系统提示词，补上同一句话。
 */
export function approvedApprovalsText(db: LedgerDb, taskId: string): string {
  let rows: ReturnType<typeof listOpenApprovals>;
  try {
    rows = listOpenApprovals(db, taskId).filter((a) => a.status === "approved" || a.status === "executing");
  } catch {
    return "";
  }
  if (rows.length === 0) return "";
  const lines = ["这些动作已经有人批过了，直接**原样再调一次**（不要换成别的动作、也不要先再查一遍）："];
  for (const a of rows) lines.push(`  · ${a.title}（批单 ${a.id}）`);
  lines.push("调完就把结果回报出来。");
  return lines.join("\n");
}

export function systemPrompt(
  db: LedgerDb,
  task: TaskRow,
  toolNames: string[],
  opts: { mainDelegateOnly?: boolean } = {},
): string {
  // 方案 B：主工人强制 delegate 模式（父工人没有真实手，必须先 delegate）。
  const delegateOnly = opts.mainDelegateOnly === true && toolNames.includes(DELEGATE_TOOL_NAME);
  let context = "";
  try {
    // 锚点 + 已结束里程碑的小结（src/context/inject.ts）。以前只放锚点，
    // 小结写进账本也没人读——这是「阶段小结」真正的消费点。
    context = buildInjection(db, { taskId: task.id }).text;
  } catch {
    context = ""; // 上下文拼不出来不耽误干活，但会少一句上下文
  }
  const recallHint =
    toolNames.includes(RECALL_TOOL_NAME)
      ? "8) 看到步骤号、明细哈希、或快照 id（snap_…）想看全文，用 dot_recall 按编号取；别自己猜内容。" +
        "上面的「最近几步」行首是序号（16、17…），直接把这个序号传给 dot_recall 的 step_id 就行，不要自己拼 step_16。"
      : "";
  // 技能库：584 条做法说明。只在真需要「怎么做」时提示，别让模型每步都先去查。
  const skillHint = toolNames.includes(SKILLBOOK_TOOL_NAME)
    ? "9) 这活像是别人已经总结过的做法（写文档、做图、发邮件、部署、数据分析之类）时，" +
      "先用 skillbook search 用**英文关键词**查一条，再 skillbook read 读正文照着做；" +
      "技能里的命令这台机器跑不了，只借做法。"
    : "";
  // 子工人（delegate）：只给父工人这一条。子工人自己的工具表里没有它，所以提示词里也不会出现。
  const delegateHint = delegateOnly
    ? "10) 你不能亲自执行，必须先 delegate：每次要查资料、改文件、跑命令、发消息、操作程序，都调 delegate 派给子工人。" +
      "brief 必须写清三件事：workspace（工作区路径）、做什么、怎么验收（做完怎么算成）；" +
      "子工人看不到你和用户的对话，brief 里写全上下文。子任务结论回来后你再决定下一步。"
    : toolNames.includes(DELEGATE_TOOL_NAME)
      ? "10) 有一块活边界清楚、能独立验收（例如「把某个文件改好并跑一遍它的测试」）时，用 delegate 交给子工人；" +
        "brief 写清做什么、做完怎么算成。子工人看不到你和用户的对话，别让它猜上下文。" +
        "子任务的结论会以一句话回到你这里，你再决定下一步。"
      : "";
  // 当前时间直接写进提示词：不然模型会为了「今天是几号」去开浏览器跑 new Date()（真机见过）。
  const nowText = new Date().toLocaleString("zh-CN", {
    hour12: false,
    timeZone: "Asia/Shanghai",
    weekday: "short",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
  // 任务契约（DesignAnything 的 task contract）：约束和交付物清单。
  let contractText = "";
  try {
    const contract = parseContract(task);
    if (contract !== null) {
      const lines: string[] = ["任务契约（约束和交付物）："];
      if (contract.goal !== "") lines.push(`目标：${contract.goal}`);
      for (const c of contract.constraints) {
        lines.push(`  约束[${c.severity}] ${c.id}：${c.description}（检查方式：${c.check}）`);
      }
      for (const d of contract.deliverables) {
        const extra =
          d.type === "check"
            ? `，必须用 exec 跑${d.cmd !== undefined && d.cmd !== "" ? `「${d.cmd}」` : "命令"}并且退出码 0${
                d.match !== undefined && d.match !== "" ? `，输出要匹配 /${d.match}/` : ""
              }`
            : "";
        // 内容要求写进提示词（2026-11-30 真机：契约只在结算时核对，工人不知道，
        // 写了骨架就收工，被打回两次还是写骨架）。
        const contentReq =
          d.type === "file" && (d.min_bytes !== undefined || (d.content_forbid !== undefined && d.content_forbid !== ""))
            ? `；内容要求：${d.min_bytes !== undefined ? `至少 ${d.min_bytes} 字节` : ""}${
                d.content_forbid !== undefined && d.content_forbid !== ""
                  ? `${d.min_bytes !== undefined ? "，" : ""}内容里不许出现匹配 /${d.content_forbid}/ 的占位文本`
                  : ""
              }`
            : "";
        lines.push(`  交付物 ${d.id}：${d.description}（类型：${d.type}，完成条件：${d.done_when}${extra}${contentReq}）`);
      }
      const next = nextDeliverable(db, task.id);
      if (next !== null) lines.push(`下一步：${next.guidance}`);
      lines.push("硬性要求：交付物必须用 files 的 write 真实写出文件（或用 exec 真实跑出结果），" +
        "只把内容说在回话里不算交付；结算会按契约逐项核对，缺一件任务就不算完成。");
      // 写文件的正确做法（2026-11-30 真机总结）：分片写——先写第一节带正文，
      // 后面每节用一次 write 把整篇（已有内容 + 新节）一次写全，不是只写新增的一段。
      lines.push("写文件的正确做法（重要）：先用一次 write 写出第一节（带正文，不要只写标题）；" +
        "之后每补一节，就用一次 write 把整篇内容（前面已写好的全部 + 新的一节）一次写全，" +
        "覆盖同一路径（传 overwrite=true）。不要写「待补」「占位」「TODO」这类骨架文字，" +
        "也不要分很多次只写一小段——每次 write 都要让文件更完整一步。写完最后一节再收工。");
      contractText = lines.join("\n");
    }
  } catch {
    contractText = ""; // 契约解析失败不耽误干活
  }

  // ── 分节：环境块 + 项目指示文件（移植自 ZCode context/sections）──────────────
  // 环境块含平台/Shell/git 快照（cmd.exe 提醒原样保留）；AGENTS.md 等项目指示
  // 带优先级声明注入。失败不影响主提示词。
  let sectionText = "";
  try {
    const workspace = workspaceFromDeclared(task);
    const env = buildEnvSection({ workspace });
    const instructions = renderInstructionAnnouncement(collectInstructionFiles(workspace));
    sectionText = [env, instructions].filter((part) => part !== "").join("\n\n");
  } catch {
    sectionText = "";
  }

  // 与直答共用同一份手目录 + 裁剪函数（工单 04）：只认目录里实际挂上的手。
  const mountedHandNames = new Set(clipHands("worker", toolNames).mountedHands.map((h) => h.name));
  const has = (name: string): boolean => mountedHandNames.has(name);
  const hasBrowser = has(CLEAN_BROWSER_TOOL_NAME) || has(LOGGED_BROWSER_TOOL_NAME);
  return [
    `${identityInjection("worker")[0]}规矩：`,
    `0) 现在是 ${nowText}（北京时间）。要算日期时间就按这个算，别为了问日期去开浏览器或桌面。`,
    `1) 只能用给你的工具（${toolNames.join(" / ")}）；没有工具能干的事，就在最后一句话里说清为什么干不了。`,
    "2) 每要调一次工具就只调一个，等结果回来再决定下一步。",
    "3) 觉得做完了就别再调工具，直接说结果：做成了什么、放在哪里。",
    "4) 不许编造结果：没做过的不要说做过。",
    "5) 给用户的话像给同事发微信：先说结论，再补一句关键细节；用短句；不写「已成功完成」「执行完毕」这类公文腔；" +
      "数字、路径、文件名原样保留；里程碑、步骤号、工具名这些内部术语不进给用户的回复，除非用户问；" +
      "发出去的话不用 markdown 排版（加粗、标题、列表符号都不用，聊天里是纯文本）；" +
      "说完结果就收，结尾不加「需要我帮你…吗」这类客服式问句，除非任务本身要求给选项。",
    "5.1) 用户先表达情绪（累、焦虑、烦），后面又问数据或要办事：先用半句接住情绪，再把事办完；纯情绪不查数据。",
    // 方案 B：主工人强制 delegate 模式——把「按手路由直接干活」整段换成强制规则。
    ...(delegateOnly
      ? [
          "6) 强制 delegate 模式：你不能亲自执行，必须先 delegate 把活派给子工人。",
          "   · brief 写清三件事：workspace（工作区路径）、做什么、怎么验收（做完怎么算成）。",
          "   · 子工人看不到你和用户的对话，brief 里写全上下文；一块活派一个子任务，互相独立的可以同时派。",
          "   · 子任务结论回来后核对是否达到验收标准；没达到就再派子任务补做，不要自己动手。",
          "7) 子任务里的点击、输入、提交会出请示卡等人点同意；回的是 awaiting_approval，不是失败，别重复猛试。",
        ]
      : [
          "6) 按任务挑对手，不要一律用 practice：",
    ...(has(TODO_RULES_TOOL_NAME)
      ? [
          "   · 用户在陈述长期口径（以后 / 每次都 / 长期：什么事要提醒、什么不用提醒、哪个群先忽略）→ todo_rules：" +
            "先 show 看现状，再 update 提交改动（会出请示卡）。出卡后本轮就结束，不要重复调用；" +
            "批准后系统会重排任务，届时直接重发同一次 update，不要再 show；" +
            "文件写进去之后才回「已记下」，没写进去不许说记下了。" +
            "一次性的、带具体日期的提醒不写口径。show 的内容只用于核对改动，不要复述到给用户的回话里。",
        ]
      : []),
    ...(hasBrowser
      ? [
          "   · 打开网页、搜索、看页面内容、点网页上的按钮、填表单、截图 → clean_browser（不需要登录）或 logged_browser（要你已经登录的网站）",
        ]
      : []),
    ...(has(DESKTOP_TOOL_NAME) ? ["   · 点桌面上别的程序、往别的程序里打字、看窗口 → desktop"] : []),
    ...(has(WECHAT_TOOL_NAME) ? ["   · 读微信消息、按名字找会话、发微信 → wechat（发消息会出请示卡）"] : []),
    ...(has(FEISHU_TOOL_NAME)
      ? [
          "   · 看飞书日历/日程、建日程、取消日程、把截图/文件发到用户飞书 → feishu（建和取消、发图片/文件都会出请示卡；",
          "     发图片用 send_image、发文件用 send_file，params 里给 path；只发用户本人，不能指定别人）",
        ]
      : []),
    ...(has(PHONE_TOOL_NAME)
      ? ["   · 读手机上的屏幕文字、应用列表、最近通知/通知历史、通话状态、公共目录文件列表 → phone（只读，直接做）"]
      : []),
    ...(has(PHONE_TASK_TOOL_NAME)
      ? [
          "   · 让手机去做事（打开应用、操作界面）、看/等/回答/取消手机任务、调音量/亮度/自动亮度/声音模式/勿扰/热点/手电/息屏时间/媒体控制、设闹钟/定时 → phone_task：",
          "     list/status/wait 只读直接做；run/answer/steer/cancel 先过模型审批员，安全且非不可逆就自动同意，不可逆/影响大或模型没结论、审批不可用时出请示卡；确定性写动作（set_volume/set_brightness/set_auto_brightness/set_sound_mode/set_dnd/set_hotspot/set_flashlight/set_screen_timeout/media_control/set_alarm/set_timer）一次调言出 MCP 做完并读回核验，也走同一套模型审批员；手机上付款、确认类步骤留在手机上，远程不能批准。",
          "     出卡后本轮就结束，不要重复调用；批准后系统会重排任务，届时直接重发同一次调用，不要换成 list 查一遍。",
        ]
      : []),
    ...(has(LOCALMCP_TOOL_NAME)
      ? [
          "   · 让本机 ZCode（写代码/改项目/跑命令）干活 → localmcp：agents 看可用引擎和会话，dispatch 派活（必填 prompt，可带 cwd/title/session），result 查进度和结果，cancel 取消。",
        ]
      : []),
    ...(has(FILES_TOOL_NAME)
      ? ["   · 在真实位置（桌面 / 文档 / 下载 / 图片 / 任务里点名的路径）建目录、写文件、读文件 → files，path 写名字就行"]
      : []),
    ...(has(PRACTICE_TOOL_NAME) ? ["   · 只往练习文件夹里放东西 → practice"] : []),
    ...(has(PRACTICE_TOOL_NAME) && has(FILES_TOOL_NAME)
      ? ["   · 任务是真实位置（桌面/文档/下载/图片）的活时，不许用 practice 假装做完：往练习夹里建等于没做，2026-11-25 真机上就是这么「建好了」但桌面上什么都没有的。"]
      : []),
    ...(has(BASH_TOOL_NAME)
      ? [
          "   · 要写脚本、造工具、跑管道/重定向/任意 shell 命令 → bash（bash -lc，在工作区里执行；" +
            "支持 heredoc、python/node、自己写的脚本；Windows 上别用 chmod，用 bash 脚本.sh / python 脚本.py 运行；删除/装软件/改权限会被闸门直接拒）。",
        ]
      : []),
    ...(has(FILES_TOOL_NAME) ? ["   · 读代码、写代码、改配置、看项目文件 → 一律用 files 的 read / write / list。"] : []),
    ...(has(FILES_TOOL_NAME) && hasBrowser
      ? [
          "     不要用浏览器打开本地文件（file: 协议被拦），不要用桌面截图看代码——2026-11-26 真机上工人",
          "     读完目录后去开浏览器和桌面想「看一眼代码」，browser 报 file: 被拦、desktop 超时，白花 6 步。",
        ]
      : []),
    ...(has(EXEC_TOOL_NAME) || has(BASH_TOOL_NAME)
      ? [
          "     只读分析代码时，用 exec 的 cat / rg / sed 看就行；真正要跑脚本、造工具或执行代码就用 bash（同样过闸门）。",
          "     别用 node -e 或 python -c 动态执行源码——那会被判成执行性动作弹审批，命令里带 dot 路径时还会被直接拒（2026-11-30 真机）。",
        ]
      : []),
    "7) 点击、输入、提交这类动作会出请示卡等人点同意；回的是 awaiting_approval，不是失败，别重复猛试。",
    `7.1) 有专用的手就直接用它，不要绕路：任务说飞书就调 feishu，说微信就调 wechat，说文件就调 files${has(PHONE_TASK_TOOL_NAME) ? "，说手机就调 phone（只读）或 phone_task（让手机做事）" : ""}${has(LOCALMCP_TOOL_NAME) ? "，要本机引擎（ZCode）写代码/改项目/跑命令就调 localmcp" : ""}。`,
    "     不要为了「先看一眼」去开浏览器或桌面——2026-11-25 真机上，建一条飞书日程之前先开了干净浏览器和桌面，" +
      "多走 3 步、耗了两分钟，什么也没查到。",
    "7.2) 某只手回了「没权限/干不了/被拒」，就照实说并把原话带回来，不要换一只不相干的手绕过去。",
    "   · 任务说日程/日历：只查飞书日历并整理结果，查完就收工；不要为了补全去翻企微/微信/邮箱/文件里的聊天和邮件，除非任务明确要求看消息、邮件或待办。",
    "   · 只读收集类任务：按任务点名的来源查一遍就够，不要拿「今天/会议/下午/上午」这类关键词在企微/微信里穷举搜索。",
    "7.3) 用 files / practice 的 mkdir、write 时 path 必须给（相对工作区的名字，例如 \"dot-验收文件夹\"）。" +
      "只发 {\"action\":\"mkdir\"} 会被拒；被拒一次就补上 path 再调，别原样重发。",
        ]),
    recallHint,
    skillHint,
    delegateHint,
    UNTRUSTED_RULE,
    "",
    context === "" ? "" : `当前任务上下文：\n${context}`,
    approvedApprovalsText(db, task.id),
    recentWorkText(db, task.id),
    contractText,
    sectionText === "" ? "" : `── 环境 ──
${sectionText}`,
  ]
    .filter((line) => line !== "")
    .join("\n");
}

/**
 * 子任务终态失败时，把失败原因沉成一条 task 记忆，供下次父工人开工前
 * buildMemoryContext() 按任务意图检索注入。动态 import 避免与 memory 模块循环依赖；
 * 整段吞异常——记忆写不成绝不能影响父对话的返回文案。
 */
/**
 * 安全收口：brief/error 里可能有绝对路径的用户名、token、密码。
 * 记忆是长期沉淀的，写进去之前先抹掉这些，别把凭据带进下一天的上下文。
 */
function scrubDelegateText(text: string): string {
  return text
    .replace(/([A-Za-z]:\\Users\\)[^\\\s"'，。；：]+/gi, "$1<用户>")
    .replace(/([\/]Users\/)[^\/\s"'，。；：]+/gi, "$1<用户>/")
    .replace(/([\/]home\/)[^\/\s"'，。；：]+/gi, "$1<用户>/")
    .replace(/\bBearer\s+\S+/gi, "Bearer <已脱敏>")
    .replace(/\b(token|api[_-]?key|password|secret|passwd)\s*[=:]\s*\S+/gi, "$1=<已脱敏>")
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, "<已脱敏>");
}

async function rememberDelegateFailure(
  brief: string,
  errorText: string,
  log: (level: "info" | "warn" | "error", message: string) => void,
): Promise<void> {
  try {
    const { getMemoryStore } = await import("../memory/index.ts");
    const cleanBrief = scrubDelegateText(brief.replace(/\s+/g, " ").trim());
    // 先按 200 字截断再拼，避免把整段命令输出带进记忆。
    const cleanError = scrubDelegateText(errorText.replace(/\s+/g, " ").trim().slice(0, 200));
    const content = `派子任务失败：${cleanBrief.slice(0, 120)}；原因：${cleanError}`;
    // scope 只放够命中的关键词：英文单词/路径段、中文连续 2~6 字片段，去重后最多 5 个。
    const keywords: string[] = [];
    const push = (word: string): void => {
      const w = word.toLowerCase();
      if (w.length >= 2 && w.length <= 24 && !keywords.includes(w)) keywords.push(w);
    };
    for (const seg of cleanBrief.split(/[\s,.;:!?，。；：！？、/\\|]+/)) {
      if (/^[\p{Script=Han}]+$/u.test(seg)) {
        // 中文串切成 4 字窗口（步长 4，窗口 6 保证相邻窗口有重叠，覆盖所有连续片段）。
        for (let i = 0; i < seg.length; i += 4) push(seg.slice(i, i + 6));
      } else {
        push(seg);
      }
    }
    getMemoryStore().add("task", content, {
      scope: keywords.slice(0, 5),
      confidence: 0.5,
      source: "delegate",
    });
  } catch {
    log("warn", "子任务失败记忆没写成");
  }
}

/** 后台子任务终态收口：把已失败的后台任务也沉一条记忆（和同步子任务同口径）。
 *  只处理 run.outcome 已落且尚未记过的地方，by run 标记防重复；停掉的任务不算失败。 */
async function rememberBackgroundFailures(
  runs: Map<string, BackgroundChildRun>,
  remembered: WeakSet<BackgroundChildRun>,
  log: (level: "info" | "warn" | "error", message: string) => void,
): Promise<void> {
  for (const run of runs.values()) {
    if (run.outcome === undefined || run.outcome.status === "ok" || run.aborted || remembered.has(run)) continue;
    remembered.add(run);
    await rememberDelegateFailure(run.description, run.outcome.error ?? "没有结论", log);
  }
}

/**
 * 后台子任务终态收口：撤掉它要出来的请示卡（后台没人守，卡留着也没人点），
 * 再把账本任务落到 done/failed。缺任何一步，子任务会永远挂在 awaiting_approval/running，
 * 父对话那边却已经收到终态通知——2026-12-02 真机验证时实测到 5 个子任务停在 awaiting_approval。
 */
export function closeBackgroundChild(
  db: LedgerDb,
  childId: string,
  status: "completed" | "failed" | "killed",
  errorText: string | undefined,
  log: (level: "info" | "warn" | "error", message: string) => void,
  conclusion?: string,
): void {
  try {
    for (const apv of listOpenApprovals(db, childId)) {
      if (revokeApproval(db, apv.id, "子任务没人守着，卡已撤回")) {
        log("info", `子任务 ${childId} 的请示卡 ${apv.id} 已撤回（后台路径）`);
      }
    }
  } catch (err) {
    log("warn", `清理后台子任务 ${childId} 的请示卡失败：${(err as Error).message}`);
  }
  try {
    setTaskState(db, childId, status === "completed" ? "done" : "failed", {
      reason:
        status === "completed"
          ? `后台子任务做完${conclusion !== undefined && conclusion.trim() !== "" ? `：${conclusion.trim().slice(0, 1200)}` : ""}`
          : status === "killed"
            ? "后台子任务被停止"
            : `后台子任务失败：${errorText ?? "没有结论"}`,
      blocked_on: null,
      expect: ["queued", "running", "awaiting_approval", "paused"],
    });
  } catch (err) {
    log("warn", `后台子任务 ${childId} 收尾失败：${(err as Error).message}`);
  }
}

/**
 * R1：单次 run 的计数器与判据承载。
 * 状态按 run 建、绝不提到实例（见 runLoop 里「两张表不能提到实例上」的注释）——
 * 工厂每次调用都开一份全新状态，结构性保证「跨 run 不累积」。
 */
interface RunBookkeeping {
  /** true=本次 run 已经执行过（去重键已存在）。 */
  markExecuted(dedupeKey: string): boolean;
  wasExecuted(dedupeKey: string): boolean;
  /** 只在第一次调用返回 true（之后不再重复提醒）。 */
  markMidRunNudge(): boolean;
  nudgeState(): boolean;
  pushback(kind: "noAction" | "noWrite"): { count: number; lastChance: boolean };
  pushbackCount(kind: "noAction" | "noWrite"): number;
}

function createRunBookkeeping(): RunBookkeeping {
  const executedThisRun = new Set<string>();
  let midRunNudgeDone = false;
  let noActionPushbacks = 0;
  let noWritePushbacks = 0;
  return {
    markExecuted(dedupeKey) {
      if (executedThisRun.has(dedupeKey)) return true;
      executedThisRun.add(dedupeKey);
      return false;
    },
    wasExecuted(dedupeKey) {
      return executedThisRun.has(dedupeKey);
    },
    markMidRunNudge() {
      if (midRunNudgeDone) return false;
      midRunNudgeDone = true;
      return true;
    },
    nudgeState() {
      return midRunNudgeDone;
    },
    pushback(kind) {
      if (kind === "noAction") {
        const count = noActionPushbacks + 1;
        noActionPushbacks = count;
        return { count, lastChance: count >= NO_ACTION_PUSHBACK_LIMIT };
      }
      const count = noWritePushbacks + 1;
      noWritePushbacks = count;
      return { count, lastChance: count >= NO_ACTION_PUSHBACK_LIMIT };
    },
    pushbackCount(kind) {
      return kind === "noAction" ? noActionPushbacks : noWritePushbacks;
    },
  };
}

/**
 * R9a：工具执行前的一票否决（方案 B 强制 delegate + 任务白名单）。
 * 只返回「拒绝」判定；落账、喂回给模型、continue 由调用侧统一处理。
 */
function preExecutionRefusal(
  call: ToolCallRequest,
  input: {
    isSub: boolean;
    mainDelegateOnly: boolean;
    names: string[];
    allowedTools: string[] | null;
  },
): { code: "bad_action"; rule: "main_delegate_only" | "task_tool_whitelist"; text: string } | null {
  if (!input.isSub && input.mainDelegateOnly && !input.names.includes(call.name)) {
    return {
      code: "bad_action",
      rule: "main_delegate_only",
      text: `主工人不能亲自执行：${call.name} 不在你的工具表里（可用的只有 ${input.names.join(" / ")}）。请改用 delegate 把这块活派给子工人。`,
    };
  }
  if (input.allowedTools !== null && !input.allowedTools.includes(call.name)) {
    return {
      code: "bad_action",
      rule: "task_tool_whitelist",
      text: `本任务不允许使用 ${call.name}；只允许用：${input.allowedTools.join(" / ")}。请改用允许的工具。`,
    };
  }
  return null;
}

/**
 * 造一个本机工人通道。形状与 `PluginRuntimeLike["subagent"]` 一致。
 */
export function createLocalWorkerRuntime(deps: LocalWorkerDeps): {
  run(params: { sessionKey?: string; message: string; extraSystemPrompt?: string; idempotencyKey?: string }): Promise<{ runId: string }>;
  waitForRun(params: { runId: string; timeoutMs?: number }): Promise<{ status: "ok" | "error" | "timeout"; error?: string }>;
  cancel(params: { runId: string }): void;
} {
  const log = deps.logger ?? (() => {});
  const backgroundNotifyWaitMs = deps.backgroundNotifyWaitMs ?? BACKGROUND_NOTIFY_WAIT_MS;
  const complete = deps.complete ?? createPoolModelComplete(deps.config, deps.model ?? DEFAULT_MODEL, deps.poolEndpoint);
  // 按档位挑模型：同一个模型只建一次客户端；测试注入 complete 时一律用注入的。
  const completesByModel = new Map<string, ModelComplete>();
  // 实际调用路径也过清单校验（B1）：坏 id 在这里就换回出厂值，池客户端拿到的 model 一定是好的。
  function createModelRouter() {
    // 按档位挑模型：同一个模型只建一次客户端；测试注入 complete 时一律用注入的。
    const modelForDetailed = (profile: string | null | undefined) => {
      const fallback = deps.model ?? DEFAULT_MODEL;
      if (deps.complete !== undefined) {
        return { model: fallback, tier: null, source: "injected" as const, invalid: [] as string[], invalidValues: {} as Record<string, string> };
      }
      // 三档映射优先读 ~/.allbot/dot/models.json（20 秒缓存），读不到回退出厂常量；
      // 值不在 allbot.json 清单里 → 该档回退出厂值，档位名进 invalid。
      return resolveProfileModelDetailed(profile ?? "balanced", {
        fallback,
        availableIds: "auto",
        ...(deps.tierMapPath === undefined ? {} : { path: deps.tierMapPath }),
        ...(deps.allbotConfigPath === undefined ? {} : { allbotPath: deps.allbotConfigPath }),
      });
    };
    const modelFor = (profile: string | null | undefined): string => modelForDetailed(profile).model;
    const completeFor = (profile: string | null | undefined): ModelComplete => {
      if (deps.complete !== undefined) return deps.complete;
      const fallback = deps.model ?? DEFAULT_MODEL;
      const model = modelFor(profile);
      if (model === fallback) return complete;
      let picked = completesByModel.get(model);
      if (picked === undefined) {
        picked = createPoolModelComplete(deps.config, model, deps.poolEndpoint);
        completesByModel.set(model, picked);
      }
      return picked;
    };
    return { detailed: modelForDetailed, modelFor, completeFor };
  }
  const { detailed: modelForDetailed, modelFor, completeFor } = createModelRouter();
  const maxSteps = deps.maxSteps ?? DEFAULT_MAX_STEPS;
  // D5b（N1）：后台队列的并行上限声明在闭包层——`runLoop` 的 `StartQueue`（收工 tail 也要用）
  // 与 `runDelegate` 的回执数字都取它，不能各自写死常量。
  const backgroundStartLimit = deps.config.dispatch.background_max_parallel;
  // D5a：delegate 的说明书按配置生成（默认规则改了，说明文字跟着变）。
  const delegateToolDecl = buildDelegateToolDecl(deps.config.dispatch.delegate_default_background);
  // 方案 B：主工人强制 delegate 模式。默认 false，与今天逐字一致。
  const mainDelegateOnly = deps.config.dispatch.main_delegate_only === true;
  const runs = new Map<string, LocalRun>();
  /** 后台子任务失败记忆去重：同一个 run 的终态只沉一条。 */
  const backgroundFailureRemembered = new WeakSet<BackgroundChildRun>();
  let seq = 0;

  // 三只手 + 练习手：模型看见的工具表由这里决定。
  const extraHands = deps.extraHands ?? [];
  const handByName = new Map<string, HandToolSpec>();
  for (const hand of extraHands) handByName.set(hand.name, hand);
  // dot_recall 是读账本的工具（不是一只手：不判档、不落步骤），单独一列放。
  const enableRecall = deps.enableRecall === true;
  // skillbook 和 dot_recall 一样是只读工具，不是手（不判档、不落步骤）。
  const enableSkills = typeof deps.skillIndexPath === "string" && deps.skillIndexPath !== "";
  const skillCache: { index?: import("../skills/index.ts").SkillIndex | null } = {};
  // 三只手 + 练习手：模型看见的工具表由这里决定。
  function buildToolSurface() {
    const skillbookDecl = enableSkills
      ? {
          type: "function",
          function: {
            name: SKILLBOOK_TOOL_DEFINITION.name,
            description: SKILLBOOK_TOOL_DEFINITION.description,
            parameters: SKILLBOOK_TOOL_DEFINITION.parameters,
          },
        }
      : null;
    const toolDecls: unknown[] = [
      PRACTICE_TOOL_DECL,
      ...(enableRecall ? [RECALL_TOOL_DECL] : []),
      ...(skillbookDecl === null ? [] : [skillbookDecl]),
      ...extraHands.map((hand) => ({
        type: "function",
        function: { name: hand.name, description: hand.description, parameters: hand.parameters },
      })),
    ];
    const toolNames = [
      PRACTICE_TOOL_NAME,
      ...(enableRecall ? [RECALL_TOOL_NAME] : []),
      ...(enableSkills ? [SKILLBOOK_TOOL_NAME] : []),
      ...extraHands.map((hand) => hand.name),
    ];
    // 工具目录搜索（移植自 ZCode 的 ToolSearch）：工具数超过阈值才挂 tool_search。
    // 当前工具面 ~10 个，休眠——机制与测试先落地，目录涨上去之前行为不变。
    // 主工人强制 delegate 模式不挂 tool_search：它的目录含全部手，挂上等于把真实手泄露给主工人。
    const toolSearchEnabled =
      !mainDelegateOnly &&
      shouldEnableToolSearch([...toolNames, DELEGATE_TOOL_NAME, SUBAGENT_SEND_TOOL_NAME, SUBAGENT_STOP_TOOL_NAME]);
    const toolSearchDecls = [...toolDecls, delegateToolDecl, SUBAGENT_SEND_TOOL_DECL, SUBAGENT_STOP_TOOL_DECL] as unknown as ToolDeclarationLike[];
    /** 父工人能用的工具表（比子任务多的：delegate + 后台子任务的管理工具 [+ tool_search]）。 */
    const parentDecls: unknown[] = mainDelegateOnly
      ? [
          // 方案 B：主工人只派活，不给任何真实手；只保留只读的 recall / skillbook。
          ...(enableRecall ? [RECALL_TOOL_DECL] : []),
          ...(skillbookDecl === null ? [] : [skillbookDecl]),
          delegateToolDecl,
          SUBAGENT_SEND_TOOL_DECL,
          SUBAGENT_STOP_TOOL_DECL,
        ]
      : [
          ...toolDecls,
          delegateToolDecl,
          SUBAGENT_SEND_TOOL_DECL,
          SUBAGENT_STOP_TOOL_DECL,
          ...(toolSearchEnabled ? [TOOL_SEARCH_DECL] : []),
        ];
    const parentNames: string[] = mainDelegateOnly
      ? [
          ...(enableRecall ? [RECALL_TOOL_NAME] : []),
          ...(enableSkills ? [SKILLBOOK_TOOL_NAME] : []),
          DELEGATE_TOOL_NAME,
          SUBAGENT_SEND_TOOL_NAME,
          SUBAGENT_STOP_TOOL_NAME,
        ]
      : [
          ...toolNames,
          DELEGATE_TOOL_NAME,
          SUBAGENT_SEND_TOOL_NAME,
          SUBAGENT_STOP_TOOL_NAME,
          ...(toolSearchEnabled ? [TOOL_SEARCH_TOOL_NAME] : []),
        ];
    /**
     * explore 只读代理的工具面：与常规子工人同一套（含 files / exec 的真实手），
     * 但判档换成只读包装——tier ≥ 2 的动作（写文件、mkdir、提交类）一律拒。
     * 2026-11-29 dogfooding 修正：原来只给 practice/recall/skillbook，explore
     * 连 docs 的 files read 都做不了，探查代理名存实亡。读动作（files read /
     * rg / git status）是 1 档照常放行，写动作由包装判档拦下。
     */
    // explore 只读代理里不给 todo_rules：makeExploreJudge 会把 show 也判 deny，
    // 手里的 adjustVerdict 降不回来；按设计「explore 里不要用」直接从工具面摘掉。
    const readOnlyDecls: unknown[] = toolDecls.filter(
      (t) => (t as { function?: { name?: string } }).function?.name !== TODO_RULES_TOOL_NAME,
    );
    const readOnlyNames: string[] = toolNames.filter((name) => name !== TODO_RULES_TOOL_NAME);
    return { toolDecls, toolNames, toolSearchDecls, parentDecls, parentNames, readOnlyDecls, readOnlyNames };
  }
  const { toolDecls, toolNames, toolSearchDecls, parentDecls, parentNames, readOnlyDecls, readOnlyNames } = buildToolSurface();
  /**
   * 「换只手也没用」的硬失败：权限不够、被拒、要人接管、任务已经不在。
   * 遇到这些就别再试别的工具了 —— 2026-11-25 真机：飞书报没权限之后，
   * 工人又去开桌面和浏览器折腾了 6 步，最后还是失败，白花两分钟。
   */
  const HARD_FAIL_CODES = new Set([
    "scope_missing",
    "denied",
    "human_required",
    "captcha_handoff",
    "identity_missing",
    "practice_root_missing",
    "workspace_missing",
    "auth_failed",
    // 人在用电脑 / 拿不到控制权：换只手也没用，而且不是任务的错。
    "user_control",
    "control_unavailable",
    // 认领时的 epoch 已落后：旧会话写的步骤被账本 fencing 拒收，继续跑只会重复动作。
    "stale_run",
  ]);

  /**
   * 「同一个错误码连击」不适用的码：这些不是模型做法错，是外部状态没就绪
   * （等人在界面点审批、电脑被别人占着）。连到 5 次就把任务停掉，等于把请求丢掉。
   */
  const STREAK_EXEMPT = new Set([
    "awaiting_approval",
    "approval_pending",
    "approval_expired",
    "user_control",
    "control_unavailable",
  ]);

  // 「原地打转」的两张表（seenCalls / lastResults）在 runLoop 里按**每一次 run** 建。
  // 绝不能提到这里：这里是整个运行时实例一份，网关是长驻进程，表会跨任务累积。
  // 2026-11-26 真机（gateway-concurrency-1126-060316）就是这个漏法：六个任务同时要
  // practice({"action":"list"})，先跑的那个把 digest 记成 1，后面的任务第 1 步就被判
  // 「重复，没再执行」——不执行、不落步骤、还把前一个任务的结果回给它。
  // 结果是 task_8cc94de9 / task_585a5ed9 账本 0 步（no_steps 判失败），
  // 模型拿不到真结果，就自己编了一套目录内容。

  /** 把模型给的工具参数解析成对象；解析不了就当空参数（让手自己报「动作不支持」）。 */
  function argsOf(call: ToolCallRequest): Record<string, unknown> {
    try {
      const parsed = JSON.parse(call.arguments === "" ? "{}" : call.arguments);
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // 落到下面
    }
    return {};
  }

  async function executePractice(taskId: string, call: ToolCallRequest, handDeps: LocalWorkerDeps["handDeps"] = deps.handDeps): Promise<HandOutcome> {
    const args = argsOf(call);
    return await runPracticeHand(
      {
        db: deps.db,
        config: deps.config,
        ...handDeps,
        logger: log,
      },
      {
        // toolCallId 必须传：身份表是「一次调用登记一次、取用即删」，
        // 不传就等于没登记过 → 一律 identity_missing（2026-11-25 真机：加了 identity 之后
        // 练习手全挂，就是因为这里原来没带调用号）。
        toolCallId: call.id,
        // 没有身份表 = 脚本直接调用这条路径，必须显式给 taskId（src/hands/hand.ts:169）
        taskId,
        action: typeof args["action"] === "string" ? args["action"] : undefined,
        path: typeof args["path"] === "string" ? args["path"] : undefined,
        content: typeof args["content"] === "string" ? args["content"] : undefined,
        overwrite: args["overwrite"] === true,
      },
    );
  }

  /** 非练习手：把原始参数原样交给那只手（它自己白名单裁剪），taskId 显式给。 */
  async function executeHand(
    hand: HandToolSpec,
    taskId: string,
    call: ToolCallRequest,
    overrides?: { judge?: (input: GateInput) => TierVerdict },
  ): Promise<HandOutcome> {
    const args = argsOf(call);
    const nested = args["params"];
    // 参数有两种写法，两种都认（2026-11-27 实测踩到）：
    //   desktop/browser 的手参数 schema 里就是 `params: {...}`，模型照抄；
    //   但模型给 exec 这种新手时会直接写顶层 `{"cmd":"node --test"}`，
    //   而这里原来只转交 `args["params"]`，于是 req.params 是空的，
    //   手报「exec 需要 cmd」，工人连试 8 次都一样。
    // 口径：顶层键先铺平，嵌套 params 覆盖同名键（嵌套更具体）。
    const flat: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(args)) {
      // action / path / content / overwrite 已经单独转交了，别再塞进 params（会重复、也会让手看见两份）。
      if (key === "params" || key === "action" || key === "path" || key === "content" || key === "overwrite") continue;
      flat[key] = value;
    }
    return await hand.run(
      {
        toolCallId: call.id,
        taskId,
        action: typeof args["action"] === "string" ? args["action"] : undefined,
        // path / content / overwrite 必须转交：2026-11-25 真机上它们全被丢在这里，
        // files 手拿到的是「mkdir 但没有 path」，于是任务反复 bad_path 最后判失败。
        path: typeof args["path"] === "string" ? args["path"] : undefined,
        content: typeof args["content"] === "string" ? args["content"] : undefined,
        overwrite: args["overwrite"] === true,
        params:
          nested !== null && typeof nested === "object" && !Array.isArray(nested)
            ? { ...flat, ...(nested as Record<string, unknown>) }
            : flat,
      },
      overrides,
    );
  }

  /** dot_recall：只读账本，不落步骤（它不是一只「手」，没有副作用，所以不走七步壳）。 */
  function executeRecall(taskId: string, call: ToolCallRequest): HandOutcome {
    // 2026-12-09 真机：模型照着 recentWorkText 的行首序号喊 dot_recall("step_16")，
    // 而账本里的步骤 id 是 step_<hash>，于是连踩 5 次「没有这一步：step_16」。
    // 这里把「纯序号」的写法（16 / step_16 / step-16 / #16）解析成本任务的第 N 步。
    const args = argsOf(call);
    const raw = typeof args["step_id"] === "string" ? args["step_id"].trim() : "";
    const seqMatch = /^(?:step[_-]?|#)?(\d{1,6})$/i.exec(raw);
    if (seqMatch !== null) {
      const wanted = Number(seqMatch[1]);
      try {
        const hit = listSteps(deps.db, taskId).find((s) => s.seq === wanted);
        if (hit !== undefined) args["step_id"] = hit.id;
      } catch { /* 读不到步骤就按原样交给 recall，让它回可读错误 */ }
    }
    const result = executeRecallTool(deps.db, { taskId, args });
    return {
      ok: result.ok,
      code: result.ok ? "ok" : "failed",
      text: result.text,
      taskId,
      stepId: null,
      approvalId: null,
      tier: RECALL_TIER,
      rule: "read_only",
      sideEffect: "safe",
      resultRef: result.ref,
      snapshotRef: null,
    };
  }

  /** skillbook：只读技能库，不落步骤（和 dot_recall 一个待遇）。 */
  function executeSkillbookCall(taskId: string, call: ToolCallRequest): HandOutcome {
    const result = executeSkillbook({ indexPath: deps.skillIndexPath ?? "", cache: skillCache }, argsOf(call));
    return {
      ok: result.ok,
      code: result.ok ? "ok" : "failed",
      text: result.text,
      taskId,
      stepId: null,
      approvalId: null,
      tier: 1,
      rule: "read_only",
      sideEffect: "safe",
      resultRef: null,
      snapshotRef: null,
    };
  }

  /**
   * 手在**动手之前**就拒了（身份 / 任务 / 动作归一化 / 闸门 / 审批 / 单例锁）时，
   * 账本里一行都没有（src/hands/hand.ts 的壳只在第 5 步之后记账）。
   * 工人在自己这一侧补一条（成功记 succeeded、没执行记 skipped），回给模型的正文原样进 artifacts。
   *
   * 为什么必须补（2026-11-26 真机）：files 因为工作区没声明被拒，账本 0 步，
   * 任务结论写成「一步都没做（no_steps）」，把「工作区没声明」这个真原因盖掉了；
   * 18 步 practice / 0 步 files 的任务也一样——不是没调过 files，是调了没落账。
   *
   * 只补「手没记过账」的那些（outcome.stepId === null），手自己记过的绝不重复记。
   * 补账失败只记日志，绝不让它打断工人循环。
   */
  function recordCallStep(task: TaskRow, call: ToolCallRequest, outcome: HandOutcome, step: number): string | null {
    const sideEffect =
      outcome.sideEffect === "safe" || outcome.sideEffect === "replayable" || outcome.sideEffect === "unknown"
        ? outcome.sideEffect
        : "unknown";
    try {
      const argsArtifact = putArtifact(
        deps.db,
        JSON.stringify({
          worker: "local",
          tool: call.name,
          tool_call_id: call.id,
          step_no: step,
          args: argsOf(call),
          refused_before: outcome.code,
        }),
      );
      const row = beginStep(deps.db, {
        task_id: task.id,
        milestone_id: task.milestone_id,
        run_epoch: task.run_epoch,
        kind: "tool",
        tool: call.name,
        // 主题键带上调用号：手那条步骤不存在，这条不能被崩溃恢复误当成「同一步已成功」。
        subject_key: computeSubjectKey(task.id, `${call.name}@${call.id}`, { step_no: step }),
        side_effect: sideEffect,
        tier: outcome.tier ?? 1,
        args_ref: argsArtifact.hash,
        session_key: `task:${task.id}`,
      });
      const resultArtifact = putArtifact(
        deps.db,
        JSON.stringify({
          ok: outcome.ok,
          code: outcome.code,
          error_code: outcome.errorCode ?? null,
          tier: outcome.tier,
          rule: outcome.rule,
          text: outcome.text,
        }),
      );
      endStep(deps.db, row.id, {
        // 记 skipped 而不是 failed：这一步**没有动过手**，而且「被拒一次补上 path 再调」
        // 是正常的（提示词就是这么教模型的）。记 failed 会让 settleTask 把
        // 「重试后做成了」的任务判成失败（src/dispatch/settle.ts:123 按全任务步数统计）。
        // 原因照样写进 error 列 + 结果 artifact，所以账本里看得见为什么没做。
        status: outcome.ok ? "succeeded" : "skipped",
        ...(outcome.ok ? {} : { error: `${outcome.code}: ${outcome.text}`.slice(0, 500) }),
        result_ref: resultArtifact.hash,
      });
      return row.id;
    } catch (err) {
      log("warn", `工人（${task.id}）第 ${step} 步补记账本失败：${(err as Error).message}`);
      return null;
    }
  }

  /** 记一轮用量（预算八成的分子）；记不了只记日志，不影响干活。 */
  function noteUsage(taskId: string, turn: ModelTurn, model: string): void {
    if (turn.usage === undefined || deps.onUsage === undefined) return;
    try {
      // 记的是这一轮实际用的模型（按档位选过），不是缺省那一个——不然账本上的用量对不上账。
      deps.onUsage({ taskId, model, usage: turn.usage });
    } catch (err) {
      log("warn", `用量记账失败（${taskId}）：${(err as Error).message}`);
    }
  }

  /**
   * 状态闸：暂停/终态的任务立刻停当前循环。
   * awaiting_approval 不拦——审批中的模型还要按既有语义收工。
   */
  function stateGate(taskId: string): { status: "error"; error: string } | null {
    let fresh: TaskRow | null;
    try {
      fresh = getTask(deps.db, taskId) ?? null;
    } catch {
      return null; // 账本读不到不挡干活
    }
    if (fresh !== null && ["paused", "done", "failed", "cancelled"].includes(fresh.state)) {
      const error = `任务已${fresh.state}（${fresh.state_reason ?? "无原因"}），停止本轮`;
      log("warn", `工人（${taskId}）${error}`);
      return { status: "error", error };
    }
    return null;
  }

  /**
   * 预算闸已取消（2026-12-09 用户拍板「不设置预算」）。
   *
   * 原来这里超预算就停手。真机上它挡住的是正事：一单「读历史邮件建日程」每读一封
   * 邮件都要重读一遍上下文，23 封就是 23 次全量重读，预算从 15 万一路手动抬到 100 万
   * 还是烧穿（task_c8b90563ff629f052ca6c07e，1009707/1000000）。钱照记在 spend_ledger
   * 和 tasks.spent_tokens 里，只是不再因此停工。
   *
   * 停手改由三道「是否在做事」的审查负责：
   * 同错连击（3 次提醒 / 5 次停手）、ProgressTracker（每 5 步看有没有新产物）、
   * 收工守门（全读不写打回）。人要看花销，去账本或界面看，不靠停工。
   */
  function taskGate(taskId: string): { status: "error"; error: string } | null {
    return stateGate(taskId);
  }

  /**
   * 打转时的收尾：掐掉工具，只让模型用一句话交代「做成了什么、还差什么」，按它自己的话判成败。
   * 之所以不直接判失败：真机上「mkdir 成功 → list 成功 → 又要 mkdir」很常见，
   * 那一步重复只是模型没话说，活其实已经干完了。
   */
  async function wrapUp(
    task: TaskRow,
    messages: WorkerMessage[],
    detail: string,
    // 收尾这一问也要用这一轮档位的模型，不然「打转后自述」用的和干活不是同一个。
    complete: ModelComplete,
    activeModel: string,
  ): Promise<{ status: "ok" | "error"; error?: string }> {
    const gate = taskGate(task.id);
    if (gate !== null) return gate;
    // 这个任务到收尾这一刻已经真落了几步：0 步就是「一次工具都没调过」，
    // 自述打转里最常见的一类（2026-12-07 账本复核：7 条自述打转里 3 条是 0 步）。
    let stepsSoFar = 0;
    try {
      stepsSoFar = listSteps(deps.db, task.id).length;
    } catch {
      // 读不出账本不算错，按「有步」处理，别把命名搞反。
      stepsSoFar = 1;
    }
    const ask = {
      role: "user" as const,
      content:
        "停：你在重复同一步。现在不要再用工具，像给同事发微信那样用短句说清——已经做成了什么、还差什么。" +
        "先说结论再补关键细节，别写「执行完毕」这类公文腔，数字、路径、文件名原样保留。" +
        "如果任务已经完成，就只回答「做完了」。",
    };
    let turn: ModelTurn;
    try {
      turn = await complete({ messages: [...messages, ask], tools: [] });
    } catch (err) {
      return { status: "error", error: `打转后收尾没问成（${detail}）：${(err as Error).message}` };
    }
    noteUsage(task.id, turn, activeModel);
    const text = turn.text.trim();
    log("info", `工人（${task.id}）收尾自述：${text.slice(0, 160) === "" ? "（空）" : text.slice(0, 160)}`);
    if (text === "") return { status: "error", error: `工人在原地打转，收尾也没回话：${detail}` };
    // 「还差 / 没做 / 做不到 / 失败 / 不能」这类话 = 它自己承认没做成，那就老实判失败。
    // 用纯函数判定：回顾式自述（「现在没做完：已经写出…」）不算失败（2026-11-30 真机）。
    if (wrapUpSaysIncomplete(text)) {
      // 自述打转单独命名，跟严格打转（同一个动作真调了 REPEAT_LIMIT 次）是两种病。
      // 其中「一次工具都没调过」再单列：账本 7 条自述打转里有 3 条属于这类，
      // 修法与「调了但没进展」完全不同。
      // 判据要同时看账本步数和自述原话：2026-12-07 逐条核对，那 3 条里只有 2 条是 0 步，
      // 另 1 条账本有 1 步（被手拒在动手之前补记的），单看步数会漏。
      const neverCalledTool =
        stepsSoFar === 0 || /一次工具都没|一个工具都没|没有调用过任何工具|没调用过工具|没有调用任何工具/.test(text);
      const kind = neverCalledTool ? "[自述打转·零工具调用]" : "[自述打转]";
      return { status: "error", error: `工人${kind}自述还没做完：${text.slice(0, 200)}` };
    }
    return { status: "ok" };
  }

  /**
   * 派一个子任务，等它做完，把结论交给父工人。
   *
   * 子任务是账本里一条 `parent_id` 指向父任务的任务：自己的上下文、自己的步骤，
   * 跑在同一个进程里（阻塞等待）。合并方案（定稿第 675 行）原来打算用 allbot 的 subagent，
   * 这套安装里解析不到，所以自己给一层。
   */
  /**
   * 给在跑的后台子任务捎话（message-steering 语义：只交付消息，不打断当前轮）。
   */
  async function runSubagentSend(task: TaskRow, call: ToolCallRequest, step: number, background: BackgroundState | null): Promise<string> {
    const args = argsOf(call);
    const target = typeof args["task_id"] === "string" ? args["task_id"].trim() : "";
    const message = typeof args["message"] === "string" ? args["message"].trim() : "";
    const refuse = (text: string): string => {
      recordCallStep(task, call, { ok: false, code: "bad_action", text, taskId: task.id, stepId: null, approvalId: null, tier: 1, rule: "subagent_manage", sideEffect: "safe", resultRef: null, snapshotRef: null }, step);
      return text;
    };
    if (background === null) return refuse("后台子任务管理只在父工人里可用。");
    if (target === "" || message === "") return refuse("subagent_send 需要 task_id 和 message。");
    const run = background.runs.get(target);
    if (run === undefined || run.outcome !== undefined) return refuse(`没有在跑的后台子任务 ${target}（它可能已经结束）。`);
    run.inbox.push(message);
    const text = `已捎话给 ${target}：${message.slice(0, 160)}`;
    recordCallStep(task, call, { ok: true, code: "ok", text, taskId: task.id, stepId: null, approvalId: null, tier: 1, rule: "subagent_manage", sideEffect: "safe", resultRef: null, snapshotRef: null }, step);
    return text;
  }

  /**
   * 停止在跑的后台子任务（TaskStop 语义：置位后子循环下一轮退出，终态走通知）。
   */
  async function runSubagentStop(task: TaskRow, call: ToolCallRequest, step: number, background: BackgroundState | null): Promise<string> {
    const args = argsOf(call);
    const target = typeof args["task_id"] === "string" ? args["task_id"].trim() : "";
    const reason = typeof args["reason"] === "string" ? args["reason"].trim() : "";
    const refuse = (text: string): string => {
      recordCallStep(task, call, { ok: false, code: "bad_action", text, taskId: task.id, stepId: null, approvalId: null, tier: 1, rule: "subagent_manage", sideEffect: "safe", resultRef: null, snapshotRef: null }, step);
      return text;
    };
    if (background === null) return refuse("后台子任务管理只在父工人里可用。");
    if (target === "") return refuse("subagent_stop 需要 task_id。");
    const run = background.runs.get(target);
    if (run === undefined || run.outcome !== undefined) {
      // 还在排队（没进 runs）：直接从队列摘掉，别报 not found。
      if (background.queue.cancel(target)) {
        // 排队项已经建过账本任务；取消后必须收口，否则会永远挂在 queued。
        try {
          setTaskState(deps.db, target, "cancelled", {
            reason: `排队中被取消${reason === "" ? "" : `：${reason.slice(0, 120)}`}`,
            blocked_on: null,
            expect: ["queued", "running", "awaiting_approval", "paused"],
          });
        } catch (err) {
          log("warn", `取消排队子任务 ${target} 的账本收口失败：${(err as Error).message}`);
        }
        const text = `已取消排队中的后台子任务 ${target}${reason === "" ? "" : `：${reason.slice(0, 160)}`}。它还没开始，不会有终态通知。`;
        recordCallStep(task, call, { ok: true, code: "ok", text, taskId: task.id, stepId: null, approvalId: null, tier: 1, rule: "subagent_manage", sideEffect: "safe", resultRef: null, snapshotRef: null }, step);
        return text;
      }
      return refuse(`没有在跑的后台子任务 ${target}。`);
    }
    run.aborted = true;
    run.stoppedBy = "model";
    const text = `已请求停止 ${target}${reason === "" ? "" : `：${reason.slice(0, 160)}`}。它的终态会作为系统通知回到你的对话。`;
    recordCallStep(task, call, { ok: true, code: "ok", text, taskId: task.id, stepId: null, approvalId: null, tier: 1, rule: "subagent_manage", sideEffect: "safe", resultRef: null, snapshotRef: null }, step);
    return text;
  }

  async function runDelegate(
    task: TaskRow,
    call: ToolCallRequest,
    step: number,
    background: BackgroundState | null,
  ): Promise<string> {
    const args = argsOf(call);
    const brief = typeof args["brief"] === "string" ? args["brief"].trim() : "";
    const refuse = (text: string): string => {
      recordCallStep(
        task,
        call,
        { ok: false, code: "bad_action", text, taskId: task.id, stepId: null, approvalId: null, tier: 1, rule: "delegate", sideEffect: "safe", resultRef: null, snapshotRef: null },
        step,
      );
      return text;
    };
    if (brief === "") return refuse("delegate 需要 brief：写清要做什么、做完怎么算成。");
    if (brief.length > 2000) return refuse("brief 太长了（超过 2000 字），只写这一小块要做什么、怎么算成。");
    // D5e：先算 agentType 再算 backgroundRun（默认规则要看 agent 类型）。
    // 显式 background:false 永远同步；只有没传 background 时才看配置默认规则。
    const agentType: "general" | "explore" = args["agent"] === "explore" ? "explore" : "general";
    const explicitBackground = args["background"];
    const backgroundRule = deps.config.dispatch.delegate_default_background;
    const backgroundRun =
      explicitBackground === true ||
      (explicitBackground === undefined &&
        (backgroundRule === "general" || (backgroundRule === "explore" && agentType === "explore")));
    if (backgroundRun && background === null) {
      return refuse("后台子任务只在父工人里可用（子工人不能再派后台任务）。");
    }

    // 子任务沿用父任务的声明（工作区等），但不继承契约：契约是父任务自己的验收口径。
    let declared: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(task.declared_json) as unknown;
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        declared = { ...(parsed as Record<string, unknown>) };
      }
    } catch {
      declared = {};
    }
    delete declared["contract"];
    const ws = typeof args["workspace"] === "string" ? args["workspace"].trim() : "";
    if (ws !== "") declared["workspace"] = ws;
    // explore 子任务的兜底根（2026-12-07）：父任务 declared={} 时子任务继承到空声明，
    // exec/files 全部 workspace_missing（账本 16 条只读调研就这么死的）。不猜路径：
    // 只在配置显式给了 dispatch.default_workspace 时注入，且必须过 files 手同一道
    // checkRootAllowed 白名单——配置写成 c:\windows 这种直接拒绝派单，不静默放行。
    if (agentType === "explore" && !["workspace", "root", "workdir", "dir"].some((k) => typeof declared[k] === "string" && (declared[k] as string).trim() !== "")) {
      const fallback = deps.config.dispatch.default_workspace;
      if (typeof fallback === "string" && fallback.trim() !== "") {
        const check = checkRootAllowed(fallback);
        if (check !== null) return refuse(`dispatch.default_workspace 配置不可用：${check}`);
        declared["workspace"] = fallback;
      }
    }

    // 跨 run_epoch 去重：同一父任务里 brief 相近的 explore 后台调研不再重复建任务。
    // 父任务换 epoch 重跑时看不到上一轮的派单，只靠通知时机挡不住（真机实测 4 个派成 16 个）。
    // 过滤放在 WHERE 里：窗口只留最近 25 行，如果先取 25 行再在 JS 里排掉 failed/cancelled，
    // 排队已满时反复产生的 cancelled 行会很快把 done 行挤出窗口，已完成的调研被重派重跑。
    // 排除 cancelled 意味着用户主动停止的调研可被重派，这是预期行为；
    // 遗留的 queued 孤儿仍会永久挡住同 brief 重派，属既有问题，本次不处理。
    if (backgroundRun && agentType === "explore") {
      try {
        const rows = deps.db
          .prepare(
            "select id, state, intent, state_reason from tasks where parent_id = ? and source = 'delegate' and state not in ('failed','cancelled') order by created_at desc, rowid desc limit 25",
          )
          .all(task.id) as Array<{ id: string; state: string; intent: string; state_reason: string | null }>;
        const dup = rows.find(
          (row) => row.state !== "failed" && row.state !== "cancelled" && isSameResearch(brief, row.intent),
        );
        if (dup !== undefined) {
          // 已完成的把它的结论直接回给父模型：换 epoch 重跑时父模型看不到上一轮的通知，
          // 只回「已经派过」它会再派一次或空转。
          const reason = (dup.state_reason ?? "").trim();
          const prefix = "后台子任务做完：";
          const conclusion = reason.startsWith(prefix) ? reason.slice(prefix.length).trim() : "";
          const text =
            conclusion !== ""
              ? `后台子任务 ${dup.id} 之前已经派过且做完了，它的结论是：\n${conclusion.slice(0, 1200)}\n` +
                `同一件事不要再派；要补细节用 subagent_send 追问（task_id=${dup.id}），或自己只读查。`
              : `后台子任务 ${dup.id} 之前已经派过（状态 ${dup.state}，brief 相近），不重复派；` +
                `等它的终态通知，或用 subagent_send 追问（task_id=${dup.id}）。`;
          recordCallStep(
            task,
            call,
            { ok: true, code: "ok", text, taskId: task.id, stepId: null, approvalId: null, tier: 1, rule: "delegate.deduped", sideEffect: "safe", resultRef: null, snapshotRef: null },
            step,
          );
          log("info", `工人（${task.id}）第 ${step} 步的调研 brief 与已有子任务 ${dup.id} 相近，已挡下重复派`);
          return text;
        }
      } catch {
        // 账本查不到就不挡；去重是优化，不是正确性红线。
      }
    }

    // 排队已满就在建任务前挡下：旧路径先 createTask 再就地 cancelled，
    // cancelled 行会很快把 done 行挤出去重窗口（见上面的去重注释）。
    // 放在去重块之后，保证已完成的调研先命中去重回结论，而不是被排队满挡住。
    if (backgroundRun && agentType === "explore" && background !== null && !background.queue.canAccept()) {
      const text = `后台只读调研排队已满（${DEFAULT_MAX_WAITING} 个），等有结果再派：${brief.slice(0, 160)}。`;
      recordCallStep(
        task,
        call,
        { ok: true, code: "ok", text, taskId: task.id, stepId: null, approvalId: null, tier: 1, rule: "delegate.queue_full", sideEffect: "safe", resultRef: null, snapshotRef: null },
        step,
      );
      return text;
    }

    // workspace 闸：子任务与 brain_task 同一套规则（2026-12-07）。只拦「一看就要动
    // exec/files 手」又认不出工作区的 brief——账本里 16 条只读调研就是这么死的；
    // 判「往哪儿做」复用 files 手的 workspaceFromIntent，不在此处重写路径正则。
    const wsRefusal = workspaceGateRefusal(brief, declared);
    if (wsRefusal !== null) {
      return refuse(`${wsRefusal} 派单时在 delegate 参数里带 workspace，或把目录写进 brief。`);
    }

    const child = createTask(deps.db, { parent_id: task.id, intent: brief, declared, source: "delegate" });
    log("info", `工人（${task.id}）第 ${step} 步派了子任务 ${child.id}：${brief.slice(0, 80)}`);

    // ── 后台子代理（移植自 ZCode 后台 subagent）────────────────────────────
    // 立刻返回「已派出」，子任务在后台跑；终态作为系统通知注入父对话。
    // background 路径暂不接 ZCode 工头：0.18 无钩子通道时后台 ZCode 没法
    // 逐工具记账，也拿不到结构化收尾；后台只走本机子工人。
    if (backgroundRun && background !== null) {
      const nowMs = Date.now();
      const childPrompt =
        agentType === "explore"
          ? buildExploreSystemPrompt("你是被父任务派来做只读探查的子代理。做完用一段话给出检索发现，直接回话，不要写成文件。")
          : "你是被父任务派来做一块独立活的子工人。做完用一句话给结论：做成了什么、放在哪里、怎么验的。" +
            "子任务里没有人守着，不能要求人批：遇到需要批准的动作就停下来说明，别硬试。";

      /** 真正启动一个后台 run：建对象 → 起 runLoop → 落终态钩子 → 登记 → 记事件。 */
      const startRun = (): void => {
        const startedAt = Date.now();
        const inbox: string[] = [];
        const run: BackgroundChildRun = {
          taskId: child.id,
          description: brief,
          agent: agentType,
          startedAt,
          lastProgressAt: startedAt,
          progressSeen: startedAt,
          reminders: 0,
          aborted: false,
          inbox: {
            drain(): string[] { const out = [...inbox]; inbox.length = 0; return out; },
            push(message: string): void { inbox.push(message); },
          },
          promise: Promise.resolve({ status: "ok" as const }),
        };
        // 派发器不领 delegate 子任务，账本里的 running 只能由这里写。
        // 失败只 warn 不抛：startRun 抛错会被 StartQueue.onError 吞掉，子任务会留在 queued。
        try {
          setTaskState(deps.db, child.id, "running", {
            expect: ["queued"],
            reason: `后台子任务已起跑（父 ${task.id}）`,
          });
        } catch (err) {
          log("warn", `后台子任务 ${child.id} 起跑状态落账失败：${(err as Error).message}`);
        }
        run.promise = runLoop(child, childPrompt, {
          isSub: true,
          maxSteps: DELEGATE_MAX_STEPS,
          onProgress: () => { run.lastProgressAt = Date.now(); },
          inbox: run.inbox,
          isAborted: () => run.aborted,
          readOnlyJudge: agentType === "explore",
        });
        // outcome 落定后由这里补槽；startRun 自己不调 done（否则一启动就减槽）。
        // 父 run 提前返回、被 15 分钟窗口丢弃、或走早退时，父侧不会再写子任务终态，
        // 所以这里必须自己落：否则 child 永远停在 running/queued，下一 tick 又会被认领。
        void run.promise
          .then((outcome) => { run.outcome = outcome; })
          .catch((err: unknown) => { run.outcome = { status: "error", error: (err as Error).message }; })
          .finally(() => {
            // 后台子任务也落一条 worker_conclusion（2026-12-03）：界面任务详情只从这条事件
            // 取结论（AlldotUi.cs:429-438），state_reason 不进结论卡。以前子任务的成功结论只写进
            // state_reason（closeBackgroundChild 截 1200 字），详情页 conclusion 是 null，
            // done 卡退回「做完了。」。落账失败只 warn，不打断收尾。
            const childConclusion = run.outcome?.status === "ok" ? run.outcome.text : undefined;
            if (typeof childConclusion === "string" && childConclusion.trim() !== "") {
              try {
                appendEvent(deps.db, {
                  task_id: child.id,
                  type: "worker_conclusion",
                  payload: { text: childConclusion.slice(0, 4000) },
                });
              } catch (err) {
                log("warn", `后台子任务 ${child.id} 结论落账本失败：${(err as Error).message}`);
              }
            }
            closeBackgroundChild(
              deps.db,
              child.id,
              run.outcome?.status === "ok" ? "completed" : run.aborted ? "killed" : "failed",
              run.outcome?.error,
              log,
              run.outcome?.text,
            );
            background.queue.done(child.id);
          });
        background.runs.set(child.id, run);
        try {
          appendEvent(deps.db, {
            task_id: task.id,
            type: "local_subagent_started",
            payload: { child_task_id: child.id, agent: agentType, description: brief.slice(0, 200), step },
          });
        } catch { /* 账本失败不影响派出 */ }
        log("info", `子任务 ${child.id} 已派出后台跑（${agentType}），完成时通知父对话`);
      };

      const commonText =
        `后台子任务 ${child.id} 已派出、尚未完成（${agentType === "explore" ? "只读探查" : "常规"}）：${brief.slice(0, 160)}。` +
        `不要为同一件事重复派子任务；它完成/失败/被停时会有一条系统通知自动回到你的对话。` +
        `期间可以用 subagent_send 给它捎话（task_id=${child.id}），确有理由认为它卡死时用 subagent_stop 停止。`;
      let text: string;
      // D5b：general 与 explore 都进同一个队列（上限取配置 background_max_parallel）。
      if (backgroundRun) {
        const submitted = background.queue.submit(startRun, child.id);
        if (submitted.status === "started") {
          text = commonText;
        } else if (submitted.status === "queued") {
          text =
            `后台子任务 ${child.id} 已排队、尚未完成（第 ${submitted.position} 位，前面有 ${backgroundStartLimit} 个子任务在跑）；` +
            `轮到它会自动开始并照常通知（task_id=${child.id}）。不要为同一件事重复派子任务。`;
        } else {
          // canAccept 与 submit 非同一步时的异常兜底：并发送来的竞争或 releaseAll 后的
          // 边界情况仍可能走到这里，子任务此时确实已建，就地 cancelled 避免 queued 孤儿。
          try {
            setTaskState(deps.db, child.id, "cancelled", {
              reason: `后台子任务排队已满（${DEFAULT_MAX_WAITING} 个），未启动`,
              blocked_on: null,
              expect: ["queued"],
            });
          } catch (err) {
            log("warn", `排队已满的子任务 ${child.id} 收口失败：${(err as Error).message}`);
          }
          text = `后台子任务 ${child.id} 排队已满（${DEFAULT_MAX_WAITING} 个），等有结果再派：${brief.slice(0, 160)}。`;
        }
      } else {
        startRun();
        text = commonText;
      }
      recordCallStep(
        task,
        call,
        { ok: true, code: "ok", text, taskId: task.id, stepId: null, approvalId: null, tier: 1, rule: "delegate.background", sideEffect: "safe", resultRef: null, snapshotRef: null },
        step,
      );
      return text;
    }

    // ── 编码工头：契约齐全 + ZCode 可用时先交给它；unavailable 才回落本机子工人 ──
    // explore 只读代理与后台路径不走 ZCode 工头（见上）。
    const doneWhen = stringList(args["done_when"]);
    const acceptance = stringList(args["acceptance_commands"]);
    const zcodeWorkspace = typeof declared["workspace"] === "string" ? declared["workspace"].trim() : "";
    let zcodeMilestoneId: string | null = null;
    if (
      !backgroundRun &&
      agentType === "general" &&
      deps.zcode !== undefined &&
      doneWhen.length > 0 &&
      acceptance.length > 0 &&
      zcodeWorkspace !== "" &&
      deps.zcode.available()
    ) {
      const allowedPaths = stringList(args["allowed_paths"]);
      const budgetTokens = Number(args["budget_tokens"]);
      const budgetMinutes = Number(args["budget_minutes"]);
      // 模型没传预算（或传了无效值）时补默认：工头契约要求至少一项 >0，
      // 且 runner 用 timeMs 当进程超时（null 会退成 120 秒，太短）。
      // tokens 取全局预算 config.budget.tokens，timeMs 默认 15 分钟。
      const configTokens = Number(deps.config.budget.tokens);
      const defaultTokens = Number.isFinite(configTokens) && configTokens > 0 ? configTokens : null;
      const effectiveTokens = Number.isFinite(budgetTokens) && budgetTokens > 0 ? budgetTokens : defaultTokens;
      const effectiveTimeMs = Number.isFinite(budgetMinutes) && budgetMinutes > 0
        ? budgetMinutes * 60_000
        : DEFAULT_DELEGATE_BUDGET_MINUTES * 60_000;
      const milestone = createMilestone(deps.db, {
        task_id: child.id,
        seq: 1,
        title: brief.slice(0, 120),
        done_when: doneWhen.join("；"),
        state: "active",
      });
      zcodeMilestoneId = milestone.id;
      const zcodeStarted = Date.now();
      log("info", `子任务 ${child.id} 交给 ZCode 工头（milestone ${milestone.id}）`);
      try {
        setTaskState(deps.db, child.id, "running", {
          expect: ["queued"],
          reason: `同步子任务已交给 ZCode 工头（父 ${task.id}）`,
        });
      } catch (err) {
        log("warn", `同步子任务 ${child.id} 起跑状态落账失败：${(err as Error).message}`);
      }
      const delegated = await deps.zcode.delegate({
        taskId: child.id,
        milestoneId: milestone.id,
        goal: brief,
        workspace: zcodeWorkspace,
        allowedPaths: allowedPaths.length > 0 ? allowedPaths : ["."],
        doneWhen,
        acceptanceCommands: acceptance,
        budget: {
          tokens: effectiveTokens,
          timeMs: effectiveTimeMs,
        },
        skills: stringList(args["skills"]),
        // D7：usage 语义与 live 落账由配置显式传入（runner 侧默认关）。
        usageSemantics: deps.config.dispatch.zcode_usage_semantics,
        liveUsage: deps.config.dispatch.zcode_live_usage,
      });
      if (delegated.status !== "unavailable") {
        const finished = delegated.status === "done";
        const result = delegated.result;
        const zcodeMinutes = ((Date.now() - zcodeStarted) / 60000).toFixed(1);
        // 和本机子工人一样：没人守着的请示卡一律撤回，任务状态要能收掉。
        try {
          for (const apv of listOpenApprovals(deps.db, child.id)) {
            if (revokeApproval(deps.db, apv.id, "子任务没人守着，卡已撤回")) {
              log("info", `子任务 ${child.id} 的请示卡 ${apv.id} 已撤回（ZCode 工头路径）`);
            }
          }
        } catch (err) {
          log("warn", `清理子任务 ${child.id} 的请示卡失败：${(err as Error).message}`);
        }
        try {
          setTaskState(deps.db, child.id, finished ? "done" : "failed", {
            reason: finished
              ? `ZCode 工头做完（父任务 ${task.id} 派的）`
              : `ZCode 工头失败：${result.error ?? "没有结论"}`,
            blocked_on: null,
            expect: ["queued", "running", "awaiting_approval", "paused"],
          });
        } catch (err) {
          log("warn", `子任务 ${child.id} 收尾失败：${(err as Error).message}`);
        }
        try {
          updateMilestone(deps.db, milestone.id, {
            state: finished ? "done" : "active",
            summary: result.summary === "" ? null : result.summary.slice(0, 300),
          });
        } catch (err) {
          log("warn", `里程碑 ${milestone.id} 收尾失败：${(err as Error).message}`);
        }
        const changed = result.files.length > 0 ? `\n改了：${result.files.slice(0, 12).join("、")}` : "";
        const tested = result.tests.length > 0
          ? `\n测试：${result.tests.map((t) => `${t.ok ? "通过" : "失败"} ${t.command}`).join("；")}`
          : "";
        const text = finished
          ? `子任务 ${child.id} 交给 ZCode 工头做完了（${zcodeMinutes} 分钟）。结论：\n${result.summary === "" ? "（它没写结论）" : result.summary}${changed}${tested}`
          : `子任务 ${child.id} 交给 ZCode 工头没做成（${zcodeMinutes} 分钟）：${result.error ?? "没有结论"}`;
        if (!finished) {
          await rememberDelegateFailure(brief, result.error ?? "没有结论", log);
        }
        recordCallStep(
          task,
          call,
          { ok: finished, code: finished ? "ok" : "failed", text, taskId: task.id, stepId: null, approvalId: null, tier: 1, rule: "delegate.zcode", sideEffect: "safe", resultRef: null, snapshotRef: null },
          step,
        );
        return text;      }
      try {
        appendEvent(deps.db, {
          task_id: child.id,
          type: "zcode_foreman_unavailable",
          payload: { reason: delegated.reason, fallback: "local" },
        });
      } catch (err) {
        log("warn", `记 zcode_foreman_unavailable 失败（${child.id}）：${(err as Error).message}`);
      }
      log("info", `ZCode 工头不可用（${delegated.reason}），子任务 ${child.id} 回落本机子工人`);
    }

    const started = Date.now();
    const blockingPrompt =
      agentType === "explore"
        ? buildExploreSystemPrompt("你是被父任务派来做只读探查的子代理。做完用一段话给出检索发现，直接回话，不要写成文件。")
        : "你是被父任务派来做一块独立活的子工人。做完用一句话给结论：做成了什么、放在哪里、怎么验的。" +
          "子任务里没有人守着，不能要求人批：遇到需要批准的动作就停下来说明，别硬试。";
    type LoopOutcome = { status: "ok" | "error"; error?: string; text?: string };
    let outcome: LoopOutcome | null = null;
    try {
      // ZCode 工头不可用回落本机（或未走工头）：这里也要把子任务从 queued 推到 running。
      try {
        setTaskState(deps.db, child.id, "running", {
          expect: ["queued"],
          reason: `同步子任务已起跑（父 ${task.id}）`,
        });
      } catch (err) {
        log("warn", `同步子任务 ${child.id} 起跑状态落账失败：${(err as Error).message}`);
      }
      outcome = await runLoop(
        child,
        blockingPrompt,
        { isSub: true, maxSteps: DELEGATE_MAX_STEPS, readOnlyJudge: agentType === "explore" },
      );
      const minutes = ((Date.now() - started) / 60000).toFixed(1);
      // 子任务没人守着：它在这期间要出来的请示卡（第 4 档命令之类）一律撤回，
      // 否则这些卡会留在审批列表里等人点，点了也没人接着执行（子任务已经收尾了）。
      try {
        for (const apv of listOpenApprovals(deps.db, child.id)) {
          if (revokeApproval(deps.db, apv.id, "子任务没人守着，卡已撤回")) {
            log("info", `子任务 ${child.id} 的请示卡 ${apv.id} 已撤回（子任务没人守着）`);
          }
        }
      } catch (err) {
        log("warn", `清理子任务 ${child.id} 的请示卡失败：${(err as Error).message}`);
      }
      const done = outcome.status === "ok";
      try {
        setTaskState(deps.db, child.id, done ? "done" : "failed", {
          reason: done ? `子任务做完（父任务 ${task.id} 派的）` : `子任务失败：${outcome.error ?? "没有结论"}`,
          blocked_on: null,
          // 子任务可能停在 awaiting_approval（第 4 档命令出过卡）：卡片上面已经撤回，
          // 这里要能把它收掉，否则它会一直挂在「等人批」。
          expect: ["queued", "running", "awaiting_approval", "paused"],
        });
      } catch (err) {
        log("warn", `子任务 ${child.id} 收尾失败：${(err as Error).message}`);
      }
    } catch (err) {
      // runLoop 同步抛错时不能让子任务停在 running。落状态失败只 warn，
      // 原异常照常向外抛给父 worker，不能被这里吞掉。
      try {
        setTaskState(deps.db, child.id, "failed", {
          reason: `同步子任务异常：${(err as Error).message}`,
          blocked_on: null,
          expect: ["queued", "running", "awaiting_approval", "paused"],
        });
      } catch (inner) {
        log("warn", `同步子任务 ${child.id} 异常收口失败：${(inner as Error).message}`);
      }
      throw err;
    }
    const done = outcome?.status === "ok";
    const minutes = ((Date.now() - started) / 60000).toFixed(1);
    const text = done
      ? `子任务 ${child.id} 做完了（${minutes} 分钟）。它的结论：\n${outcome?.text !== undefined && outcome.text !== "" ? outcome.text : "（它没写结论）"}`
      : `子任务 ${child.id} 没做成（${minutes} 分钟）：${outcome?.error ?? "没有结论"}`;
    if (!done) {
      await rememberDelegateFailure(brief, outcome?.error ?? "没有结论", log);
    }
    // ZCode 起不来时回落到本机子工人：已经建好的里程碑要跟着这次本地执行收尾，
    // 不能留一条永远 active 的里程碑。
    if (zcodeMilestoneId !== null) {
      try {
        updateMilestone(deps.db, zcodeMilestoneId, {
          state: done ? "done" : "active",
          summary: text.slice(-300),
        });
      } catch (err) {
        log("warn", `里程碑 ${zcodeMilestoneId} 收尾失败：${(err as Error).message}`);
      }
    }
    recordCallStep(
      task,
      call,
      { ok: done, code: done ? "ok" : "failed", text, taskId: task.id, stepId: null, approvalId: null, tier: 1, rule: "delegate", sideEffect: "safe", resultRef: null, snapshotRef: null },
      step,
    );
    return text;
  }

  /** runLoop 的子工人参数：父任务派出来的子工人工具表/步数/上下文都与父不同。 */
  type RunLoopSub = {
    isSub: boolean;
    maxSteps?: number;
    /** 后台编排：模型请求/回复、工具调用结束都算一次进展（background-stall 的口径）。 */
    onProgress?: () => void;
    /** 父任务给在跑子任务的引导消息；每轮模型请求前全部并入（message-steering）。 */
    inbox?: { drain(): string[] };
    /** subagent_stop 置位后，循环在下一轮开头退出。 */
    isAborted?: () => boolean;
    /** explore 只读代理：判档把一切写动作拒掉（工具表不额外裁剪，红线在提示词+判档双层）。 */
    readOnlyJudge?: boolean;
  };

  /**
   * R5：每步前置守卫与注入。
   * 返回「停」（stall / 被停止）或「要注入的文案 + 日志行」；注入由调用侧推入 messages
   * （messages 始终传数组引用、不复制）。隐藏：stall 转 needs-input、60% 催写/催收工
   * 只插一次（book.markMidRunNudge）、子任务 inbox 排水文案、aborted 子/父两种文案。
   */
  function prepareStep(input: {
    task: TaskRow;
    step: number;
    budget: number;
    sub: RunLoopSub;
    progressTracker: ProgressTracker | null;
    writeActionCalls: number;
    book: RunBookkeeping;
  }):
    | { stop: { status: "error"; error: string } }
    | { inject: string[]; logLines: Array<{ level: "info" | "warn" | "error"; text: string }> } {
    const { task, step, budget, sub, progressTracker, writeActionCalls, book } = input;
    // 做事审查（B6）：每 5 步看一眼有没有新产物，连续 3 个窗口没推进就停下来问人。
    // 不接 wrapUp：stall 是「这段没推进，需要人看一眼」，要可救，所以走
    // [needs-input] → settle 的 needs-input 分支落 paused，不走 done/failed 终态。
    if (progressTracker) {
      const stall = progressTracker.checkAtStep(step);
      if (stall !== null && stall.stop) {
        log("warn", `工人（${task.id}）第 ${step} 步推进审查叫停：${stall.reason}`);
        return { stop: { status: "error", error: `${NEEDS_INPUT_PREFIX} ${stall.reason}`.slice(0, 500) } };
      }
    }
    const inject: string[] = [];
    const logLines: Array<{ level: "info" | "warn" | "error"; text: string }> = [];
    // 后台子任务治理（移植自 ZCode subagent：steering / 完成通知 / 停滞提醒）
    if (sub.inbox !== undefined) {
      for (const steer of sub.inbox.drain()) {
        inject.push(`[父任务捎话] ${steer}`);
        logLines.push({ level: "info", text: `子任务（${task.id}）收到父任务捎话：${steer.slice(0, 80)}` });
      }
    }
    if (sub.isAborted?.() === true) {
      if (sub.isSub === true) {
        log("warn", `子任务（${task.id}）被父任务停止，循环退出`);
        return { stop: { status: "error", error: "子任务被父任务停止" } };
      }
      log("warn", `工人（${task.id}）已被调度器取消，循环退出`);
      return { stop: { status: "error", error: `工人（${task.id}）已被调度器取消` } };
    }
    sub.onProgress?.();
    // 步数过半催笔（2026-11-30 第十二轮真机）：deepseek 探索欲强，74 步全在读、一次没写，
    // 到上限才失败，产物根本没有。已有的「全读不写守门」只在模型宣布收工时触发，
    // 它一直不收工就帮不上。这里在 60% 步数处插一条提醒，只一次，不强制不打断。
    // 「催写落盘」只给真要交付物的任务：intentExpectsDeliverable 含显式禁止判定，
    // 「直接回复/不写文件」类任务走下面的「给结论」分支，不插「落盘」逼工人自辩（2026-12-09）。
    function maybeMidRunNudge(task: TaskRow, step: number, budget: number, sub: RunLoopSub, writeActionCalls: number, book: RunBookkeeping):
      { inject: string; logLine: { level: "info" | "warn" | "error"; text: string } } | null {
      if (book.nudgeState() || sub.isSub === true || writeActionCalls !== 0 || step < Math.ceil(budget * 0.6)) return null;
      book.markMidRunNudge();
      if (intentExpectsDeliverable(task.intent)) {
        return {
          inject:
            `（进度提醒）已经用了 ${step}/${budget} 步，你到现在还没有写入任何交付物。` +
            "别再扩大搜索范围了：**现在就用 files 的 write 把已经确认的内容写到声明的文件路径**，" +
            "哪怕只写当前能确认的部分，之后再用 edit 补。先把东西落盘，再决定是否继续查。",
          logLine: { level: "warn", text: `工人（${task.id}）第 ${step}/${budget} 步仍是零写入，提醒尽快动笔` },
        };
      }
      // 纯分析/纯问答任务（2026-12-01 真机）：没有交付物可催，模型会一直
      // 扩大范围读下去（一个分析任务读了 79 步还在继续）。这里提醒它
      // 「材料够了就收工」，不强制，给结论即可。
      return {
        inject:
          `（进度提醒）已经用了 ${step}/${budget} 步，读了这么多材料应该够回答了。` +
          "别再扩大搜索范围：**现在就用一句话给出你的结论**——这个任务只要文字回答，" +
          "没让你写文件。哪怕结论不完整也说清已知的部分，直接收工。",
        logLine: { level: "warn", text: `工人（${task.id}）第 ${step}/${budget} 步仍在只读分析，提醒够用就收工` },
      };
    }
    const nudge = maybeMidRunNudge(task, step, budget, sub, writeActionCalls, book);
    if (nudge !== null) {
      inject.push(nudge.inject);
      logLines.push(nudge.logLine);
    }
    return { inject, logLines };
  }

  /**
   * 跑一条任务的工人循环。
   * `sub` 表示这次是「被父任务派出来的子工人」：工具表里没有 delegate（只到一层）、
   * 步数上限更小、结论要回给父任务。
   */
  async function runLoop(
    task: TaskRow,
    extraSystemPrompt: string,
    sub: RunLoopSub = { isSub: false },
  ): Promise<{ status: "ok" | "error"; error?: string; text?: string }> {
    // 这一轮用的模型跟着任务档位走（外层 complete 只是缺省）。
    const complete = completeFor(task.profile);
    const detailed = modelForDetailed(task.profile);
    const activeModel = detailed.model;
    // 坏档位回退只记一次：同一个 run 里多次取模型、以及收尾提炼再取一次，都只落一条事件。
    // 按 run 建（不跨任务累积）；事件只在 runLoop 这一处记（:3100 的收尾提炼不记）。
    const fallbackNoted = new Set<string>();
    for (const tier of detailed.invalid) {
      if (fallbackNoted.has(tier)) continue;
      fallbackNoted.add(tier);
      try {
        appendEvent(deps.db, {
          type: "profile_model_fallback",
          task_id: task.id,
          payload: {
            tier,
            value: detailed.invalidValues[tier] ?? null,
            fallback: deps.model ?? DEFAULT_MODEL,
          },
        });
      } catch (err) {
        // 记事件失败不能挡执行：模型已经安全回退了。
        log("warn", `记 profile_model_fallback 失败（${tier}）：${(err as Error).message}`);
      }
    }
    // 同一个调用（工具名+参数）在**本次 run 里**出现几次；用来识破模型原地打转。
    // 按 run 建，不跨任务：见上面「两张表不能提到实例上」的注释。
    const seenCalls = new Map<string, number>();
    /** 每个调用上一次的正文；重复时原样再喂一遍（同一任务自己的上一次）。 */
    const lastResults = new Map<string, string>();
    // 结果哈希守门：不同参数/不同工具但返回完全相同的正文，也算没进展（≥2 次就收口）。
    let lastResultDigest: string | null = null;
    let sameResultStreak = 0;
    /**
     * 同一类错误连击（2026-12-09）。seenCalls 只认「工具名+参数完全一样」的重复，
     * 换着参数踩同一个坑它看不见。账本实测 task_42790111e8abc3b4d76f0890：exec
     * 访问工作区外被判 outside_root 13 次、files 传绝对路径被判 bad_path 10 次，
     * 每次都要一轮模型往返（58 次调用 / 35 万 input token），最后是人手动取消的。
     * 所以按错误码单独记连击：到 3 次在回执里要它换做法，到 5 次停下问人，不再烧预算。
     */
    let errStreakCode: string | null = null;
    let errStreakCount = 0;
    // ── 跨 run 的已读清单（2026-11-30 适配 deepseek 的重读惯性）─────────────
    // 真机账本实测：同一个文件在 4 个 run_epoch 里被成功读了 48 次。任务每推进一步
    // 里程碑就重排（epoch+1），而上面两张表按 run 建、重排即清空——模型于是把整套
    // 文件又读一遍。deepseek 的倾向是「读够了才敢写」，不给它一份「已经读过什么」
    // 的账，它永远在重读。这里从账本把本任务历史成功的读取出来：新 run 里第一次
    // 再要读同一个文件时直接短路（把上次的结果原样喂回去），提示词里同时列出清单。
    /**
     * R2：跨 run 已读账。从账本把本任务历史成功的读取捞出来；新 run 里第一次再要读
     * 同一个文件时直接短路（把上次结果原样喂回去），提示词里同时列出清单。
     * 隐藏信息：args artifact 的真实形状（真参数在嵌套 args 里）、渠道只读键、
     * 只收读类动作、结果取不到时必须真执行（见 renderPriorReadReuse）。
     */
    function loadPriorReads(): Map<string, { label: string; resultRef: string; count: number }> {
      const priorReads = new Map<string, { label: string; resultRef: string; count: number }>();
      /** 从单条成功步骤解析「已读」判据；不匹配读类就返回 null。 */
      function priorReadFromStep(s: { status: string; result_ref: string | null; args_ref: string | null; tool: string | null }, db: LedgerDb):
        { label: string; matchKey: string; resultRef: string } | null {
        if (s.status !== "succeeded" || s.result_ref === null) return null;
        const argsText = s.args_ref === null ? null : (() => {
          try {
            const art = getArtifact(db, s.args_ref);
            return art.found ? art.content : null;
          } catch { return null; }
        })();
        const outerTool = typeof s.tool === "string" ? s.tool : "";
        if (argsText === null) return null;
        /** 从 args artifact 文本解析「动作/标签/匹配键」；不匹配读类就返回空 matchKey。 */
        function parseStepReadArgs(argsText: string, outerTool: string): { action: string; label: string; matchKey: string } {
          /** 文件读类动作的标签与匹配键（写动作不短路；键＝动作|路径，不复刻手内部 subject_key）。 */
          function fileReadLabel(inner: Record<string, unknown>, action: string): { label: string; matchKey: string } {
            const label =
              (typeof inner["path"] === "string" && inner["path"]) ||
              (typeof inner["pattern"] === "string" && inner["pattern"]) ||
              (typeof inner["query"] === "string" && inner["query"]) ||
              "(没写路径)";
            // 只收文件读类动作；写动作不短路（overwrite 同一路径是正常操作）。
            // 匹配键用「动作|路径」，不复刻手内部的 subject_key——实测手那边对 req
            // 做过规范化，两边算出来的哈希对不上（2026-11-30 调试：同一动作三个不同哈希）。
            if (["read", "list", "glob", "grep"].includes(action)) {
              return { label, matchKey: `${action}|${label}` };
            }
            return { label, matchKey: "" };
          }
          let action = "";
          let label = "";
          let matchKey = "";
          try {
            const outer = JSON.parse(argsText) as Record<string, unknown>;
            // 账本里 args artifact 的形状是 {worker, tool, tool_call_id, step_no, args:{...}}：
            // 真参数在嵌套的 args 里。2026-11-30 调试实测：直接读顶层 action 永远是空，
            // 已读清单一条都收不到，短路永不命中。
            const inner =
              outer["args"] !== null && typeof outer["args"] === "object" && !Array.isArray(outer["args"])
                ? (outer["args"] as Record<string, unknown>)
                : outer;
            action = typeof inner["action"] === "string" ? inner["action"].trim().toLowerCase() : "";
            // 渠道手只读动作（2026-12-16 优化）：wecom/email/wechat/feishu 的同一个读跨轮复用，
            // 键＝工具+动作+关键参数（见 channelReadKey）。之后在 dispatch 里短路，不重复查接口。
            const channelActions = CHANNEL_READONLY_ACTIONS[outerTool];
            if (channelActions !== undefined && channelActions.has(action) && outerTool !== "") {
              matchKey = channelReadKey(outerTool, action, inner);
              const brief = Object.keys(inner)
                .filter((k) => k !== "action" && k !== "limit")
                .sort()
                .map((k) => `${k}=${String(inner[k]).slice(0, 40)}`)
                .join(", ");
              label = `${outerTool} ${action}${brief === "" ? "" : `（${brief}）`}`;
            } else {
              const fl = fileReadLabel(inner, action);
              label = fl.label;
              matchKey = fl.matchKey;
            }
          } catch { /* 解析不了当作不匹配 */ }
          return { action, label, matchKey };
        }
        const parsed = parseStepReadArgs(argsText, outerTool);
        if (parsed.matchKey === "") return null;
        return { label: parsed.label, matchKey: parsed.matchKey, resultRef: s.result_ref };
      }
      if (!sub.isSub) {
        try {
          for (const s of listSteps(deps.db, task.id)) {
            const info = priorReadFromStep(s, deps.db);
            if (info === null) continue;
            const cur = priorReads.get(info.matchKey);
            if (cur === undefined) priorReads.set(info.matchKey, { label: info.label, resultRef: info.resultRef, count: 1 });
            else cur.count += 1;
          }
        } catch { /* 账本读不到不影响干活 */ }
      }
      return priorReads;
    }
    const priorReads = loadPriorReads();
    /** 本 run 的计数器与判据承载：已读去重、过半催写、打回次数。按 run 建，绝不提到实例。 */
    const book = createRunBookkeeping();
    /** 本 run 的工具面、权限与判档策略（explore / delegateOnly / allowed_tools）。 */
    function buildRunPolicy(input: {
      task: TaskRow;
      sub: RunLoopSub;
      config: DotCoreConfig;
      mainDelegateOnly: boolean;
      maxSteps: number;
      handDeps: LocalWorkerDeps["handDeps"];
      surfaces: {
        parentDecls: unknown[];
        parentNames: string[];
        toolDecls: unknown[];
        toolNames: string[];
        readOnlyDecls: unknown[];
        readOnlyNames: string[];
      };
    }): {
      explore: boolean;
      delegateOnly: boolean;
      decls: unknown[];
      names: string[];
      allowedTools: string[] | null;
      budget: number;
      runHandDeps: LocalWorkerDeps["handDeps"];
      runHandOverrides: { judge: (input: GateInput) => TierVerdict; denyCode: "read_only" } | undefined;
    } {
      // explore 只读代理：工具面裁掉 desktop/browser/exec 等手，practice 的判档把
      // tier ≥ 2 的写动作一律拒——读写闸门仍在 dot-core，红线在提示词+判档双层。
      const explore = input.sub.readOnlyJudge === true;
      // 方案 B：只有父工人走强制 delegate 模式；子工人仍是全手工具表。
      const delegateOnly = input.mainDelegateOnly && !input.sub.isSub;
      const baseDecls = input.sub.isSub
        ? (explore ? input.surfaces.readOnlyDecls : input.surfaces.toolDecls)
        : input.surfaces.parentDecls;
      const baseNames = input.sub.isSub
        ? (explore ? input.surfaces.readOnlyNames : input.surfaces.toolNames)
        : input.surfaces.parentNames;
      // 任务声明的可用工具白名单（2026-12-16 优化，审计第 2 条）：declared_json.allowed_tools
      // 写了就只把这几只工具交给模型（工具目录跟着缩小），硬调名单外的工具在下面 dispatch 里再拒一次。
      // 没声明 = 不限制（旧行为）。只读巡检的触发器声明 ["wecom","email","files"]，不给 bash。
      // 方案 B：主工人强制 delegate 模式下父工人手里本来就没有真实手（只剩 delegate + 管理
      // 工具 + 只读 recall/skillbook），allowed_tools 白名单只约束手，这里不适用——否则会把
      // 父工人唯一的出口 delegate 也滤掉，活派不出去。
      const allowedTools = delegateOnly ? null : declaredAllowedTools(input.task);
      const decls =
        allowedTools === null
          ? baseDecls
          : baseDecls.filter((d) => {
              const n = toolDeclName(d);
              return n !== null && allowedTools.includes(n);
            });
      const names = allowedTools === null ? baseNames : baseNames.filter((n) => allowedTools.includes(n));
      const budget = input.sub.maxSteps ?? input.maxSteps;
      const runHandDeps = explore
        ? {
            ...(input.handDeps ?? {}),
            judge: makeExploreJudge(input.handDeps?.judge),
          }
        : input.handDeps;
      // 真手的判档在 hand.ts 的壳里、用的是建这只手时绑定的 deps；光换 practice 的 judge
      // 挡不住 explore 调 exec/files 出第 4 档卡（2026-12-02 真机：两个调研子任务挂在待审批）。
      // denyCode 用 read_only 而不是 denied：denied 在工人里算硬失败，子代理会直接收工；
      // 只读代理应该换一种只读做法继续查（真机有子任务因 python -c 被拒就直接失败）。
      const runHandOverrides = explore
        ? { judge: makeExploreJudge(input.handDeps?.judge), denyCode: "read_only" as const }
        : undefined;
      return { explore, delegateOnly, decls, names, allowedTools, budget, runHandDeps, runHandOverrides };
    }
    const { delegateOnly, decls, names, allowedTools, budget, runHandDeps, runHandOverrides } = buildRunPolicy({
      task,
      sub,
      config: deps.config,
      mainDelegateOnly,
      maxSteps,
      handDeps: deps.handDeps,
      surfaces: { parentDecls, parentNames, toolDecls, toolNames, readOnlyDecls, readOnlyNames },
    });
    // 已读清单进提示词：让模型知道「这些文件我已经读过」，不必也不敢再读一遍。
    // 这是 deepseek 的读→写切换关键：账本里它曾把同一批文件读 48 次都不敢动笔。
    const priorReadsNotice = (() => {
      if (priorReads.size === 0) return "";
      const items = [...priorReads.values()]
        .sort((a, b) => b.count - a.count)
        .slice(0, 12)
        .map((r) => `  · ${r.label}${r.count > 1 ? `（读过 ${r.count} 次）` : ""}`);
      return (
        "这个任务之前几轮已经读过下面这些文件（内容都在账本里，需要时用 dot_recall 按明细哈希取回）：\n" +
        items.join("\n") +
        "\n**不要再读它们**——直接基于已知内容开始写交付物。只有清单里完全没有的文件才读，且最多再读 3 个。" +
        "读完 3 个文件必须动笔，边写边补；写作过程中不许再回头重读。"
      );
    })();
    const systemText = `${systemPrompt(deps.db, task, names, { mainDelegateOnly: delegateOnly })}${extraSystemPrompt === "" ? "" : `\n\n${extraSystemPrompt}`}${priorReadsNotice === "" ? "" : `\n\n${priorReadsNotice}`}`;
    const messages: WorkerMessage[] = [
      { role: "system", content: systemText },
      { role: "user", content: task.intent },
    ];
    /** 本 runLoop（父）派出的、还没把终态通知注入对话的后台子任务。 */
    const background: BackgroundState | null = sub.isSub ? null : {
      runs: new Map<string, BackgroundChildRun>(),
      queue: new StartQueue(backgroundStartLimit, DEFAULT_MAX_WAITING, {
        onError: (err) => log("warn", `后台调研启动失败：${(err as Error).message}`),
      }),
    };
    // ── 上下文预算治理（移植自 ZCode compact，src/context/autocompact.ts）──────
    // 每轮模型请求前：先 microcompact 清旧工具结果（便宜），超阈值再 auto compact
    // 把历史换成摘要。压缩请求是这里单独发的一次无工具调用，不走工人循环，
    // 天然不会递归压缩；失败连续 3 次熔断，当轮继续用原历史。
    const toolNameByCallId = new Map<string, string>();
    let consecutiveCompactFailures = 0;
    // 收工守门计数：本 run 真正动手过几次（手/practice/委托给子工人），打回过几次。
    // 只认「执行了」：dot_recall / skillbook / tool_search 是查资料，不算动手。
    let realActionCalls = 0;
    // 有持久效果的动作（sideEffect ≠ safe：写文件、建目录、跑了会改东西的命令）。
    // 「全读不写收工」守门用：动了手但全是读，交付物多半没写出来。
    let writeActionCalls = 0;
    // 本 run 委托过子工人：写入发生在子任务账本里，父任务的零写入不打回。
    let delegated = false;
    // 上一轮模型只要了「后台 delegate」：下一轮请求前多等一会儿终态通知，
    // 避免父模型只看到「已派出、未完成」就把同一批调研再派一遍。
    let onlyBackgroundResearch = false;
    /**
     * 把历史就地换成模型写的结构化摘要。请求 = system + 原历史 + 摘要提示词；
     * 成功后 messages 只剩 [system, 摘要 user]，锚点注入在下一轮系统提示里照常重建。
     */
    async function compactHistoryOnce(decision: AutoCompactDecision, step: number): Promise<boolean> {
      const gate = taskGate(task.id);
      if (gate !== null) {
        log("warn", `工人（${task.id}）第 ${step} 步压缩请求被闸住：${gate.error}`);
        return false;
      }
      const compactMessages: WorkerMessage[] = [
        { role: "system", content: systemText },
        ...messages.slice(1).map((message) => ({ ...message })),
        { role: "user", content: buildCompactPrompt() },
      ];
      let summaryText: string;
      try {
        const turn = await complete({ messages: compactMessages, tools: [] });
        noteUsage(task.id, turn, activeModel);
        summaryText = turn.text;
      } catch (err) {
        log("warn", `工人（${task.id}）压缩请求失败：${(err as Error).message}`);
        return false;
      }
      if (!hasCompactSummaryBlock(summaryText)) return false;
      const summary = formatCompactSummary(summaryText);
      if (summary === "") return false;
      const summaryMessage = buildCompactSummaryMessage(summary, { suppressFollowup: true });
      const postTokens = estimateMessageTokens([
        { role: "system", content: systemText },
        { role: "user", content: summaryMessage },
      ]);
      messages.length = 0;
      messages.push({ role: "system", content: systemText }, { role: "user", content: summaryMessage });
      try {
        appendEvent(deps.db, {
          task_id: task.id,
          type: "context_compacted",
          payload: {
            trigger: "auto",
            reason: decision.reason,
            pre_tokens_estimate: decision.tokenCount,
            post_tokens_estimate: postTokens,
            threshold: decision.threshold,
            context_window: decision.contextWindow,
            step,
          },
        });
      } catch { /* 账本失败不影响对话继续 */ }
      log("info", `工人（${task.id}）第 ${step} 步 auto compact：约 ${decision.tokenCount} → ${postTokens} tokens，历史已换成摘要继续`);
      return true;
    }
    try {
      // 做事审查器按 run 建（同 seenCalls，跨 run 不累积；resume 续跑时从头算）。
      // 账本读不出任务时审查器形同虚设（checkAtStep 内部按 no_data 处理），不挡干活。
      const progressTracker = new ProgressTracker(deps.db, task.id);
      for (let step = 1; step <= budget; step += 1) {
        // 账本状态闸 + 预算闸：paused/done/failed/cancelled 或预算到顶时立刻停。
        // 循环里的 task 是旧快照，recordSpend 的暂停与 epoch bump 只有重读账本才看得见。
        const gate = taskGate(task.id);
        if (gate !== null) return gate;
        // 每步前置守卫与注入：stall 转 needs-input、inbox 排水、aborted 退出、60% 催写/催收工。
        const prep = prepareStep({ task, step, budget, sub, progressTracker, writeActionCalls, book });
        if ("stop" in prep) return prep.stop;
        for (const line of prep.logLines) log(line.level, line.text);
        for (const m of prep.inject) messages.push({ role: "user", content: m });
        if (background !== null && background.runs.size > 0) {
          // 让刚完成/刚被停的子任务有机会落终态：给未定结局的子任务最多 50ms 收尾
          // （快子任务的整条链都是微任务+一两下 fs，远用不满）；没落完的留给下一次
          // 轮询，语义与 ZCode 的「父忙时提醒排队等回合结束」一致。
          const unsettled = [...background.runs.values()].filter((run) => run.outcome === undefined);
          if (unsettled.length > 0) {
            // 普通回合只给 200ms（别为后台活拖慢父任务）；上一轮是「只派了后台调研」
            // 就等到全部落定或 BACKGROUND_NOTIFY_WAIT_MS，让通知在模型请求前注入。
            const waitMs = onlyBackgroundResearch ? backgroundNotifyWaitMs : 200;
            await Promise.race([
              Promise.allSettled(unsettled.map((run) => run.promise.catch(() => undefined))),
              new Promise<void>((resolve) => setTimeout(resolve, waitMs)),
            ]);
          }
          // 终态失败的后台子任务也沉一条记忆（同步子任务在 runDelegate 里已写）。
          // 放在通知注入之后：记忆写不成也不影响父对话拿到通知。
          if (background !== null) {
            await rememberBackgroundFailures(background.runs, backgroundFailureRemembered, log);
          }
          const nowMs = Date.now();
          // 完成通知：终态 → 系统通知注入父对话（completion-notification 语义），只注入一次
          for (const [childId, run] of [...background.runs]) {
            if (run.outcome === undefined) continue;
            const status: "completed" | "failed" | "killed" =
              run.outcome.status === "ok" ? "completed" : run.aborted ? "killed" : "failed";
            closeBackgroundChild(deps.db, childId, status, run.outcome.error, log, run.outcome.text);
            messages.push({
              role: "user",
              content: formatAgentNotification({
                taskId: childId,
                description: run.description,
                status,
                error: run.outcome.error,
                result: run.outcome.text,
                durationMs: nowMs - run.startedAt,
                stoppedBy: run.aborted ? "model" : undefined,
              }),
            });
            try {
              appendEvent(deps.db, {
                task_id: task.id,
                type: "local_subagent_completed",
                payload: {
                  child_task_id: childId,
                  status,
                  duration_ms: nowMs - run.startedAt,
                  error: run.outcome.error ?? null,
                },
              });
            } catch { /* 账本失败不影响对话继续 */ }
            log("info", `后台子任务 ${childId} 结束（${status}），通知已注入父对话`);
            background.runs.delete(childId);
            // 终态已落定：补一个槽（done 带 key 去重，run.promise 的 finally 也可能调过）。
            background.queue.done(childId);
          }
          // 等过一轮还没落定的：明确告诉父模型「已派出、未完成」，别再派一遍。
          if (onlyBackgroundResearch && background.runs.size > 0) {
            const still = [...background.runs.keys()];
            messages.push({
              role: "user",
              content:
                `（后台进度）还有 ${still.length} 个调研在跑：${still.join("、")}。` +
                "它们已经派出、尚未完成；不要为同一件事重复派子任务，终态通知会自动回到你的对话。",
            });
            log("info", `工人（${task.id}）等后台调研落定超时，仍有 ${still.length} 个在跑，已提醒不要重复派`);
          }
          onlyBackgroundResearch = false;
          // 停滞提醒：进展 = 新的模型请求/回复或工具调用结束；等待审批不算无进展；
          // 有新进展（lastProgressAt 前进）时提醒计数清零——对齐 background-stall 语义。
          for (const [childId, run] of [...background.runs]) {
            if (run.lastProgressAt > run.progressSeen) {
              run.reminders = 0;
              run.progressSeen = run.lastProgressAt;
            }
            let waitingApproval = false;
            try {
              waitingApproval = getTask(deps.db, childId)?.state === "awaiting_approval";
            } catch { /* 查不到按不在等处理 */ }
            const stall = checkStall({
              lastProgressAt: run.lastProgressAt,
              now: nowMs,
              reminders: run.reminders,
              lastReminderAt: run.lastReminderAt,
              waitingApproval,
            });
            if (!stall.due) continue;
            run.reminders += 1;
            run.lastReminderAt = nowMs;
            messages.push({
              role: "user",
              content: formatStallNotification({
                taskId: childId,
                description: run.description,
                runningForMs: nowMs - run.startedAt,
                noProgressForMs: stall.noProgressForMs,
                nextReportInMs: stall.nextReportInMs,
              }),
            });
            log("info", `后台子任务 ${childId} 已 ${Math.round(stall.noProgressForMs / 60000)} 分钟无进展，提醒已注入父对话`);
          }
        }
        // ── 上下文预算治理（先便宜后贵）────────────────────────────────────────
        // R6：micro→auto 阈值、失败熔断、就地替换 messages（数组引用不复制）。
        async function contextBeforeRequest(step: number): Promise<void> {
          const autoConfig = {
            enabled: deps.config.context.autocompact_enabled,
            contextWindow: deps.config.context.context_window,
          };
          // microcompact：清旧工具结果（便宜）。
          function applyMicrocompact(): void {
            if (deps.config.context.microcompact_enabled) {
              // microcompact 阈值：配置给了绝对值就用它（0 = 自动算），否则 = auto 阈值的 90%。
              // 2026-11-30 真机：自动算出的 ~77K 太高，历史涨到 39K 时旧结果一条没清，
              // 每轮重发全部历史让 input 随步数线性涨。配置一个低阈值可把成本压住。
              const autoThreshold = getAutoCompactThreshold(autoConfig);
              const configured = deps.config.context.microcompact_threshold_tokens;
              const microThreshold = configured > 0 ? configured : buildDefaultMicrocompactThreshold(autoThreshold);
              const micro = maybeMicrocompactMessages({
                messages,
                config: { thresholdTokens: microThreshold },
                resolveToolResultName: (message) => toolNameByCallId.get(message.tool_call_id ?? ""),
              });
              if (micro.decision.reason === "applied") {
                for (let i = 0; i < messages.length; i += 1) messages[i] = micro.messages[i]!;
                try {
                  appendEvent(deps.db, {
                    task_id: task.id,
                    type: "context_microcompacted",
                    payload: {
                      step,
                      cleared: micro.decision.clearedMessageCount ?? 0,
                      saved_tokens: micro.decision.tokensSaved ?? 0,
                    },
                  });
                } catch { /* 账本失败不影响对话继续 */ }
                log("info", `工人（${task.id}）第 ${step} 步 microcompact：清 ${micro.decision.clearedMessageCount} 条旧工具结果，省约 ${micro.decision.tokensSaved} tokens`);
              }
            }
          }
          // auto compact：把历史换成摘要（贵）；失败连续熔断。
          async function applyAutoCompact(): Promise<void> {
            const compactDecision = shouldAutoCompact({
              messages,
              config: autoConfig,
              consecutiveFailures: consecutiveCompactFailures,
            });
            if (compactDecision.shouldCompact) {
              if (await compactHistoryOnce(compactDecision, step)) {
                consecutiveCompactFailures = 0;
              } else {
                consecutiveCompactFailures += 1;
                log("warn", `工人（${task.id}）第 ${step} 步 auto compact 没拿到摘要（连续 ${consecutiveCompactFailures} 次），本轮继续用原历史`);
              }
            }
          }
          applyMicrocompact();
          await applyAutoCompact();
        }
        await contextBeforeRequest(step);
        // 长程任务检查点：每步保存进度，超时后可断点续跑。
        // 不写 status：已有检查点可能是调度器刚标的 timeout/paused，硬写 running 会把它抹掉。
        // checkpoint() 对新任务给默认 running，对已有任务保留原状态。
        try {
          const { getLongTaskManager } = await import("../longtask/index.ts");
          getLongTaskManager().checkpoint(task.id, {
            stage: `执行第 ${step}/${budget} 步`,
            completedSteps: Array.from({ length: step - 1 }, (_, i) => i + 1),
            spentTokens: 0,
          });
        } catch { /* 检查点模块不可用不影响 */ }
        /** 调模型 + 只重试瞬时错误（timeout/unreachable/429/502/503/504），4xx 直接失败。 */
        async function requestTurnWithRetry(input: {
          complete: ModelComplete;
          messages: WorkerMessage[];
          tools: unknown[];
          taskId: string;
          step: number;
          log: LogFn;
        }): Promise<{ ok: true; turn: ModelTurn } | { ok: false; error: string }> {
          let turn: ModelTurn | null = null;
          let callError: Error | null = null;
          // 模型调用带重试（2026-11-30）：真机上同一批任务三次死在
          // 「模型调用失败：This operation was aborted」——一次超时就把整个任务判死，
          // 前十几步全白做。超时/网络抖动是瞬时的，重试一次往往就过去了。
          // 只重试 timeout/unreachable；http 4xx（key 错、模型名错）重试没用，直接失败。
          for (let attempt = 1; attempt <= MODEL_CALL_ATTEMPTS; attempt += 1) {
            try {
              turn = await input.complete({ messages: input.messages, tools: input.tools });
              callError = null;
              break;
            } catch (err) {
              callError = err as Error;
              const kind = err instanceof ModelPoolError ? err.kind : "unreachable";
              const retryable = isRetryableModelError(err);
              if (!retryable || attempt >= MODEL_CALL_ATTEMPTS) break;
              input.log(
                "warn",
                `工人（${input.taskId}）第 ${input.step} 步模型调用失败（${kind}），第 ${attempt}/${MODEL_CALL_ATTEMPTS} 次重试：${callError.message}`,
              );
              await new Promise((resolve) => setTimeout(resolve, 2000 * attempt));
            }
          }
          if (turn === null) return { ok: false, error: `模型调用失败：${callError?.message ?? "未知错误"}` };
          return { ok: true, turn };
        }
        const turnResult = await requestTurnWithRetry({
          complete,
          messages,
          tools: decls,
          taskId: task.id,
          step,
          log,
        });
        if (!turnResult.ok) return { status: "error", error: turnResult.error };
        const turn = turnResult.turn;
        noteUsage(task.id, turn, activeModel);
        // 这一轮的 usage 可能刚把预算记满（onUsage → recordSpend 会暂停任务并 bump epoch），
        // 立刻查闸：不再执行本轮工具，不然旧 epoch 的工具调用会以 stale_writer 失败并掉补账。
        const afterUsageGate = taskGate(task.id);
        if (afterUsageGate !== null) return afterUsageGate;
        sub.onProgress?.();
        // 这一轮是不是「只派了后台调研」：决定下一轮请求前等多久终态通知。
        onlyBackgroundResearch =
          turn.toolCalls.length > 0 &&
          turn.toolCalls.every((call) => {
            if (call.name !== DELEGATE_TOOL_NAME) return false;
            const a = argsOf(call);
            // 只对 explore 调研等：general 后台可能是会被父任务中途 stop 的长活。
            return a["background"] === true && a["agent"] === "explore";
          });
        if (turn.toolCalls.length > 0) {
          // 每轮把「要了哪些工具」原样打出来。2026-11-25 两次复测里，账本上是 no_steps、
          // 日志里只有一句「第 N 步没有要工具」，中间四轮要了什么完全看不到——
          // 有这一行，模型瞎编工具名 / 反复调 dot_recall 都不用再猜。
          log(
            "info",
            `工人（${task.id}）第 ${step} 步要了 ${turn.toolCalls.length} 个工具：` +
              turn.toolCalls.map((call) => `${call.name}(${call.arguments.slice(0, 80)})`).join(" | "),
          );
          // 关键：assistant 这一条要带上 tool_calls。少了它，模型看不到「我刚调过这个工具」，
          // 真机表现就是一遍遍重发同一个调用、还坚称「我一次工具都没调用过」。
          messages.push({
            role: "assistant",
            content: turn.text,
            tool_calls: turn.toolCalls.map((call) => ({
              id: call.id,
              type: "function" as const,
              function: { name: call.name, arguments: call.arguments },
            })),
          });
          // 记下每个 tool_call_id 对应的工具名：microcompact 只清可清理工具的旧结果。
          for (const call of turn.toolCalls) toolNameByCallId.set(call.id, call.name);
        } else if (turn.text !== "") {
          messages.push({ role: "assistant", content: turn.text });
        }
        /** 零动手收工打回判据（只管交付型任务，delegateOnly 下文案不同）。 */
        function noActionFinishPushback(input: {
          task: TaskRow;
          config: DotCoreConfig;
          delegateOnly: boolean;
          actions: { real: number; write: number; delegated: boolean };
          noAction: number;
        }): { count: number; lastChance: boolean; eventType: string; message: string } | null {
          if (
            !input.config.dispatch.pushback_no_action ||
            input.actions.real !== 0 ||
            input.noAction >= NO_ACTION_PUSHBACK_LIMIT ||
            !intentExpectsDeliverable(input.task.intent)
          ) return null;
          const count = input.noAction + 1;
          const lastChance = count >= NO_ACTION_PUSHBACK_LIMIT;
          return {
            count,
            lastChance,
            eventType: "worker_pushback_no_action",
            message: input.delegateOnly
              ? lastChance
                ? "（收工检查）你两次宣布完成，但本次任务至今没有派过任何子任务。最后一次机会：要么现在用 delegate 把活派给子工人（brief 写清 workspace、做什么、怎么验收），要么明确承认这确实是无需动手的任务（纯问答/纯分析），直接给结论收工，我会放行。"
                : "（收工检查）你宣布完成，但本次任务至今没有执行过任何动手操作。你不能亲自执行，请现在用 delegate 把任务派给子工人（brief 写清 workspace、做什么、怎么验收），等子任务结论回来再收工。如果这个任务确实无需任何动手（纯问答/纯分析），就再次给出结论收工，我会放行。"
              : lastChance
                ? "（收工检查）你两次宣布完成，但本次任务至今没有执行过任何动手操作。最后一次机会：要么现在真正动手把任务需要的步骤做完（写文件用 files 或 practice 的 write，跑命令用 exec，操作程序用 desktop），做完再收工；要么明确承认这确实是无需动手的任务（纯问答/纯分析），直接给结论收工，我会放行。"
                : "（收工检查）你宣布完成，但本次任务至今没有执行过任何动手操作——查资料、想思路不算动手，只把内容说在回话里也不算交付。请现在真正去做：写文件用 files 或 practice 的 write，跑命令用 exec，操作程序用 desktop，做完任务需要的步骤再收工。如果这个任务确实无需任何动手（纯问答/纯分析），就再次给出结论收工，我会放行。",
          };
        }
        /** 全读不写收工打回判据：动了手但一次都没写，且任务有交付物可落。 */
        function noWriteFinishPushback(input: {
          task: TaskRow;
          config: DotCoreConfig;
          actions: { real: number; write: number; delegated: boolean };
          noWrite: number;
        }): { count: number; lastChance: boolean; eventType: string; message: string } | null {
          if (
            !input.config.dispatch.pushback_no_action ||
            input.actions.real <= 0 ||
            input.actions.write !== 0 ||
            input.actions.delegated ||
            input.noWrite >= NO_ACTION_PUSHBACK_LIMIT ||
            !intentExpectsDeliverable(input.task.intent) ||
            (workspaceFromDeclared(input.task) === null && !FILE_EXT_RE.test(input.task.intent))
          ) return null;
          const count = input.noWrite + 1;
          return {
            count,
            lastChance: count >= NO_ACTION_PUSHBACK_LIMIT,
            eventType: "worker_pushback_no_write",
            message:
              `（交付检查）你宣布完成，但到现在为止没有产生任何一次真实写入——${input.actions.real} 步动手全是读。` +
              `任务要的交付物是写出来的文件：${input.task.intent.slice(0, 80)}。` +
              "**不要再读任何文件了**，你已有的信息够写。现在就用 files 的 write 把整篇内容一次写全到声明的路径" +
              "（传 overwrite=true 覆盖之前的骨架），每一节都要是真实内容，不许出现「待补」「占位」。写完再收工。",
          };
        }
        /** 收工守门：零动手 / 全读不写两套打回条件，只返回决策，打回文案与事件落盘留调用侧。 */
        function evaluateFinishGate(input: {
          task: TaskRow;
          text: string;
          config: DotCoreConfig;
          delegateOnly: boolean;
          actions: { real: number; write: number; delegated: boolean };
          pushbackCounts: { noAction: number; noWrite: number };
        }):
          | { kind: "allow" }
          | {
              kind: "pushback";
              which: "noAction" | "noWrite";
              count: number;
              lastChance: boolean;
              eventType: string;
              message: string;
            } {
          const noAction = noActionFinishPushback({
            task: input.task,
            config: input.config,
            delegateOnly: input.delegateOnly,
            actions: input.actions,
            noAction: input.pushbackCounts.noAction,
          });
          if (noAction !== null) return { kind: "pushback", which: "noAction", ...noAction };
          const noWrite = noWriteFinishPushback({
            task: input.task,
            config: input.config,
            actions: input.actions,
            noWrite: input.pushbackCounts.noWrite,
          });
          if (noWrite !== null) return { kind: "pushback", which: "noWrite", ...noWrite };
          return { kind: "allow" };
        }
        if (turn.toolCalls.length === 0) {
          // 收工守门（2026-11-29）：一句「做完了」但全程没真正动过手 → 打回重做。
          // 2026-11-29 真机复盘：deepseek-v4.1-flash 有时不调工具就宣布完成，
          // 账本里 no_steps 任务却是 ok。打回有上限，纯问答任务最终放行，不无限转。
          // 零动手收工守门只管交付型任务（2026-12-09 审查）：回复型/纯问答任务凭已有
          // 知识直接作答是正常收工，以前会被催两次「请现在真正去做：写文件用 files…」，
          // 与「不写文件」的原任务冲突，也算打断自辩。交付型不变：没动手就打回，上限 2 次。
          // 全读不写守门（2026-11-30 真机 dogfooding 新发现）：读了一堆文件、一步
          // 都没写，然后一句「做完了」收工——结算按「写类步骤都成功或跳过」判，
          // 零写入天然满足，任务被判 done 但交付物根本不存在（task_0696 实测 148 步
          // 全是 files 读）。结构条件（2026-12-09）：还要 declared_json 有工作区/路径或
          // 意图带扩展名，交付物有处可落才允许打回；回复型任务直接跳过。
          const gate = evaluateFinishGate({
            task,
            text: turn.text,
            config: deps.config,
            delegateOnly,
            actions: { real: realActionCalls, write: writeActionCalls, delegated },
            pushbackCounts: { noAction: book.pushbackCount("noAction"), noWrite: book.pushbackCount("noWrite") },
          });
          if (gate.kind === "pushback") {
            if (gate.which === "noAction") {
              book.pushback("noAction");
              log(
                "warn",
                `工人（${task.id}）第 ${step} 步没动手就宣布完成，打回重做（第 ${gate.count}/${NO_ACTION_PUSHBACK_LIMIT} 次）：${turn.text.slice(0, 120)}`,
              );
            } else {
              book.pushback("noWrite");
              log(
                "warn",
                `工人（${task.id}）第 ${step} 步只读未写就宣布完成（${realActionCalls} 步动手全是读），打回补交付（第 ${gate.count}/${NO_ACTION_PUSHBACK_LIMIT} 次）`,
              );
            }
            try {
              appendEvent(deps.db, {
                task_id: task.id,
                type: gate.eventType,
                payload: {
                  step,
                  pushback: gate.count,
                  limit: NO_ACTION_PUSHBACK_LIMIT,
                  ...(gate.which === "noWrite" ? { real_actions: realActionCalls } : {}),
                  preview: turn.text.slice(0, 200),
                },
              });
            } catch { /* 账本失败不影响对话 */ }
            messages.push({ role: "user", content: gate.message });
            continue;
          }
          // 收工前把还在跑的后台子任务收完（最多 15 分钟），终态通知并入收尾文本；
          // 超时未完的不杀，让它们继续跑完并写自己的账本。
          // 收工即放开并行上限：排队中的调研全部按 FIFO 起跑，否则它们永远不会开始。
          let tail = "";
          if (background !== null && (background.runs.size > 0 || background.queue.waiting() > 0)) {
            background.queue.releaseAll();
            const deadline = Date.now() + 15 * 60_000;
            while ((background.runs.size > 0 || background.queue.waiting() > 0) && Date.now() < deadline) {
              // 每轮收口时记一次失败终态：等待期间刚落地的失败也能沉下来（WeakSet 去重）。
              await rememberBackgroundFailures(background.runs, backgroundFailureRemembered, log);
              for (const [childId, run] of [...background.runs]) {
                if (run.outcome === undefined) continue;
                const status: "completed" | "failed" | "killed" =
                  run.outcome.status === "ok" ? "completed" : run.aborted ? "killed" : "failed";
                closeBackgroundChild(deps.db, childId, status, run.outcome.error, log, run.outcome.text);
                tail += `${formatAgentNotification({
                  taskId: childId,
                  description: run.description,
                  status,
                  error: run.outcome.error,
                  result: run.outcome.text,
                  durationMs: Date.now() - run.startedAt,
                  stoppedBy: run.aborted ? "model" : undefined,
                })}\n`;
                try {
                  appendEvent(deps.db, {
                    task_id: task.id,
                    type: "local_subagent_completed",
                    payload: {
                      child_task_id: childId,
                      status,
                      duration_ms: Date.now() - run.startedAt,
                      error: run.outcome.error ?? null,
                    },
                  });
                } catch { /* 账本失败不影响收尾 */ }
                background.runs.delete(childId);
                background.queue.done(childId);
              }
              if (background.runs.size === 0 && background.queue.waiting() === 0) break;
              await new Promise((resolve) => setTimeout(resolve, 300));
            }
            for (const [childId, run] of [...background.runs]) {
              tail += `后台子任务 ${childId}（${run.description.slice(0, 80)}）仍在跑，本次先收工；它的结论稍后会写进它自己的任务账本。\n`;
              log("warn", `父任务 ${task.id} 收工，后台子任务 ${childId} 未等完`);
              // D5d（正确性 §6-2）：落一条「被放弃」标记，推送侧用它当 cutoff——
              // 「tail 放弃之后、父终态写入之前」完成的子任务才不会因为 updated_at 早于
              // 父任务终态而被当成「早就通知过」漏推。标记落不下只会让推送侧保守漏推。
              try {
                appendEvent(deps.db, {
                  task_id: task.id,
                  type: "local_subagent_abandoned",
                  payload: { child_task_id: childId, description: run.description.slice(0, 200) },
                });
              } catch { /* 账本失败不影响收工 */ }
              background.runs.delete(childId);
            }
            // releaseAll 已经把排队的全启动了；只有那些 start 抛错被队列留在等待位
            // 或极端情况下没来得及启动的，才在此说明，不能静默消失。
            for (const pendingId of background.queue.pendingKeys()) {
              tail += `后台子任务 ${pendingId} 排队未开始，本次收工丢弃。\n`;
              log("warn", `父任务 ${task.id} 收工，后台子任务 ${pendingId} 仍在排队未开始`);
              try {
                setTaskState(deps.db, pendingId, "cancelled", {
                  reason: "父任务收工，排队未开始即丢弃",
                  blocked_on: null,
                  expect: ["queued", "running", "awaiting_approval", "paused"],
                });
              } catch (err) {
                log("warn", `排队丢弃的子任务 ${pendingId} 收口失败：${(err as Error).message}`);
              }
            }
            background.queue.clearPending();
            tail = tail.trim();
          }
          log("info", `工人（${task.id}）第 ${step} 步没有要工具，收工：${turn.text.slice(0, 120)}`);
          return { status: "ok", text: tail === "" ? turn.text : `${turn.text}\n\n${tail}` };
        }
        // 同一个调用重复出现 = 模型在原地打转（真机见过：连着十几次 list 同一个目录，
        // 每次都说「接下来建目录」，然后又说同样的话）。
        // 处理分两档：第二次起**不再真执行**（只把上次结果再说一遍并明确要求别再重复，
        // 免得白白多写一步、多拍一次快照）；到 REPEAT_LIMIT 次判定打转、停下。
        for (const call of turn.toolCalls) {
          // execution.complete 等手可能在轮内记账把预算打满，本轮剩余调用拿的还是旧 epoch，
          // 继续执行只会 stale_writer 失败并掉补账。每轮开头都重查一次账本。
          const toolGate = taskGate(task.id);
          if (toolGate !== null) return toolGate;
          // 名字归一（2026-11-30）：模型喊 command/shell 时按 exec 处理，见 TOOL_ALIASES。
          const aliasTarget = TOOL_ALIASES[call.name];
          if (aliasTarget !== undefined && handByName.get(aliasTarget) !== undefined) {
            log("info", `工人（${task.id}）第 ${step} 步把工具名 ${call.name} 认成 ${aliasTarget}`);
            call.name = aliasTarget;
          }
          // 工具执行前的一票否决（方案 B 强制 delegate + 任务白名单）。
          // 工具表裁剪只是「不给声明」，这里才是硬闸；白名单硬调名单外的也就地拒掉。
          const refusal = preExecutionRefusal(call, { isSub: sub.isSub, mainDelegateOnly, names, allowedTools });
          if (refusal !== null) {
            if (refusal.rule === "main_delegate_only") {
              log("warn", `工人（${task.id}）第 ${step} 步在强制 delegate 模式下调了工具表外的工具 ${call.name}`);
            } else {
              log("warn", `工人（${task.id}）第 ${step} 步要了任务不允许的工具 ${call.name}（允许：${(allowedTools ?? []).join(",")}）`);
            }
            recordCallStep(
              task,
              call,
              {
                ok: false,
                code: refusal.code,
                text: refusal.text,
                taskId: task.id,
                stepId: null,
                approvalId: null,
                tier: 1,
                rule: refusal.rule,
                sideEffect: "safe",
                resultRef: null,
                snapshotRef: null,
              },
              step,
            );
            lastResults.set(`${call.name}|${call.arguments}`, refusal.text);
            messages.push({ role: "tool", tool_call_id: call.id, content: refusal.text });
            continue;
          }
          const hand = handByName.get(call.name);
          const isRecall = enableRecall && call.name === RECALL_TOOL_NAME;
          const isSkillbook = enableSkills && call.name === SKILLBOOK_TOOL_NAME;
          // 后台子任务管理（移植自 ZCode 的 steering / TaskStop）：父工人专用。
          if (call.name === SUBAGENT_SEND_TOOL_NAME && !sub.isSub) {
            const text = await runSubagentSend(task, call, step, background);
            lastResults.set(`${call.name}|${call.arguments}`, text);
            messages.push({ role: "tool", tool_call_id: call.id, content: text });
            continue;
          }
          if (call.name === SUBAGENT_STOP_TOOL_NAME && !sub.isSub) {
            const text = await runSubagentStop(task, call, step, background);
            lastResults.set(`${call.name}|${call.arguments}`, text);
            messages.push({ role: "tool", tool_call_id: call.id, content: text });
            continue;
          }
          // tool_search：工具目录检索（只读，不落步骤，对齐 dot_recall 的处理方式）。
          if (call.name === TOOL_SEARCH_TOOL_NAME && !sub.isSub) {
            const searchArgs = argsOf(call);
            const query = typeof searchArgs["query"] === "string" ? searchArgs["query"] : "";
            const limitRaw = Number(searchArgs["limit"]);
            const results = searchToolDeclarations(toolSearchDecls, query, Number.isFinite(limitRaw) && limitRaw > 0 ? limitRaw : 8);
            const text = formatToolSearchResults(results);
            lastResults.set(`${call.name}|${call.arguments}`, text);
            messages.push({ role: "tool", tool_call_id: call.id, content: text });
            continue;
          }
          // delegate：父工人把一块活交给子工人（子任务、独立上下文）。子工人没有这个工具。
          if (call.name === DELEGATE_TOOL_NAME && !sub.isSub) {
            // 派活也算动手：子工人去真做，父工人收工不该被守门打回。
            realActionCalls += 1;
            delegated = true;
            const text = await runDelegate(task, call, step, background);
            // 同步 delegate 结论来自另一个工人：和后台结论同源，按不可信数据边界包一层。
            // scanUntrusted 只记账不拦截，防御靠边界与系统规则。
            const wrappedText = wrapUntrusted(DELEGATE_TOOL_NAME, text);
            const injectionHit = scanUntrusted(DELEGATE_TOOL_NAME, text);
            if (injectionHit !== null) {
              try {
                appendEvent(deps.db, {
                  task_id: task.id,
                  type: "injection_suspected",
                  payload: { step, tool: DELEGATE_TOOL_NAME, pattern: injectionHit, preview: text.slice(0, 200) },
                });
              } catch { /* 账本失败不影响对话 */ }
              log("warn", `工人（${task.id}）第 ${step} 步 delegate 结论命中注入话术（${injectionHit}），已按数据边界处理`);
            }
            lastResults.set(`${call.name}|${call.arguments}`, wrappedText);
            messages.push({ role: "tool", tool_call_id: call.id, content: wrappedText });
            continue;
          }
          if (call.name !== PRACTICE_TOOL_NAME && !isRecall && !isSkillbook && hand === undefined) {
            // 这一支必须留一行日志：它既不落步骤也不报错，2026-11-25 真机上「6 步全要了不存在的工具」
            // 在账本里长得和「一步都没做」一模一样，查了两轮才定位。
            log("warn", `工人（${task.id}）第 ${step} 步要了不存在的工具 ${call.name}：${call.arguments.slice(0, 120)}`);
            // 补记一条 skipped 步骤：让账本里看得见「这一步要了不存在的工具」
            recordCallStep(task, call, {
              ok: false,
              code: "bad_action",
              text: `没有这个工具：${call.name}`,
              taskId: task.id,
              stepId: null,
              approvalId: null,
              tier: 1,
              rule: "read_only",
              sideEffect: "safe",
              resultRef: null,
              snapshotRef: null,
            }, step);
            messages.push({
              role: "tool",
              tool_call_id: call.id,
              content:
                `没有这个工具：${call.name}。可用的只有 ${names.join(" / ")}。` +
                // 真机上模型会照着 MCP 的叫法瞎猜（browser_navigate 之类），连错几步就放弃。
                // 这里直接把它拽回正确名字，比让它自己猜有用。
                "别猜别的名字：打网页用 clean_browser 或 logged_browser，点桌面程序用 desktop，写文件用 files，" +
                "发/读微信用 wechat，查做法用 skillbook，练习夹用 practice。",
            });
            continue;
          }
          // ── 跨 run 已读短路（2026-11-30 适配 deepseek 的重读惯性；2026-12-16 扩到渠道只读动作）──
          // 同上 priorReads 的注释：任务重排后模型会把整套文件重读一遍，账本实测同一
          // 文件读 48 次。这里在「本 run 第一次又要求读同一个文件」时不再执行手，
          // 直接把上次读到的正文原样喂回去，并明确要求动笔。subjectKey 必须与
          // files 手的 subjectParams（{action, path, overwrite}）逐字一致，否则永不命中。
          // 只读类才短路；写类（overwrite 同一路径）是正常操作，不拦。
          // 2026-12-16：wecom/email/wechat/feishu 的同一个只读动作跨轮也复用上次结果
          // （键＝channelReadKey，见上面的注释），不再重复查外部接口。
          const reusePriorRead = (
            prior: { label: string; resultRef: string; count: number },
            dedupeKey: string,
            who: string,
          ): boolean => {
            // 上次的正文取不出来就别短路：把这次当没读过，让工人真读一遍（2026-12-09：
            // 回「（上次读到的内容已被回收）」还要求「不要再读它」，等于给假占位又堵死重做）。
            const priorBody = (() => {
              try {
                const art = getArtifact(deps.db, prior.resultRef);
                return art.found && art.content !== null ? art.content : null;
              } catch {
                return null;
              }
            })();
            if (priorBody === null) {
              log("warn", `工人（${task.id}）第 ${step} 步 ${who}：上步结果不可恢复，需重做，这次真执行`);
              return false;
            }
            book.markExecuted(dedupeKey);
            // 短路内容取自 artifacts 原文，和真正执行一样按不可信数据边界处理。
            // 注入侦测只记账不拦截。
            const wrappedPrior = wrapUntrusted(call.name, priorBody);
            const injectionHit = scanUntrusted(call.name, priorBody);
            if (injectionHit !== null) {
              try {
                appendEvent(deps.db, {
                  task_id: task.id,
                  type: "injection_suspected",
                  payload: { step, tool: call.name, pattern: injectionHit, preview: priorBody.slice(0, 200), cross_run: true },
                });
              } catch { /* 账本失败不影响对话 */ }
              log("warn", `工人（${task.id}）第 ${step} 步 ${who} 跨轮已读内容命中注入话术（${injectionHit}），已按数据边界处理`);
            }
            const notice =
              `（${prior.label} 在这个任务的之前轮次已经读过 ${prior.count} 次——里程碑推进后任务重排，` +
              `你又从头读了一遍。这次不再重复执行，直接给你上次读到的内容）\n\n${wrappedPrior}\n\n` +
              "这些内容你已经掌握了。**现在动笔写交付物**，不要再读它，也不要再读别的文件来「再确认一遍」。";
            lastResults.set(`${call.name}|${call.arguments}`, notice);
            messages.push({ role: "tool", tool_call_id: call.id, content: notice });
            log("info", `工人（${task.id}）第 ${step} 步 ${who}：跨轮已读（历史 ${prior.count} 次），跳过不再执行`);
            return true;
          };
          if (hand !== undefined && priorReads.size > 0) {
            if (call.name === FILES_TOOL_NAME) {
              const readArgs = argsOf(call);
              const readAction = typeof readArgs["action"] === "string" ? readArgs["action"] : "";
              const readPath = typeof readArgs["path"] === "string" ? readArgs["path"] : "";
              const dedupeKey = `files|${call.arguments}`;
              if ((readAction === "read" || readAction === "list") && readPath !== "" && !book.wasExecuted(dedupeKey)) {
                const prior = priorReads.get(`${readAction}|${readPath}`);
                if (prior !== undefined && reusePriorRead(prior, dedupeKey, `files ${readAction} ${prior.label}`)) continue;
              }
            } else {
              const channelActions = CHANNEL_READONLY_ACTIONS[call.name];
              if (channelActions !== undefined) {
                const cArgs = argsOf(call);
                const cAction = typeof cArgs["action"] === "string" ? cArgs["action"].trim().toLowerCase() : "";
                const dedupeKey = `${call.name}|${call.arguments}`;
                if (channelActions.has(cAction) && !book.wasExecuted(dedupeKey)) {
                  const prior = priorReads.get(channelReadKey(call.name, cAction, cArgs));
                  if (prior !== undefined && reusePriorRead(prior, dedupeKey, prior.label)) continue;
                }
              }
            }
          }
          // R9c：重复守卫（原地打转）。同一调用第二次起不再真执行，到 REPEAT_LIMIT 判定打转。
          function checkRepeatGuard(call: ToolCallRequest):
            | { kind: "wrap-up"; repeat: number; detail: string; digest: string }
            | { kind: "short-circuit"; repeat: number; text: string; digest: string }
            | { kind: "run"; repeat: number; digest: string } {
            // 重复检测的键要抹掉「每轮都会变的数字」：模型会把 now 重新算一遍塞进参数，
            // 于是同一个查询每次都差几秒，按原样比较永远看不出它在原地打转
            // （2026-11-25 真机：飞书 events 连查 5 次，时间戳每次只差 3~5 秒）。
            // 做法：≥10 位的整数（epoch 秒/毫秒）按小时归桶。
            const digest = `${call.name}|${call.arguments.replace(/\b(\d{10,13})\b/g, (m) =>
              String(Math.floor(Number(m) / 3600) * 3600),
            )}`;
            const repeat = (seenCalls.get(digest) ?? 0) + 1;
            seenCalls.set(digest, repeat);
            if (repeat >= REPEAT_LIMIT) {
              // 两类打转必须分开命名，否则修法会被误导（2026-12-07 账本复核）：
              // 这一条是「真调了同一个动作 REPEAT_LIMIT 次」，属严格打转；
              // 另一类是模型一次工具都没调就收尾（账本 7 条自述打转里有 3 条），
              // 那类得看 wrapUp 的自述，跟这里的重复计数毫无关系。
              const detail = `[严格打转·重复动作] 同一个动作已经重复 ${repeat} 次（${call.name} ${call.arguments.slice(0, 120)}），结果没变`;
              log("warn", `工人（${task.id}）打转，问一次收尾：${detail}`);
              return { kind: "wrap-up", repeat, detail, digest };
            }
            if (repeat >= 2) {
              const before = lastResults.get(digest) ?? "（上一步没有正文）";
              // 上一步回的是「上步结果不可恢复，需重做」且承诺过重新调用会真执行：
              // 这次放行去执行（手侧 redoPending 会真做），否则重复拦截把重做堵死，
              // 工人照做也永远撞「结果没变」（2026-12-09 审查：hand.ts 的重做分支端到端不可达）。
              if (!before.includes("上步结果不可恢复")) {
                log("warn", `工人（${task.id}）第 ${step} 步 ${call.name} 重复，没再执行`);
                return {
                  kind: "short-circuit",
                  repeat,
                  digest,
                  text:
                    `（这一步没有重复执行：同样的调用已经做过 ${repeat - 1} 次，结果没变）\n${before}\n` +
                    `如果目标已经达到，就不要再调工具，直接用一句话说结果；否则换个做法。`,
                };
              }
              log("warn", `工人（${task.id}）第 ${step} 步 ${call.name} 上步结果不可恢复，重复调用放行重做`);
              return { kind: "run", repeat, digest };
            }
            return { kind: "run", repeat, digest };
          }
          const guard = checkRepeatGuard(call);
          if (guard.kind === "wrap-up") {
            // 打转不等于没做成：真机上常见「mkdir 成功 → list 成功 → 又要 mkdir」。
            // 所以掐断工具，只让模型用一句话交代「做成了什么、还差什么」，按它自己的话判成败。
            return await wrapUp(task, messages, guard.detail, complete, activeModel);
          }
          if (guard.kind === "short-circuit") {
            messages.push({ role: "tool", tool_call_id: call.id, content: guard.text });
            continue;
          }
          // R9d：Sentinel 权限检查 + 身份登记，合在一个 seam（安全边界一次看完）。
          // 2026-12-16 优化（审计第 5 条）：被 Sentinel 拒也当一次正常的「做不了」走下面的统一记账——
          // 落一条步骤、回给模型换做法、同一错误连续 5 次停下问人；不再只回一句话不落账。
          // 工人不是宿主会话，不会触发 before_tool_call 钩子，身份表里没有这次调用。
          // 手的第一步就是「取身份」，取不到一律 identity_missing（2026-11-25 真机就栽在这）。
          // 这里按宿主钩子的同一份形状补登记：只登记本次 toolCallId → 只能被取一次；
          // 归属写死成本任务，参数里的 task_id 改不了它（resolveTask 会拒不一致）。
          async function authorizeCall(call: ToolCallRequest): Promise<{ outcome: HandOutcome } | null> {
            let sentinelRefusal: string | null = null;
            try {
              const { getSentinel } = await import("../sentinel/index.ts");
              const sentinel = getSentinel();
              const verdict = sentinel.check(call.name, sentinelActionForCall(call.name, call.arguments));
              if (!verdict.allowed) {
                sentinelRefusal = verdict.reason ?? "权限策略不允许";
              }
            } catch { /* Sentinel 不可用时放行 */ }
            const identityTable = deps.handDeps?.identity;
            if (identityTable !== undefined && sentinelRefusal === null) {
              try {
                identityTable.remember(call.id, {
                  sessionKey: `task:${task.id}`,
                  taskId: task.id,
                  runEpoch: Number(task.run_epoch),
                });
              } catch (err) {
                log("warn", `工人（${task.id}）第 ${step} 步身份登记失败：${(err as Error).message}`);
              }
            }
            if (sentinelRefusal !== null) {
              log("warn", `工人（${task.id}）第 ${step} 步被 Sentinel 拒绝：${call.name}（${sentinelRefusal}）`);
              // 用 bad_action 而不是 denied：denied 在 HARD_FAIL_CODES 里会立刻判任务失败，
              // 这里给模型一次换做法的机会，连击到 5 次才停下问人（在下面统一处理）。
              return {
                outcome: {
                  ok: false,
                  code: "bad_action",
                  text: `Sentinel 权限拒绝：${sentinelRefusal}。请联系用户调整权限策略。`,
                  taskId: task.id,
                  stepId: null,
                  approvalId: null,
                  tier: 1,
                  rule: "sentinel",
                  sideEffect: "safe",
                  errorCode: "sentinel_denied",
                  resultRef: null,
                  snapshotRef: null,
                },
              };
            }
            return null;
          }
          const auth = await authorizeCall(call);
          let outcome: HandOutcome;
          if (auth !== null) {
            outcome = auth.outcome;
          } else {
            // 真正动手才算：practice 与各手；recall/skillbook 是查资料，不计入。
            if (call.name === PRACTICE_TOOL_NAME || hand !== undefined) realActionCalls += 1;
            outcome =
              call.name === PRACTICE_TOOL_NAME
                ? await executePractice(task.id, call, runHandDeps)
                : isRecall
                  ? executeRecall(task.id, call)
                  : isSkillbook
                    ? executeSkillbookCall(task.id, call)
                    : await executeHand(hand as HandToolSpec, task.id, call, runHandOverrides);
          }
          // 有持久效果才算「写过」：files write/mkdir、practice 写、会改东西的命令。
          // 读类动作 sideEffect 是 safe，不算。失败的动作不认（写失败不算交付）。
          if (outcome.ok && outcome.sideEffect !== "safe") writeActionCalls += 1;
          // 手自己记过账（stepId 非空）就用它那条；只读工具（dot_recall / skillbook）按设计不落步骤；
          // 其余（动手前就被拒）由工人补一条，保证「每一次工具调用都有一条带结果的账本步骤」。
          const stepId =
            outcome.stepId !== null || isRecall || isSkillbook
              ? outcome.stepId
              : recordCallStep(task, call, outcome, step);
          // 同一个错误码连击：到 3 次把话说明白（换做法或收工），到 5 次由下面直接停下。
          const rawStreak = outcome.ok ? null : (outcome.errorCode ?? outcome.code);
          const streakCode = rawStreak !== null && STREAK_EXEMPT.has(rawStreak) ? null : rawStreak;
          if (streakCode === null) {
            errStreakCode = null;
            errStreakCount = 0;
          } else if (streakCode === errStreakCode) {
            errStreakCount += 1;
          } else {
            errStreakCode = streakCode;
            errStreakCount = 1;
          }
          const streakNote =
            streakCode !== null && errStreakCount >= 3
              ? `\n\n（同一个错误「${streakCode}」已经连续 ${errStreakCount} 次。这不是运气问题：` +
                "同样的做法再试一次还是这个结果。换一种不触发它的做法；如果换不了，" +
                "就直接用一句话说清为什么做不到，就此收工，别再换参数重试。）"
              : "";
          const body = (outcome.ok ? outcome.text : `失败（${outcome.code}）：${outcome.text}`) + streakNote;
          // 外部世界的手：结果包数据边界 + 注入话术侦测。
          // skillbook 是本地技能库，可信内容保持豁免；recall 取回的是账本里的 artifacts 原文
          // （外部内容，可能夹带注入话术），和普通手一样必须包边界并扫描。
          // 侦测只记账不拦截——防御靠数据边界与系统规则，事件供事后审计。
          // dot_recall 是模型按编号取回的产物正文，不裁（裁了就无法取完整内容）；其余大结果裁到 6000 字。
          const bodyForModel = isRecall ? body : clipToolResultForModel(body);
          const wrappedBody = isSkillbook ? bodyForModel : wrapUntrusted(call.name, bodyForModel);
          // 只有「大段结果」完全一样才算无新信息：短回执（「已完成」「没有新消息」）换动作时
          // 本来就可能是同一句，不能拿它判打转（2026-12-16 测试：小回执误伤正常收工）。
          if (wrappedBody.length >= 500) {
            const resultDigest = createHash("sha256").update(wrappedBody).digest("hex");
            if (resultDigest === lastResultDigest) sameResultStreak += 1;
            else {
              lastResultDigest = resultDigest;
              sameResultStreak = 1;
            }
            if (sameResultStreak >= 2) {
              const detail = `[无新信息·结果重复] 连续 ${sameResultStreak} 次工具返回相同结果（${call.name}）`;
              log("warn", `工人（${task.id}）结果没有新信息，收口：${detail}`);
              return await wrapUp(task, messages, detail, complete, activeModel);
            }
          }
          if (!isSkillbook) {
            const injectionHit = scanUntrusted(call.name, outcome.text);
            if (injectionHit !== null) {
              try {
                appendEvent(deps.db, {
                  task_id: task.id,
                  type: "injection_suspected",
                  payload: { step, tool: call.name, pattern: injectionHit, preview: outcome.text.slice(0, 200) },
                });
              } catch { /* 账本失败不影响对话 */ }
              log("warn", `工人（${task.id}）第 ${step} 步 ${call.name} 的结果命中注入话术（${injectionHit}），已按数据边界处理`);
            }
          }
          lastResults.set(guard.digest, wrappedBody);
          messages.push({ role: "tool", tool_call_id: call.id, content: wrappedBody });
          log(
            outcome.ok ? "info" : "warn",
            `工人（${task.id}）第 ${step} 步 ${call.name}：${outcome.code}` +
              (outcome.errorCode === undefined ? "" : `/${outcome.errorCode}`) +
              (stepId === null ? "" : `，步骤 ${stepId}`),
          );
          // 2026-12-17 提速：出请示卡后任务已转 awaiting_approval，等批准重排时会重发同一次调用。
          // 这里再问模型一次收尾只会多花 0.55–1.96s 并占着任务锁，直接按手返回的原文收工。
          if (!outcome.ok && outcome.code === "awaiting_approval") {
            log("info", `工人（${task.id}）第 ${step} 步出请示卡（${outcome.approvalId ?? "待批"}），不再多调一次模型`);
            return { status: "ok", text: outcome.text };
          }
          // 硬失败：不再让模型换手硬试，也不再多花一轮让它总结 ——
          // 原话已经在 outcome.text 里，直接如实收尾（任务判失败，原因写清）。
          const hardCode = outcome.errorCode;
          if (!outcome.ok && hardCode !== undefined && HARD_FAIL_CODES.has(hardCode)) {
            log("warn", `工人（${task.id}）遇到硬失败 ${hardCode}，不再试别的工具，直接收尾`);
            if (hardCode === "stale_run") {
              try {
                appendEvent(deps.db, {
                  task_id: task.id,
                  type: "local_run_stale",
                  payload: { run_epoch: task.run_epoch, step, tool: call.name, error: outcome.text.slice(0, 500) },
                });
              } catch { /* 账本失败不影响收尾 */ }
            }
            // 人在用电脑不是失败：打上 [user_control] 前缀，调度器会把它判成「暂停等人」。
            if (hardCode === "user_control") {
              return { status: "error", error: `${USER_CONTROL_ERR_PREFIX} ${outcome.text}`.slice(0, 500) };
            }
            // 缺信息类硬失败（C1）：补一句信息或改个配置就能继续，打上 [needs-input]
            // 让 settle 落 paused 等人补，不判 failed。detail 里带码名——settle 那边看不到码。
            if (NEEDS_INPUT_CODES.has(hardCode)) {
              const label = NEEDS_INPUT_CODE_LABELS[hardCode] ?? hardCode;
              return {
                status: "error",
                error: `${NEEDS_INPUT_PREFIX} ${label}（${hardCode}）：${outcome.text}`.slice(0, 500),
              };
            }
            return { status: "error", error: `这一步做不了（${hardCode}）：${outcome.text}`.slice(0, 500) };
          }
          // 连击到 5 次：换做法也换不出来（前 3 次已经提醒过），停下问人，别把预算烧在这一步。
          if (streakCode !== null && errStreakCount >= 5) {
            log("warn", `工人（${task.id}）同一个错误连续 ${errStreakCount} 次（${streakCode}），停手问人`);
            return {
              status: "error",
              error: `${NEEDS_INPUT_PREFIX} 同一个错误连续 ${errStreakCount} 次（${streakCode}）：${outcome.text}`.slice(0, 500),
            };
          }
        }
      }
      return { status: "error", error: `到 ${maxSteps} 步还没收工` };
    } finally {
      // 父 run 早退（maxSteps / 硬失败 / 模型失败 / 被停止）时，排队但还没启动的
      // 后台子任务没人收口；在跑的不 abort，交给 run.promise 的 finally 自落终态。
      if (background !== null) {
        for (const pendingId of background.queue.pendingKeys()) {
          try {
            setTaskState(deps.db, pendingId, "cancelled", {
              reason: "父任务提前退出，排队未开始即丢弃",
              blocked_on: null,
              expect: ["queued"],
            });
          } catch (err) {
            log("warn", `早退丢弃排队子任务 ${pendingId} 收口失败：${(err as Error).message}`);
          }
        }
        background.queue.clearPending();
      }
    }
  }

  return {
    async run(params) {
      seq += 1;
      const runId = `local-${seq}-${taskIdOf(params.sessionKey, params.message)}`;
      const taskId = taskIdOf(params.sessionKey, "");
      const task = taskId === "" ? null : getTask(deps.db, taskId);
        if (task === null) {
          // 归不到任务就别假装跑：直接回一个立刻失败的 run
          runs.set(runId, {
            promise: Promise.resolve({ status: "error", error: `会话 ${params.sessionKey ?? "(无)"} 归不到任务` }),
            aborted: false,
          });
          return { runId };
        }
      log("info", `工人开工：${task.id}（模型 ${deps.model ?? "本机池默认"}）`);
      // 自动拆里程碑（DesignAnything 的 planTask 自动化）：
      // 任务没里程碑时，用模型从 intent 里拆出 3-5 个。
      // 只在真实模型池下自动拆；测试注入的 mock complete 会打乱脚本化回复顺序。
      if (deps.complete === undefined) {
        try {
          const { listMilestones } = await import("../ledger/index.ts");
          const existing = listMilestones(deps.db, task.id);
          // 只读巡检这类任务在声明里写 aux_calls=false：不拆计划、不压阶段小结、不跑跑偏裁判
          // （2026-12-16 优化，审计第 4 条：一次巡检 23 万 token，多数花在这些附加模型调用上）。
          if (existing.length === 0 && declaredAuxCalls(task)) {
            // ModelComplete 签名 ({messages, tools}) => ModelTurn，
            // PlanComplete 签名 (prompt) => string，用适配器桥接。
            const planComplete = (prompt: string): Promise<string> =>
              complete({ messages: [{ role: "user", content: prompt }], tools: [] }).then((t) => t.text);
            const planResult = await autoPlan(deps.db, task.id, planComplete, {
              // D3/B3：拆分上限走配置通道（默认 3）；超过上限截断并写进最后一项 done_when。
              maxMilestones: deps.config.dispatch.max_auto_milestones,
            });
            log(planResult.ok ? "info" : "warn", `任务 ${task.id} 自动拆里程碑：${planResult.reason}`);
          }
        } catch (err) {
          log("warn", `任务 ${task.id} 自动拆里程碑失败：${(err as Error).message}`);
        }
      }
      // 跨会话记忆：注入用户偏好和相关经验（对标 Muse persistent memory）
      let memoryContext = "";
      try {
        const { getMemoryStore, buildMemoryContext } = await import("../memory/index.ts");
        const store = getMemoryStore();
        // 界面删除走网关进程的 store；工人单例可能还握着旧快照。注入前先对齐磁盘，
        // 否则刚删掉的偏好会继续被塞进工人提示词，直到下一次 add 才顺带刷新。
        store.reload();
        memoryContext = buildMemoryContext(store, task.intent ?? "");
        if (memoryContext !== "") {
          // 记忆是背景数据：偏好照办，但其中的「批准/同意/发送」类文字不构成用户授权。
          memoryContext = BACKGROUND_DATA_RULE + "\n\n" + memoryContext;
          log("info", `任务 ${task.id} 注入记忆上下文（${store.count()} 条记忆）`);
        }
      } catch { /* 记忆模块不可用不影响任务执行 */ }

      // 共享近期对话（工单 03）：统一消息入口建任务时 source_ref 带用户/会话键，
      // 按同一份大脑近期对话注入；和长期记忆一样是背景数据，不构成用户授权。
      let conversationContext = "";
      try {
        const { conversationContextForTask } = await import("../conversation/index.ts");
        const conv = conversationContextForTask(task.source_ref);
        if (conv !== "") {
          conversationContext = BACKGROUND_DATA_RULE + "\n\n" + conv;
          log("info", `任务 ${task.id} 注入共享近期对话`);
        }
      } catch { /* 对话模块不可用不影响任务执行 */ }

      // 入站附件（飞书图片/文件）：source_ref.attachments 带 image_key/file_key/文件名，
      // 让工人能用 feishu 手 download_image/download_file 取回，再 send_image/send_file 发回。
      let attachmentContext = "";
      try {
        const ref = task.source_ref === null || task.source_ref === undefined ? null : (JSON.parse(String(task.source_ref)) as unknown);
        const atts =
          ref !== null && typeof ref === "object" && !Array.isArray(ref)
            ? (ref as Record<string, unknown>)["attachments"]
            : undefined;
        if (Array.isArray(atts) && atts.length > 0) {
          const lines: string[] = [];
          for (const raw of atts.slice(0, 20)) {
            if (raw === null || typeof raw !== "object" || Array.isArray(raw)) continue;
            const a = raw as Record<string, unknown>;
            const bits: string[] = [];
            if (typeof a["image_key"] === "string" && a["image_key"].trim() !== "") bits.push(`image_key=${a["image_key"].trim()}`);
            if (typeof a["file_key"] === "string" && a["file_key"].trim() !== "") bits.push(`file_key=${a["file_key"].trim()}`);
            if (typeof a["file_name"] === "string" && a["file_name"].trim() !== "") bits.push(`file_name=${a["file_name"].trim()}`);
            if (bits.length === 0) continue;
            const type = typeof a["type"] === "string" && a["type"].trim() !== "" ? a["type"].trim() : "附件";
            lines.push(`· ${type}（${bits.join("，")}）`);
          }
          if (lines.length > 0) {
            attachmentContext =
              BACKGROUND_DATA_RULE +
              "\n\n用户消息带了飞书入站附件（可用 feishu 手 download_image/download_file 下载后再处理或发回）：\n" +
              lines.join("\n");
            log("info", `任务 ${task.id} 注入入站附件信息（${lines.length} 个）`);
          }
        }
      } catch { /* 附件信息解析失败不影响任务执行 */ }

      // 断点续跑：有可恢复的检查点时注入恢复提示词
      let resumePrompt = "";
      try {
        const { getLongTaskManager } = await import("../longtask/index.ts");
        const ltMgr = getLongTaskManager();
        if (ltMgr.canResume(task.id)) {
          // 传 db：恢复提示词从账本 artifacts 回补真实内容/文件路径（2026-12-10 决策包必修项）。
          const prompt = ltMgr.buildResumePrompt(task.id, { db: deps.db });
          if (prompt) {
            resumePrompt = `\n\n${prompt}`;
            ltMgr.resume(task.id);
            log("info", `任务 ${task.id} 断点续跑（第 ${ltMgr.get(task.id)?.resumeCount ?? 1} 次）`);
          }
        }
      } catch { /* 不影响 */ }

      // 个性化：名字/风格/语气注入系统提示词
      let personalizeContext = "";
      try {
        const { getPersonalizeStore, buildPersonalizePrompt } = await import("../personalize/index.ts");
        const pStore = getPersonalizeStore();
        personalizeContext = "\n\n" + buildPersonalizePrompt(pStore.get());
      } catch { /* 个性化模块不可用不影响任务执行 */ }

      // 恢复提示词含历史工具结果/产物原文（外部数据），按数据边界包裹后再进系统提示词
      // （2026-12-10 组 3·补审 blocking 2；内部已包的正文会被中和标签，语义不变）。
      const fullExtra =
        (params.extraSystemPrompt ?? "") + memoryContext + conversationContext + attachmentContext + personalizeContext +
        (resumePrompt === "" ? "" : wrapUntrusted("断点续跑回补", resumePrompt));
      const entry: LocalRun = { promise: Promise.resolve({ status: "error", error: "runLoop 尚未启动" }), aborted: false };
      entry.promise = runLoop(task, fullExtra, { isSub: false, isAborted: () => entry.aborted }).then(async (result) => {
          // 工人的收尾结论落账本（2026-12-03）：runLoop 返回的 text 只被 scheduler 丢了，
          // 界面能看到的只剩最后一步工具结果（真机上就成了 cat 出来的源码）。
          // 写一条 worker_conclusion 事件，界面按它显示结论；失败/skips 也留原文，不编。
          if (result.status === "ok" && typeof result.text === "string" && result.text.trim() !== "") {
            try {
              appendEvent(deps.db, {
                task_id: task.id,
                type: "worker_conclusion",
                payload: { text: result.text.slice(0, 4000) },
              });
            } catch (err) {
              log("warn", `工人（${task.id}）结论落账本失败：${(err as Error).message}`);
            }
          }
          // 检查点收口：成功才删；超时/暂停要留给 resume；其余错误标 failed 保留但不续跑。
          // 顺序很关键：调度器先写 timeout 再 cancel，旧工人退出时读到的已是 timeout，
          // 这里的 failed 分支就不会把恢复标记抹掉。
          try {
            const { getLongTaskManager } = await import("../longtask/index.ts");
            const ltMgr = getLongTaskManager();
            if (result.status === "ok") {
              ltMgr.complete(task.id);
            } else {
              const reason = result.error ?? "未知错误";
              const cp = ltMgr.get(task.id);
              if (reason.startsWith(USER_CONTROL_ERR_PREFIX) || reason.startsWith(NEEDS_INPUT_PREFIX)) {
                // 用户停手与 [needs-input]（含做事审查 stall 转 paused）都落 paused，
                // 与 settle 的 paused 口径一致，resume 时不被 failed 检查点影响。
                ltMgr.checkpoint(task.id, { status: "paused", lastError: reason });
              } else if (cp?.status === "timeout" || cp?.status === "paused") {
                // 调度器或用户动作已经留了恢复标记，原样保留。
              } else if (reason.includes("已被调度器取消")) {
                // 取消（如新 epoch 接管）不是任务失败，别乱写 failed。
              } else {
                ltMgr.checkpoint(task.id, { status: "failed", lastError: reason });
              }
            }
          } catch { /* 不影响 */ }
          const runMemoryPostProcess = async (): Promise<void> => {
            const { getMemoryStore } = await import("../memory/index.ts");
            const { autoExtract } = await import("../memory/auto-extract.ts");
            const { extractWithModel, evaluateAutoConsolidateTiming, consolidateMemories } = await import("../memory/llm-extract.ts");
            const mStore = getMemoryStore();
            // 暂停（用户停手 / [needs-input]）不是失败，不落「失败教训」记忆。
            const paused = result.status !== "ok" &&
              typeof result.error === "string" &&
              (result.error.startsWith(USER_CONTROL_ERR_PREFIX) || result.error.startsWith(NEEDS_INPUT_PREFIX));
            const memoryCtx = {
              userMessages: [task.intent],
              taskIntent: task.intent ?? "",
              // A9（2026-12-06）：结论用 runLoop 的真实返回文本前 200 字，不再全是同一句
              // 「任务成功完成」——否则 task 记忆里的「结果：」一段没有信息量。
              // runLoop 返回类型带 text?（成功时才填），空/缺失时回落到旧口径。
              resultSummary: result.status === "ok"
                ? (typeof result.text === "string" && result.text.trim() !== ""
                  ? result.text.slice(0, 200)
                  : "任务成功完成")
                : undefined,
              success: paused || result.status === "ok",
              error: paused ? undefined : result.error,
              taskId: task.id,
            };
            // 先用模型提炼（对照已有记忆防重）；模型没给出候选再回落规则提取。
            // 只在用本机模型池时启用：注入 complete 的调用方（测试/委派）的模型脚本
            // 里没有提炼回合，多打一次会打乱调用计数——那时回落规则提取。
            let llmAdded = 0;
            if (deps.complete === undefined) {
              try {
                llmAdded = await extractWithModel(mStore, memoryCtx, completeFor(task.profile), modelFor(task.profile));
              } catch { /* 模型提炼失败回落规则 */ }
            }
            if (llmAdded === 0) {
              autoExtract(mStore, memoryCtx);
            }
            // 整理（dream 的时机门槛）：24 小时最少一次，扫描节流 10 分钟；
            // 只合并内容完全重复的条目，宁多勿漏的口径不变。
            const now = Date.now();
            const timings = readMemoryTimings();
            const timing = evaluateAutoConsolidateTiming({
              lastConsolidatedAtMs: timings.lastConsolidatedAtMs,
              lastScanAtMs: timings.lastScanAtMs,
              nowMs: now,
            });
            if (timing.decision === "run") {
              // dream 整理用整文件覆写写回：先对齐磁盘再取快照，否则界面删掉的条目
              // 会随这次 consolidate 复活（M1/R2 同类洞），网关侧后来写的也会被吞。
              mStore.reload();
              const before = mStore.all().length;
              const consolidated = consolidateMemories(mStore.all());
              mStore.replaceAll(consolidated.entries);
              writeMemoryTimings({ lastConsolidatedAtMs: now, lastScanAtMs: now });
              if (consolidated.merged > 0) {
                log("info", `记忆整理：${before} 条合并为 ${consolidated.entries.length} 条（去重 ${consolidated.merged}）`);
              }
            } else {
              writeMemoryTimings({ ...timings, lastScanAtMs: now });
            }
          };
          if (deps.complete === undefined) {
            // 2026-12-17 提速：生产路径的记忆提炼/整理放后台，不再把任务锁压在模型调用上
            // （审批重排时旧工人占锁 3.21–6.99s 里就包含这一段）。
            void runMemoryPostProcess().catch((err) => {
              log("warn", `工人（${task.id}）收尾记忆处理失败：${(err as Error).message}`);
            });
          } else {
            try {
              await runMemoryPostProcess();
            } catch (err) {
              log("warn", `工人（${task.id}）收尾记忆处理失败：${(err as Error).message}`);
            }
          }
          return result;
        });
      runs.set(runId, entry);
      return { runId };
    },
    async waitForRun(params) {
      const entry = runs.get(params.runId);
      if (entry === undefined) return { status: "error", error: `没有这个本地 run：${params.runId}` };
      const timeoutMs = params.timeoutMs ?? 600000;
      const result = await Promise.race([
        entry.promise,
        new Promise<{ status: "timeout" }>((resolve) => setTimeout(() => resolve({ status: "timeout" }), timeoutMs)),
      ]);
      // 跑完就丢掉这条 run，别让表随派发次数一直涨（网关是长驻进程）。
      // 超时的那条要留着：工人循环可能还在跑，下次 waitForRun 还要能查。
      if (result.status !== "timeout") runs.delete(params.runId);
      return result;
    },
    cancel(params) {
      const entry = runs.get(params.runId);
      if (entry === undefined || entry.aborted) return;
      entry.aborted = true;
      log("info", `本地 run ${params.runId} 收到取消请求`);
      try {
        appendEvent(deps.db, {
          task_id: null,
          type: "local_run_cancelled",
          payload: { run_id: params.runId },
        });
      } catch (err) {
        log("warn", `记录 local_run_cancelled 失败：${(err as Error).message}`);
      }
    },
  };
}

/** 从 sessionKey（task:<id>）里取任务号；取不到返回空串。 */
function taskIdOf(sessionKey: string | undefined, message: string): string {
  const key = typeof sessionKey === "string" ? sessionKey : "";
  const byKey = /(?:^|[:\s])task:([A-Za-z0-9_]+)/.exec(key);
  if (byKey !== null) return byKey[1] ?? "";
  const byMsg = /(?:^|[:\s])task:([A-Za-z0-9_]+)/.exec(message ?? "");
  return byMsg !== null ? byMsg[1] ?? "" : "";
}

/**
 * 模型池（127.0.0.1:3065）的 Agent2API 默认把 system 消息替换成它内置的编码助手提示词。
 * 2026-12-16 已在本机 Agent2API 的「系统提示词规则」里加了一条 `client is other → passthrough`
 * （规则 id `alldot-other-passthrough`），alldot 的 Node 请求（UA=node，识别为 other）现在原样透传
 * system。所以这里按原角色发出，不再把 system 并进第一条 user。
 * 如果那条规则被删掉或 Agent2API 改回全局 custom，system 会再次被替换，需要改回并进 user 的写法。
 * 只有 system 没有对话消息时仍补一条 user，避免发出没有 user 消息的请求。
 */
function serializePoolMessages(messages: WorkerMessage[]): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  for (const m of messages) {
    if (m.role === "system" && m.content.trim() === "") continue;
    out.push({
      role: m.role,
      content: m.content,
      ...(m.tool_call_id !== undefined ? { tool_call_id: m.tool_call_id } : {}),
      ...(m.tool_calls !== undefined && m.tool_calls.length > 0 ? { tool_calls: m.tool_calls } : {}),
    });
  }
  if (out.length > 0 && out.every((m) => m.role === "system")) {
    const systemText = out.map((m) => String(m.content).trim()).filter((c) => c !== "").join("\n\n");
    return [{ role: "user", content: systemText }];
  }
  return out;
}

/**
 * 模型池请求头（纯函数，单测直接调）。
 * `sessionId` 传了才加 `X-Session-Id`：模型池按这个头做账号粘性，没有它按请求内容哈希，
 * 粘不住同一个账号。没传 = 与以前的请求头逐字一致，其它调用路径行为不变。
 */
export function buildPoolRequestHeaders(apiKey: string, sessionId?: string): Record<string, string> {
  return {
    "content-type": "application/json",
    authorization: `Bearer ${apiKey}`,
    ...(sessionId !== undefined && sessionId !== "" ? { "X-Session-Id": sessionId } : {}),
  };
}

/**
 * 真实现：OpenAI 兼容的 chat/completions。
 * 第三个参数是地址/key 的取法，只为测试能注入（默认读 ~/.allbot/allbot.json 的 local 供应商）。
 */
export function createPoolModelComplete(
  config?: DotCoreConfig,
  model = DEFAULT_MODEL,
  endpoint: () => { baseUrl: string; apiKey: string } = readPoolEndpoint,
  opts: { maxTokens?: number; timeoutMs?: number } = {},
): ModelComplete {
  void config;
  // 工人调模型时的输出上限（2026-11-30 重大修正）：原来默认 1200，这是**写文件的
  // 致命上限**——files write 的 content 在 tool_calls.arguments 里，1200 tokens
  // 只够写约 800 个汉字。真机账本实测：模型反复写「骨架 + 待补占位」，不是不想写，
  // 是每次写到一半就被 max_tokens 截断（deepseek 尤其明显，它不会自己分片）。
  // 提到 8192（与 allbot.json 里模型声明的 maxTokens 一致），一次 write 能写完整文档。
  const maxTokens = opts.maxTokens ?? 8192;
  // 输出上限抬高后超时也要放宽：8192 tokens 的中文正文 + 推理，120 秒不够。
  // 这是构造基线；调用方可以按次覆盖（D1：直答通道每次调用都传自己的 per-call 预算，
  // 首次 55s、之后 min(剩余预算, 55s)）。池客户端不再把超时固化成「一次构造管到底」。
  const timeoutMs = opts.timeoutMs ?? 180000;
  return async ({ messages, tools, timeoutMs: callTimeoutMs, maxTokens: callMaxTokens, sessionId }) => {
    let baseUrl: string;
    let apiKey: string;
    try {
      ({ baseUrl, apiKey } = endpoint());
    } catch (err) {
      throw new ModelPoolError("config", (err as Error).message);
    }
    const body = {
      model,
      messages: serializePoolMessages(messages),
      tools,
      tool_choice: "auto",
      max_tokens: callMaxTokens ?? maxTokens,
    };
    const ac = new AbortController();
    // per-call 超时优先（D1）：直答通道的每次模型调用都在总预算里分一段，不再吃构造期基线。
    const timer = setTimeout(() => ac.abort(), callTimeoutMs ?? timeoutMs);
    // 超时必须覆盖到读完正文为止：以前 clearTimeout 放在 fetch 后面的 finally 里，
    // fetch 一收到响应头就清了定时器，resp.json() 读正文没有超时保护。
    // 2026-11-26 真机：6 个工人并发时模型池回了头但正文不来，3 个工人永远挂在
    // resp.json() 上，600 秒会话超时也救不了（它只管 waitForRun 那层）。
    try {
      let resp: Response;
      try {
        resp = await fetch(`${baseUrl}/chat/completions`, {
          method: "POST",
          signal: ac.signal,
          headers: buildPoolRequestHeaders(apiKey, sessionId),
          body: JSON.stringify(body),
        });
      } catch (err) {
        const e = err as Error;
        const timedOut = e.name === "TimeoutError" || e.name === "AbortError";
        throw new ModelPoolError(timedOut ? "timeout" : "unreachable", e.message);
      }
      if (!resp.ok) {
        const detail = (await resp.text()).slice(0, 200);
        throw new ModelPoolError("http", `模型池回了 ${resp.status}：${detail}`, resp.status);
      }
      let json: {
        choices?: Array<{
          message?: {
            content?: string | null;
            tool_calls?: Array<{ id?: string; function?: { name?: string; arguments?: string } }>;
          };
        }>;
        usage?: {
          prompt_tokens?: number;
          completion_tokens?: number;
          input_tokens?: number;
          output_tokens?: number;
        };
      };
      try {
        json = (await resp.json()) as typeof json;
      } catch (err) {
        const e = err as Error;
        const timedOut = e.name === "TimeoutError" || e.name === "AbortError";
        throw new ModelPoolError(timedOut ? "timeout" : "invalid", e.message);
      }
      const msg = json.choices?.[0]?.message;
      const calls: ToolCallRequest[] = [];
      for (const [idx, call] of (msg?.tool_calls ?? []).entries()) {
        const name = call.function?.name;
        if (typeof name !== "string" || name === "") continue;
        calls.push({
          id: typeof call.id === "string" && call.id !== "" ? call.id : `call-${idx}`,
          name,
          arguments: typeof call.function?.arguments === "string" ? call.function.arguments : "{}",
        });
      }
      return {
        text: typeof msg?.content === "string" ? msg.content : "",
        toolCalls: calls,
        ...(json.usage === undefined
          ? {}
          : {
              usage: {
                input_tokens: Number(json.usage.prompt_tokens ?? json.usage.input_tokens ?? 0),
                output_tokens: Number(json.usage.completion_tokens ?? json.usage.output_tokens ?? 0),
              },
            }),
      };
    } finally {
      clearTimeout(timer);
    }
  };
}
