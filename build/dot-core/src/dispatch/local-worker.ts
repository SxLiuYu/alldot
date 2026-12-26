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
import { dirname, isAbsolute, join, resolve } from "node:path";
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
  buildEnvSection,
  collectInstructionFiles,
  renderInstructionAnnouncement,
} from "../context/sections.ts";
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
import { DEFAULT_MAX_WAITING } from "./background-queue.ts";
import { NEEDS_INPUT_PREFIX, REPEAT_LIMIT } from "./settle.ts";
import { declaredAuxCalls } from "../task-declared.ts";
import { BACKGROUND_DATA_RULE, UNTRUSTED_RULE, wrapUntrusted } from "../security/untrusted.ts";
import { buildExploreSystemPrompt } from "./background-agent.ts";
import { buildWorkerPrompt } from "./prompt.ts";
import { parseContract, nextDeliverable } from "../plan/contract.ts";
import { autoPlan } from "../plan/auto-plan.ts";
import type { DotCoreConfig } from "../config.ts";
import { buildInjection, executeRecallTool, workspaceFromDeclared, RECALL_TIER, RECALL_TOOL_DEFINITION, RECALL_TOOL_NAME } from "../context/index.ts";
import {
  CHANNEL_READONLY_ACTIONS,
  channelReadKey,
  closeBackgroundChild,
  isRetryableModelError,
  ModelPoolError,
  rememberDelegateFailure,
  runWorkerLoop,
  SUBTASK_APPROVAL_FAILURE,
  SUBTASK_APPROVAL_REVOKE_REASON,
  TOOL_ALIASES,
  USER_CONTROL_ERR_PREFIX,
  type BackgroundChildRun,
  type BackgroundState,
  type FailedChildRecord,
  type ModelComplete,
  type ModelPoolErrorKind,
  type ModelTurn,
  type ModelUsage,
  type RunLoopSub,
  type ToolCallRequest,
  type WorkerMessage,
} from "./local-worker-loop.ts";
export { closeBackgroundChild, clipToolResultForModel, intentExpectsDeliverable, isRetryableModelError, makeExploreJudge, ModelPoolError, MODEL_CALL_ATTEMPTS, NO_ACTION_PUSHBACK_LIMIT, sentinelActionForCall, TOOL_ALIASES, TOOL_RESULT_MODEL_MAX_CHARS } from "./local-worker-loop.ts";
export type { BackgroundChildRun, ModelComplete, ModelPoolErrorKind, ModelTurn, ModelUsage, ToolCallRequest, WorkerMessage } from "./local-worker-loop.ts";

/** 与 scheduler.USER_CONTROL_PREFIX 同值。 */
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

/** 父任务 delegate 里显式给的 max_steps（5–40）；没给或非法就用 DELEGATE_MAX_STEPS。 */
function subMaxStepsOf(args: Record<string, unknown>): number {
  const raw = Number(args["max_steps"]);
  return Number.isFinite(raw) && raw >= 5 ? Math.min(40, Math.floor(raw)) : DELEGATE_MAX_STEPS;
}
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

/** delegate 工具的参数表：三种默认规则共用（2026-12-24 加 max_steps，父任务可按活的大小给子任务步数）。 */
const DELEGATE_PARAMETERS = {
  type: "object",
  additionalProperties: false,
  required: ["brief"],
  properties: {
    brief: { type: "string", description: "交给子任务的话：做什么、做完怎么算成（要给判据）" },
    workspace: { type: "string", description: "子任务的工作区：绝对路径，或 桌面/文档/下载/图片（映射到用户主目录），相对路径按父任务或默认工作区解析；不填就沿用父任务/默认工作区" },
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
    max_steps: { type: "number", description: "子任务最多做几步（5–40，默认 15）；显式给了就不再自动延展" },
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
export { REPEAT_LIMIT };
// REPEAT_LIMIT 从 settle.ts 同源 import 在此 re-export（2026-12-10 组 3）：
// 打转阈值只许有一处定义，桥的钩子计数与 settle 的账本兜底都从 settle 取。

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
  poolEndpoint?(): { baseUrl: string; apiKey: string };
  logger?(level: "info" | "warn" | "error", message: string): void;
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
  onUsage?(input: { taskId: string; model: string; usage: ModelUsage }): void;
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
  if (Array.isArray(value)) return stringListFromArray(value);
  if (typeof value === "string" && value.trim() !== "") return [value.trim()];
  return [];
}

function stringListFromArray(value: unknown[]): string[] {
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (trimmed !== "") out.push(trimmed);
  }
  return out;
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
function approvedApprovalRows(db: LedgerDb, taskId: string): ReturnType<typeof listOpenApprovals> {
  const rows: ReturnType<typeof listOpenApprovals> = [];
  for (const a of listOpenApprovals(db, taskId)) {
    if (a.status === "approved" || a.status === "executing") rows.push(a);
  }
  return rows;
}

export function approvedApprovalsText(db: LedgerDb, taskId: string): string {
  let rows: ReturnType<typeof listOpenApprovals>;
  try {
    rows = approvedApprovalRows(db, taskId);
  } catch {
    return "";
  }
  if (rows.length === 0) return "";
  const lines = ["这些动作已经有人批过了，直接**原样再调一次**（不要换成别的动作、也不要先再查一遍）："];
  for (const a of rows) lines.push(`  · ${a.title}（批单 ${a.id}）`);
  lines.push("调完就把结果回报出来。");
  return lines.join("\n");
}

function joinNonEmpty(parts: string[]): string {
  const kept: string[] = [];
  for (const part of parts) {
    if (part !== "") kept.push(part);
  }
  return kept.join("\n\n");
}

function mountedHandNamesFor(toolNames: string[]): Set<string> {
  const names = new Set<string>();
  for (const h of clipHands("worker", toolNames).mountedHands) names.add(h.name);
  return names;
}

function renderNonEmptyLines(lines: string[]): string {
  const kept: string[] = [];
  for (const line of lines) {
    if (line !== "") kept.push(line);
  }
  return kept.join("\n");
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
    sectionText = joinNonEmpty([env, instructions]);
  } catch {
    sectionText = "";
  }

  // 与直答共用同一份手目录 + 裁剪函数（工单 04）：只认目录里实际挂上的手。
  const mountedHandNames = mountedHandNamesFor(toolNames);
  function has(name: string): boolean {
    return mountedHandNames.has(name);
  }
  const hasBrowser = has(CLEAN_BROWSER_TOOL_NAME) || has(LOGGED_BROWSER_TOOL_NAME);
  const lines: string[] = [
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
  ];
  return renderNonEmptyLines(lines);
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
function resolveRuntimeDefaults(deps: LocalWorkerDeps): { log: LogFn; backgroundNotifyWaitMs: number; complete: ModelComplete } {
  const log = deps.logger ?? noopLog;
  const backgroundNotifyWaitMs = deps.backgroundNotifyWaitMs ?? BACKGROUND_NOTIFY_WAIT_MS;
  const complete = deps.complete ?? createPoolModelComplete(deps.config, deps.model ?? DEFAULT_MODEL, deps.poolEndpoint);
  return { log, backgroundNotifyWaitMs, complete };
}

/** 按开关把一项追加到工具表尾部（认知复杂度留在小 helper 里）。 */
function appendWhen<T>(list: readonly T[], item: T, enabled: boolean): T[] {
  return enabled ? [...list, item] : [...list];
}

/** main_delegate_only 的本次运行有效值：declared.aux_calls=false 的轻任务豁免。 */
function effectiveMainDelegateOnly(mainDelegateOnly: boolean, task: TaskRow): boolean {
  return mainDelegateOnly && declaredAuxCalls(task);
}

/** 子任务失败原因：等审批被拦下时给统一文案，否则沿用原错误。 */
function subtaskFailureText(approvalBlocked: boolean, error: string | undefined): string {
  return approvalBlocked ? SUBTASK_APPROVAL_FAILURE : error ?? "没有结论";
}

/** 子任务是否按成功收口：等审批被拦下时一律算失败。 */
function subtaskDone(approvalBlocked: boolean, outcome: { status: "ok" | "error" } | null): boolean {
  return !approvalBlocked && outcome?.status === "ok";
}

/**
 * 撤回子任务无人值守时留下的请示卡，并判断它是否在等用户审批。
 * 同步/后台/ZCode 三条收口路径共用；失败只 warn 不抛。
 */
function revokeChildApprovals(
  db: LedgerDb,
  childId: string,
  log: LogFn,
): { count: number; awaiting: boolean } {
  try {
    const open = listOpenApprovals(db, childId);
    for (const apv of open) {
      if (revokeApproval(db, apv.id, SUBTASK_APPROVAL_REVOKE_REASON)) {
        log("info", `子任务 ${childId} 的请示卡 ${apv.id} 已撤回（子任务无人值守，不能等审批）`);
      }
    }
    return { count: open.length, awaiting: open.length > 0 || getTask(db, childId)?.state === "awaiting_approval" };
  } catch (err) {
    log("warn", `清理子任务 ${childId} 的请示卡失败：${(err as Error).message}`);
    return { count: 0, awaiting: false };
  }
}

/**
 * 后台子任务 outcome 落定后归一：等用户审批的按失败算，通知不能标 completed。
 */
function normalizeBackgroundOutcome(
  db: LedgerDb,
  childId: string,
  log: LogFn,
  outcome: { status: "ok" | "error"; error?: string; text?: string },
): { status: "ok" | "error"; error?: string; text?: string } {
  const approvals = revokeChildApprovals(db, childId, log);
  if (!approvals.awaiting) return outcome;
  return { status: "error", error: SUBTASK_APPROVAL_FAILURE, text: outcome.text };
}

/** 后台子任务终态收口：结论、失败清单、请示卡撤回、账本终态一次做完。 */
function settleBackgroundChildOutcome(input: {
  db: LedgerDb;
  childId: string;
  brief: string;
  run: BackgroundChildRun;
  log: LogFn;
  failedChildren: FailedChildRecord[];
}): void {
  const { db, childId, brief, run, log, failedChildren } = input;
  const outcome = run.outcome;
  const approvals = revokeChildApprovals(db, childId, log);
  const approvalBlocked = approvals.awaiting || outcome?.error === SUBTASK_APPROVAL_FAILURE;
  // 后台子任务也落一条 worker_conclusion（2026-12-03）：界面任务详情只从这条事件
  // 取结论（CharlieUi.cs:429-438），state_reason 不进结论卡。等审批收口不落成功结论。
  const childConclusion = approvalBlocked ? undefined : (outcome?.status === "ok" ? outcome.text : undefined);
  if (typeof childConclusion === "string" && childConclusion.trim() !== "") {
    try {
      appendEvent(db, {
        task_id: childId,
        type: "worker_conclusion",
        payload: { text: childConclusion.slice(0, 4000) },
      });
    } catch (err) {
      log("warn", `后台子任务 ${childId} 结论落账本失败：${(err as Error).message}`);
    }
  }
  const finalStatus = approvalBlocked ? "failed" : outcome?.status === "ok" ? "completed" : run.aborted ? "killed" : "failed";
  const failureText = approvalBlocked ? SUBTASK_APPROVAL_FAILURE : outcome?.error;
  collectFailedChild(failedChildren, childId, brief, finalStatus, failureText);
  closeBackgroundChild(db, childId, finalStatus, failureText, log, outcome?.text);
}

/**
 * 轻任务（declared.aux_calls=false）豁免 main_delegate_only：调度层仍按配置值拼进 extraSystemPrompt 的
 * 强制 delegate 段落要摘掉，否则工具表给了真实手、系统提示词却仍说不许亲自执行。
 */
function stripForcedDelegateExtra(task: TaskRow, extra: string | undefined): string {
  if (extra === undefined || extra === "" || declaredAuxCalls(task)) return extra ?? "";
  const forced = buildWorkerPrompt(task, [], { mainDelegateOnly: true }).extraSystemPrompt;
  return forced === "" || !extra.includes(forced) ? extra : extra.replace(forced, "");
}

/**
 * 造一个本机工人通道。形状与 `PluginRuntimeLike["subagent"]` 一致。
 */
export function createLocalWorkerRuntime(deps: LocalWorkerDeps): {
  run(params: { sessionKey?: string; message: string; extraSystemPrompt?: string; idempotencyKey?: string }): Promise<{ runId: string }>;
  waitForRun(params: { runId: string; timeoutMs?: number }): Promise<{ status: "ok" | "error" | "timeout"; error?: string }>;
  cancel(params: { runId: string }): void;
} {
  const { log, backgroundNotifyWaitMs, complete } = resolveRuntimeDefaults(deps);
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
    function modelFor(profile: string | null | undefined): string {
    return modelForDetailed(profile).model;
  }
    function completeForProfile(profile: string | null | undefined): ModelComplete {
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
    }
    return { detailed: modelForDetailed, modelFor, completeFor: completeForProfile };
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
    function collectToolDecls(): unknown[] {
      const decls: unknown[] = [
        PRACTICE_TOOL_DECL,
        ...(enableRecall ? [RECALL_TOOL_DECL] : []),
        ...(skillbookDecl === null ? [] : [skillbookDecl]),
      ];
      for (const hand of extraHands) {
        decls.push({
          type: "function",
          function: { name: hand.name, description: hand.description, parameters: hand.parameters },
        });
      }
      return decls;
    }
    function collectToolNames(): string[] {
      const list: string[] = [
        PRACTICE_TOOL_NAME,
        ...(enableRecall ? [RECALL_TOOL_NAME] : []),
        ...(enableSkills ? [SKILLBOOK_TOOL_NAME] : []),
      ];
      for (const hand of extraHands) list.push(hand.name);
      return list;
    }
    const toolDecls: unknown[] = collectToolDecls();
    const toolNames: string[] = collectToolNames();
    // 工具目录搜索（移植自 ZCode 的 ToolSearch）：工具数超过阈值才挂 tool_search。
    // 当前工具面 ~10 个，休眠——机制与测试先落地，目录涨上去之前行为不变。
    // 主工人强制 delegate 模式不挂 tool_search：它的目录含全部手，挂上等于把真实手泄露给主工人。
    const fullSurfaceDecls: unknown[] = [
      ...toolDecls,
      delegateToolDecl,
      SUBAGENT_SEND_TOOL_DECL,
      SUBAGENT_STOP_TOOL_DECL,
    ];
    const fullSurfaceNames: string[] = [
      ...toolNames,
      DELEGATE_TOOL_NAME,
      SUBAGENT_SEND_TOOL_NAME,
      SUBAGENT_STOP_TOOL_NAME,
    ];
    const directToolSearchEnabled = shouldEnableToolSearch(fullSurfaceNames);
    /** 豁免 main_delegate_only 的轻任务直做工具面：与 main_delegate_only=false 的父面一致。 */
    const directDecls: unknown[] = appendWhen(fullSurfaceDecls, TOOL_SEARCH_DECL, directToolSearchEnabled);
    const directNames: string[] = appendWhen(fullSurfaceNames, TOOL_SEARCH_TOOL_NAME, directToolSearchEnabled);
    const toolSearchEnabled =
      !mainDelegateOnly && directToolSearchEnabled;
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
      : [...fullSurfaceDecls, ...(toolSearchEnabled ? [TOOL_SEARCH_DECL] : [])];
    const parentNames: string[] = mainDelegateOnly
      ? [
          ...(enableRecall ? [RECALL_TOOL_NAME] : []),
          ...(enableSkills ? [SKILLBOOK_TOOL_NAME] : []),
          DELEGATE_TOOL_NAME,
          SUBAGENT_SEND_TOOL_NAME,
          SUBAGENT_STOP_TOOL_NAME,
        ]
      : [...fullSurfaceNames, ...(toolSearchEnabled ? [TOOL_SEARCH_TOOL_NAME] : [])];
    /**
     * explore 只读代理的工具面：与常规子工人同一套（含 files / exec 的真实手），
     * 但判档换成只读包装——tier ≥ 2 的动作（写文件、mkdir、提交类）一律拒。
     * 2026-11-29 dogfooding 修正：原来只给 practice/recall/skillbook，explore
     * 连 docs 的 files read 都做不了，探查代理名存实亡。读动作（files read /
     * rg / git status）是 1 档照常放行，写动作由包装判档拦下。
     */
    // explore 只读代理里不给 todo_rules：makeExploreJudge 会把 show 也判 deny，
    // 手里的 adjustVerdict 降不回来；按设计「explore 里不要用」直接从工具面摘掉。
    function collectReadOnlyDecls(): unknown[] {
      const out: unknown[] = [];
      for (const t of toolDecls) {
        if ((t as { function?: { name?: string } }).function?.name !== TODO_RULES_TOOL_NAME) out.push(t);
      }
      return out;
    }
    function collectReadOnlyNames(): string[] {
      const out: string[] = [];
      for (const name of toolNames) {
        if (name !== TODO_RULES_TOOL_NAME) out.push(name);
      }
      return out;
    }
    const readOnlyDecls: unknown[] = collectReadOnlyDecls();
    const readOnlyNames: string[] = collectReadOnlyNames();
    return { toolDecls, toolNames, toolSearchDecls, parentDecls, parentNames, directDecls, directNames, readOnlyDecls, readOnlyNames };
  }
  const { toolDecls, toolNames, toolSearchDecls, parentDecls, parentNames, directDecls, directNames, readOnlyDecls, readOnlyNames } = buildToolSurface();
  // 「原地打转」的两张表  // 「原地打转」的两张表（seenCalls / lastResults）在 runLoop 里按**每一次 run** 建。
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
    overrides?: { judge?(input: GateInput): TierVerdict },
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

function findStepIdBySeq(db: LedgerDb, taskId: string, wanted: number): string | undefined {
  try {
    for (const s of listSteps(db, taskId)) {
      if (s.seq === wanted) return s.id;
    }
  } catch { /* 读不到步骤就按原样交给 recall，让它回可读错误 */ }
  return undefined;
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
      const hitId = findStepIdBySeq(deps.db, taskId, wanted);
      if (hitId !== undefined) args["step_id"] = hitId;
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
    function refuse(text: string): string {
      recordCallStep(task, call, { ok: false, code: "bad_action", text, taskId: task.id, stepId: null, approvalId: null, tier: 1, rule: "subagent_manage", sideEffect: "safe", resultRef: null, snapshotRef: null }, step);
      return text;
    }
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
    function refuse(text: string): string {
      recordCallStep(task, call, { ok: false, code: "bad_action", text, taskId: task.id, stepId: null, approvalId: null, tier: 1, rule: "subagent_manage", sideEffect: "safe", resultRef: null, snapshotRef: null }, step);
      return text;
    }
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
    failedChildren: FailedChildRecord[],
  ): Promise<string> {
    const args = argsOf(call);
    const brief = typeof args["brief"] === "string" ? args["brief"].trim() : "";
    function refuse(text: string): string {
      recordCallStep(
        task,
        call,
        { ok: false, code: "bad_action", text, taskId: task.id, stepId: null, approvalId: null, tier: 1, rule: "delegate", sideEffect: "safe", resultRef: null, snapshotRef: null },
        step,
      );
      return text;
    }
    if (brief === "") return refuse("delegate 需要 brief：写清要做什么、做完怎么算成。");
    if (brief.length > 2000) return refuse("brief 太长了（超过 2000 字），只写这一小块要做什么、怎么算成。");
    // D5e：先算 agentType 再算 backgroundRun（默认规则要看 agent 类型）。
    // 显式 background:false 永远同步；只有没传 background 时才看配置默认规则。
    const agentType: "general" | "explore" = args["agent"] === "explore" ? "explore" : "general";
    const subMaxSteps = subMaxStepsOf(args);
    const budgetExplicit = args["max_steps"] !== undefined;
    const backgroundRun = delegateRunsInBackground(args, agentType, deps.config.dispatch.delegate_default_background);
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
    const wsError = applyDelegateWorkspace(task, declared, args, deps.config.dispatch.default_workspace);
    if (wsError !== null) return refuse(wsError);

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
        const dup = findDuplicateResearch(rows, brief);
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
      const bg = background;
      const nowMs = Date.now();
      const childPrompt =
        agentType === "explore"
          ? buildExploreSystemPrompt("你是被父任务派来做只读探查的子代理。做完用一段话给出检索发现，直接回话，不要写成文件。")
          : "你是被父任务派来做一块独立活的子工人。做完用一句话给结论：做成了什么、放在哪里、怎么验的。" +
            "子任务里没有人守着，不能要求人批：遇到需要批准的动作就停下来说明，别硬试。";

      /** 真正启动一个后台 run：建对象 → 起 runLoop → 落终态钩子 → 登记 → 记事件。 */
      function startRun(): void {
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
          maxSteps: subMaxSteps,
          budgetExplicit,
          onProgress: () => { run.lastProgressAt = Date.now(); },
          inbox: run.inbox,
          isAborted: () => run.aborted,
          readOnlyJudge: agentType === "explore",
        });
        // outcome 落定后由这里补槽；startRun 自己不调 done（否则一启动就减槽）。
        // 父 run 提前返回、被 15 分钟窗口丢弃、或走早退时，父侧不会再写子任务终态，
        // 所以这里必须自己落：否则 child 永远停在 running/queued，下一 tick 又会被认领。
        void run.promise
          .then(function setRunOutcome(outcome) {
            // 子任务没人守着：要用户审批的收口按失败算，通知里不能再标 completed。
            run.outcome = normalizeBackgroundOutcome(deps.db, child.id, log, outcome);
          })
          .catch(function rememberRunError(err: unknown) { run.outcome = { status: "error", error: (err as Error).message }; })
          .finally(function settleBackgroundRun(): void {
            settleBackgroundChildOutcome({ db: deps.db, childId: child.id, brief, run, log, failedChildren });
            bg.queue.done(child.id);
          });
        bg.runs.set(child.id, run);
        try {
          appendEvent(deps.db, {
            task_id: task.id,
            type: "local_subagent_started",
            payload: { child_task_id: child.id, agent: agentType, description: brief.slice(0, 200), step },
          });
        } catch { /* 账本失败不影响派出 */ }
        log("info", `子任务 ${child.id} 已派出后台跑（${agentType}），完成时通知父对话`);
      }

      const commonText =
        `后台子任务 ${child.id} 已派出、尚未完成（${agentType === "explore" ? "只读探查" : "常规"}）：${brief.slice(0, 160)}。` +
        `不要为同一件事重复派子任务；它完成/失败/被停时会有一条系统通知自动回到你的对话。` +
        `期间可以用 subagent_send 给它捎话（task_id=${child.id}），确有理由认为它卡死时用 subagent_stop 停止。`;
      let text: string;
      // D5b：general 与 explore 都进同一个队列（上限取配置 background_max_parallel）。
      if (backgroundRun) {
        const submitted = bg.queue.submit(startRun, child.id);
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
        revokeChildApprovals(deps.db, child.id, log);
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
        const tested = formatTestSummary(result.tests);
        const text = finished
          ? `子任务 ${child.id} 交给 ZCode 工头做完了（${zcodeMinutes} 分钟）。结论：\n${result.summary === "" ? "（它没写结论）" : result.summary}${changed}${tested}`
          : `子任务 ${child.id} 交给 ZCode 工头没做成（${zcodeMinutes} 分钟）：${result.error ?? "没有结论"}`;
        if (!finished) {
          await rememberDelegateFailure(brief, result.error ?? "没有结论", log);
          collectFailedChild(failedChildren, child.id, brief, "failed", result.error ?? undefined);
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
    let approvalBlocked = false;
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
        { isSub: true, maxSteps: subMaxSteps, budgetExplicit, readOnlyJudge: agentType === "explore" },
      );
      // 子任务没人守着：它在这期间要出来的请示卡（第 4 档命令之类）一律撤回，
      // 否则这些卡会留在审批列表里等人点，点了也没人接着执行（子任务已经收尾了）。
      // 有请示卡 = 子任务在等用户审批，不能当成功收口（08:33 真机：卡悄悄撤回，父结论还写「等你批准」）。
      approvalBlocked = revokeChildApprovals(deps.db, child.id, log).awaiting;
      const failureReason = subtaskFailureText(approvalBlocked, outcome.error);
      const done = subtaskDone(approvalBlocked, outcome);
      try {
        setTaskState(deps.db, child.id, done ? "done" : "failed", {
          reason: done ? `子任务做完（父任务 ${task.id} 派的）` : `子任务失败：${failureReason}`,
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
      collectFailedChild(failedChildren, child.id, brief, "failed", `同步子任务异常：${(err as Error).message}`);
      throw err;
    }
    const done = subtaskDone(approvalBlocked, outcome);
    const failureReason = subtaskFailureText(approvalBlocked, outcome?.error);
    const minutes = ((Date.now() - started) / 60000).toFixed(1);
    const text = done
      ? `子任务 ${child.id} 做完了（${minutes} 分钟）。它的结论：\n${outcome?.text !== undefined && outcome.text !== "" ? outcome.text : "（它没写结论）"}`
      : `子任务 ${child.id} 没做成（${minutes} 分钟）：${failureReason}`;
    if (!done) {
      await rememberDelegateFailure(brief, failureReason, log);
      collectFailedChild(failedChildren, child.id, brief, "failed", failureReason);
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

  /**
   * 跑一条任务的工人循环（C5：状态机本体搬进 ./local-worker-loop.ts，这里只装配协作者）。
   */
  async function runLoop(
    task: TaskRow,
    extraSystemPrompt: string,
    sub: RunLoopSub = { isSub: false },
  ): Promise<{ status: "ok" | "error"; error?: string; text?: string }> {
    const complete = completeFor(task.profile);
    const detailed = modelForDetailed(task.profile);
    return await runWorkerLoop({
      db: deps.db,
      config: deps.config,
      log,
      task,
      extraSystemPrompt,
      sub,
      handDeps: deps.handDeps,
      complete,
      activeModel: detailed.model,
      detailed,
      fallbackModel: deps.model ?? DEFAULT_MODEL,
      surface: { toolDecls, toolNames, parentDecls, parentNames, directDecls, directNames, readOnlyDecls, readOnlyNames },
      handByName,
      toolSearchDecls,
      maxSteps,
      backgroundStartLimit,
      backgroundNotifyWaitMs,
      mainDelegateOnly: effectiveMainDelegateOnly(mainDelegateOnly, task),
      enableRecall,
      enableSkills,
      backgroundFailureRemembered,
      names: { delegate: DELEGATE_TOOL_NAME, subagentSend: SUBAGENT_SEND_TOOL_NAME, subagentStop: SUBAGENT_STOP_TOOL_NAME },
      toolAliases: TOOL_ALIASES,
      channelReadonlyActions: CHANNEL_READONLY_ACTIONS,
      channelReadKey,
      identity: deps.handDeps?.identity,
      systemPrompt,
      executors: {
        argsOf,
        executePractice,
        executeHand,
        executeRecall,
        executeSkillbookCall,
        recordCallStep,
        noteUsage,
        taskGate,
        wrapUp,
        runSubagentSend,
        runSubagentStop,
        runDelegate,
      },
    });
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
              complete({ messages: [{ role: "user", content: prompt }], tools: [] }).then(extractTurnText);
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
      const effectiveExtra = stripForcedDelegateExtra(task, params.extraSystemPrompt);
      const fullExtra = await buildRunContext({ db: deps.db, task, params: { extraSystemPrompt: effectiveExtra }, log });
      const entry: LocalRun = { promise: Promise.resolve({ status: "error", error: "runLoop 尚未启动" }), aborted: false };
      const taskRow: TaskRow = task;
      async function finishRun(result: { status: "ok" | "error"; error?: string; text?: string }): Promise<{ status: "ok" | "error"; error?: string; text?: string }> {
        return await finalizeRun({
          db: deps.db,
          task: taskRow,
          result,
          log,
          completeInjected: deps.complete !== undefined,
          completeFor,
          modelFor,
        });
      }
      entry.promise = runLoop(task, fullExtra, { isSub: false, isAborted: () => entry.aborted }).then(finishRun);
      runs.set(runId, entry);
      return { runId };
    },
    async waitForRun(params) {
      const entry = runs.get(params.runId);
      if (entry === undefined) return { status: "error", error: `没有这个本地 run：${params.runId}` };
      const timeoutMs = params.timeoutMs ?? 600000;
      const result = await Promise.race([entry.promise, timeoutResult(timeoutMs)]);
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

/** C4：装配五种上下文注入（各自失败隔离）并拼出 extraSystemPrompt。 */
async function buildRunContext(input: {
  db: LedgerDb;
  task: TaskRow;
  params: { extraSystemPrompt?: string };
  log: LogFn;
}): Promise<string> {
  const { db, task, params, log } = input;
  const memoryContext = await memoryContextForTask(task, log);
  const conversationContext = await conversationContextForTask(task, log);
  const attachmentContext = attachmentContextForTask(task, log);
  const resumePrompt = await resumePromptForTask(db, task, log);
  const personalizeContext = await personalizeContextForTask();
  return (
    (params.extraSystemPrompt ?? "") +
    memoryContext +
    conversationContext +
    attachmentContext +
    personalizeContext +
    (resumePrompt === "" ? "" : wrapUntrusted("断点续跑回补", resumePrompt))
  );
}

async function memoryContextForTask(task: TaskRow, log: LogFn): Promise<string> {
  let memoryContext = "";
  try {
    const { getMemoryStore, buildMemoryContext } = await import("../memory/index.ts");
    const store = getMemoryStore();
    store.reload();
    memoryContext = buildMemoryContext(store, task.intent ?? "");
    if (memoryContext !== "") {
      memoryContext = BACKGROUND_DATA_RULE + "\n\n" + memoryContext;
      log("info", `任务 ${task.id} 注入记忆上下文（${store.count()} 条记忆）`);
    }
  } catch { /* 记忆模块不可用不影响任务执行 */ }
  return memoryContext;
}

async function conversationContextForTask(task: TaskRow, log: LogFn): Promise<string> {
  let conversationContext = "";
  try {
    const { conversationContextForTask: loadConversationContext } = await import("../conversation/index.ts");
    const conv = loadConversationContext(task.source_ref);
    if (conv !== "") {
      conversationContext = BACKGROUND_DATA_RULE + "\n\n" + conv;
      log("info", `任务 ${task.id} 注入共享近期对话`);
    }
  } catch { /* 对话模块不可用不影响任务执行 */ }
  return conversationContext;
}

function attachmentLineFor(raw: unknown): string | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const a = raw as Record<string, unknown>;
  const bits: string[] = [];
  if (typeof a["image_key"] === "string" && a["image_key"].trim() !== "") bits.push(`image_key=${a["image_key"].trim()}`);
  if (typeof a["file_key"] === "string" && a["file_key"].trim() !== "") bits.push(`file_key=${a["file_key"].trim()}`);
  if (typeof a["file_name"] === "string" && a["file_name"].trim() !== "") bits.push(`file_name=${a["file_name"].trim()}`);
  if (bits.length === 0) return null;
  const type = typeof a["type"] === "string" && a["type"].trim() !== "" ? a["type"].trim() : "附件";
  return `· ${type}（${bits.join("，")}）`;
}

function attachmentContextForTask(task: TaskRow, log: LogFn): string {
  try {
    const ref = task.source_ref === null || task.source_ref === undefined ? null : (JSON.parse(String(task.source_ref)) as unknown);
    const atts = ref !== null && typeof ref === "object" && !Array.isArray(ref) ? (ref as Record<string, unknown>)["attachments"] : undefined;
    if (!Array.isArray(atts) || atts.length === 0) return "";
    const lines: string[] = [];
    for (const raw of atts.slice(0, 20)) {
      const line = attachmentLineFor(raw);
      if (line !== null) lines.push(line);
    }
    if (lines.length === 0) return "";
    log("info", `任务 ${task.id} 注入入站附件信息（${lines.length} 个）`);
    return BACKGROUND_DATA_RULE + "\n\n用户消息带了飞书入站附件（可用 feishu 手 download_image/download_file 下载后再处理或发回）：\n" + lines.join("\n");
  } catch { /* 附件信息解析失败不影响任务执行 */ }
  return "";
}

async function resumePromptForTask(db: LedgerDb, task: TaskRow, log: LogFn): Promise<string> {
  let resumePrompt = "";
  try {
    const { getLongTaskManager } = await import("../longtask/index.ts");
    const ltMgr = getLongTaskManager();
    if (ltMgr.canResume(task.id)) {
      const prompt = ltMgr.buildResumePrompt(task.id, { db });
      if (prompt) {
        resumePrompt = `\n\n${prompt}`;
        ltMgr.resume(task.id);
        log("info", `任务 ${task.id} 断点续跑（第 ${ltMgr.get(task.id)?.resumeCount ?? 1} 次）`);
      }
    }
  } catch { /* 不影响 */ }
  return resumePrompt;
}

async function personalizeContextForTask(): Promise<string> {
  let personalizeContext = "";
  try {
    const { getPersonalizeStore, buildPersonalizePrompt } = await import("../personalize/index.ts");
    const pStore = getPersonalizeStore();
    personalizeContext = "\n\n" + buildPersonalizePrompt(pStore.get());
  } catch { /* 个性化模块不可用不影响任务执行 */ }
  return personalizeContext;
}

/** C4：run 结束后的收尾（结论落账、检查点收口、记忆后处理）。 */
interface FinalizeRunInput {
  db: LedgerDb;
  task: TaskRow;
  result: { status: "ok" | "error"; error?: string; text?: string };
  log: LogFn;
  completeInjected: boolean;
  completeFor: (profile: string | null | undefined) => ModelComplete;
  modelFor: (profile: string | null | undefined) => string;
}

interface MemoryRunContext {
  userMessages: string[];
  taskIntent: string;
  resultSummary: string | undefined;
  success: boolean;
  error: string | undefined;
  taskId: string;
}

async function finalizeRun(input: FinalizeRunInput): Promise<{ status: "ok" | "error"; error?: string; text?: string }> {
  recordRunConclusion(input);
  await closeRunCheckpoint(input);
  await runMemoryPostProcessWithMode(input);
  return input.result;
}

function recordRunConclusion(input: FinalizeRunInput): void {
  const { result, task, log } = input;
  if (result.status !== "ok" || typeof result.text !== "string" || result.text.trim() === "") return;
  try {
    appendEvent(input.db, {
      task_id: task.id,
      type: "worker_conclusion",
      payload: { text: result.text.slice(0, 4000) },
    });
  } catch (err) {
    log("warn", `工人（${task.id}）结论落账本失败：${(err as Error).message}`);
  }
}

async function closeRunCheckpoint(input: FinalizeRunInput): Promise<void> {
  try {
    const { getLongTaskManager } = await import("../longtask/index.ts");
    const ltMgr = getLongTaskManager();
    if (input.result.status === "ok") {
      ltMgr.complete(input.task.id);
      return;
    }
    const reason = input.result.error ?? "未知错误";
    const cp = ltMgr.get(input.task.id);
    if (reason.startsWith(USER_CONTROL_ERR_PREFIX) || reason.startsWith(NEEDS_INPUT_PREFIX)) {
      ltMgr.checkpoint(input.task.id, { status: "paused", lastError: reason });
    } else if (cp?.status === "timeout" || cp?.status === "paused") {
      // 调度器或用户动作已经留了恢复标记，原样保留。
    } else if (reason.includes("已被调度器取消")) {
      // 取消（如新 epoch 接管）不是任务失败，别乱写 failed。
    } else {
      ltMgr.checkpoint(input.task.id, { status: "failed", lastError: reason });
    }
  } catch { /* 不影响 */ }
}

function buildMemoryRunContext(
  result: { status: "ok" | "error"; error?: string; text?: string },
  task: TaskRow,
): MemoryRunContext {
  const paused = result.status !== "ok" &&
    typeof result.error === "string" &&
    (result.error.startsWith(USER_CONTROL_ERR_PREFIX) || result.error.startsWith(NEEDS_INPUT_PREFIX));
  return {
    userMessages: [task.intent],
    taskIntent: task.intent ?? "",
    resultSummary: result.status === "ok"
      ? (typeof result.text === "string" && result.text.trim() !== "" ? result.text.slice(0, 200) : "任务成功完成")
      : undefined,
    success: paused || result.status === "ok",
    error: paused ? undefined : result.error,
    taskId: task.id,
  };
}

function logMemoryPostProcessError(input: FinalizeRunInput, err: unknown): void {
  input.log("warn", `工人（${input.task.id}）收尾记忆处理失败：${(err as Error).message}`);
}

async function runMemoryPostProcessWithMode(input: FinalizeRunInput): Promise<void> {
  if (input.completeInjected) {
    try {
      await runMemoryPostProcess(input);
    } catch (err) {
      logMemoryPostProcessError(input, err);
    }
    return;
  }
  function onMemoryPostProcessFailure(err: unknown): void {
    logMemoryPostProcessError(input, err);
  }
  void runMemoryPostProcess(input).then(undefined, onMemoryPostProcessFailure);
}

async function runMemoryPostProcess(input: FinalizeRunInput): Promise<void> {
  const { getMemoryStore } = await import("../memory/index.ts");
  const { autoExtract } = await import("../memory/auto-extract.ts");
  const { extractWithModel, evaluateAutoConsolidateTiming, consolidateMemories } = await import("../memory/llm-extract.ts");
  const mStore = getMemoryStore();
  const memoryCtx = buildMemoryRunContext(input.result, input.task);

  async function extractMemories(): Promise<void> {
    let llmAdded = 0;
    if (!input.completeInjected) {
      try {
        llmAdded = await extractWithModel(mStore, memoryCtx, input.completeFor(input.task.profile), input.modelFor(input.task.profile));
      } catch { /* 模型提炼失败回落规则 */ }
    }
    if (llmAdded === 0) autoExtract(mStore, memoryCtx);
  }

  function consolidateIfDue(): void {
    const now = Date.now();
    const timings = readMemoryTimings();
    const timing = evaluateAutoConsolidateTiming({
      lastConsolidatedAtMs: timings.lastConsolidatedAtMs,
      lastScanAtMs: timings.lastScanAtMs,
      nowMs: now,
    });
    if (timing.decision === "run") {
      mStore.reload();
      const before = mStore.all().length;
      const consolidated = consolidateMemories(mStore.all());
      mStore.replaceAll(consolidated.entries);
      writeMemoryTimings({ lastConsolidatedAtMs: now, lastScanAtMs: now });
      if (consolidated.merged > 0) {
        input.log("info", `记忆整理：${before} 条合并为 ${consolidated.entries.length} 条（去重 ${consolidated.merged}）`);
      }
      return;
    }
    writeMemoryTimings({ ...timings, lastScanAtMs: now });
  }

  await extractMemories();
  consolidateIfDue();
}

function delegateRunsInBackground(
  args: Record<string, unknown>,
  agentType: "general" | "explore",
  rule: string,
): boolean {
  const explicitBackground = args["background"];
  if (explicitBackground === true) return true;
  if (explicitBackground !== undefined) return false;
  return rule === "general" || (rule === "explore" && agentType === "explore");
}

function collectFailedChild(
  failedChildren: FailedChildRecord[],
  id: string,
  brief: string,
  status: "completed" | "killed" | "failed",
  error: string | undefined,
): void {
  if (status !== "failed") return;
  if (failedChildren.some((r) => r.id === id)) return;
  failedChildren.push({ id, brief, reason: error === undefined || error === "" ? "没有结论" : error });
}

function declaredWorkspaceRaw(declared: Record<string, unknown>): string | null {
  for (const k of ["workspace", "root", "workdir", "dir"]) {
    if (typeof declared[k] === "string" && (declared[k] as string).trim() !== "") return (declared[k] as string).trim();
  }
  return null;
}

const DELEGATE_HOME_FOLDERS: ReadonlyArray<{ re: RegExp; name: string }> = [
  { re: /^(?:桌面|desktop)$/i, name: "Desktop" },
  { re: /^(?:文档|documents?)$/i, name: "Documents" },
  { re: /^(?:下载|downloads?)$/i, name: "Downloads" },
  { re: /^(?:图片|pictures?)$/i, name: "Pictures" },
];

/**
 * delegate 传进来的 workspace 归一化。模型常直接写「桌面」「.」这类相对值；
 * 如果直接 resolve 会落到进程 cwd（Windows 服务是 C:\Windows\system32），
 * 既会 mkdir 失败，也可能把工作区建到系统目录。这里统一：
 * - 常见文件夹名映射到用户主目录；
 * - 相对路径以父任务工作区 / dispatch.default_workspace 为基准；
 * - 最后过文件和命令手同一道 checkRootAllowed 白名单，过不了就拒绝派单。
 */
export function resolveDelegateWorkspace(
  raw: string,
  parentWorkspace: string | null,
  fallback: string | null | undefined,
): { ok: true; path: string } | { ok: false; message: string } {
  const trimmed = raw.trim();
  if (trimmed === "") return { ok: false, message: "workspace 不能为空" };
  const alias = DELEGATE_HOME_FOLDERS.find((f) => f.re.test(trimmed));
  let candidate: string;
  if (isAbsolute(trimmed) || /^[A-Za-z]:/.test(trimmed)) {
    candidate = resolve(trimmed);
  } else if (alias !== undefined) {
    candidate = join(homedir(), alias.name);
  } else {
    const baseRaw = (parentWorkspace ?? fallback ?? "").trim();
    if (baseRaw !== "" && !(isAbsolute(baseRaw) || /^[A-Za-z]:/.test(baseRaw))) {
      return { ok: false, message: `父任务工作区不是绝对路径（${baseRaw}），请给绝对 workspace` };
    }
    candidate = baseRaw === "" ? resolve(trimmed) : resolve(baseRaw, trimmed);
  }
  const check = checkRootAllowed(candidate);
  if (check !== null) return { ok: false, message: check };
  return { ok: true, path: candidate };
}

/**
 * 把 delegate 的 workspace 参数与兜底工作区落到子任务声明里；返回拒绝原因或 null。
 * 兜底只在父任务/参数都没给工作区时启用（配置 dispatch.default_workspace，过同一道白名单）。
 */
function applyExplicitDelegateWorkspace(
  task: TaskRow,
  declared: Record<string, unknown>,
  args: Record<string, unknown>,
  fallback: string | null | undefined,
): string | null | undefined {
  const ws = typeof args["workspace"] === "string" ? args["workspace"].trim() : "";
  if (ws === "") return undefined;
  const resolved = resolveDelegateWorkspace(ws, workspaceFromDeclared(task), fallback);
  if (!resolved.ok) return `delegate workspace 不可用：${resolved.message}`;
  declared["workspace"] = resolved.path;
  return null;
}

/** 沿用父任务声明的工作区也要过同一道白名单：父任务声明是 C:\Windows\system32 时，
 * 子任务不能带着系统路径开跑（真机曾 EPERM mkdir C:\Windows\system32\桌面）。 */
function applyInheritedDelegateWorkspace(
  declared: Record<string, unknown>,
  fallback: string | null | undefined,
): string | null | undefined {
  const inherited = declaredWorkspaceRaw(declared);
  if (inherited === null) return undefined;
  const resolved = resolveDelegateWorkspace(inherited, null, fallback);
  if (!resolved.ok) return `delegate workspace 不可用：${resolved.message}`;
  declared["workspace"] = resolved.path;
  return null;
}

function applyDelegateWorkspace(
  task: TaskRow,
  declared: Record<string, unknown>,
  args: Record<string, unknown>,
  fallback: string | null | undefined,
): string | null {
  const explicit = applyExplicitDelegateWorkspace(task, declared, args, fallback);
  if (explicit !== undefined) return explicit;
  const inherited = applyInheritedDelegateWorkspace(declared, fallback);
  if (inherited !== undefined) return inherited;
  if (typeof fallback === "string" && fallback.trim() !== "") {
    const resolved = resolveDelegateWorkspace(fallback, null, null);
    if (!resolved.ok) return `dispatch.default_workspace 配置不可用：${resolved.message}`;
    declared["workspace"] = resolved.path;
  }
  return null;
}

function findDuplicateResearch<T extends { state: string; intent: string }>(rows: T[], brief: string): T | undefined {
  for (const row of rows) {
    if (row.state !== "failed" && row.state !== "cancelled" && isSameResearch(brief, row.intent)) return row;
  }
  return undefined;
}

function formatTestSummary(tests: Array<{ ok: boolean; command: string }>): string {
  if (tests.length === 0) return "";
  const parts: string[] = [];
  for (const t of tests) parts.push(`${t.ok ? "通过" : "失败"} ${t.command}`);
  return `\n测试：${parts.join("；")}`;
}

function noopLog(): void {}

function extractTurnText(turn: ModelTurn): string {
  return turn.text;
}

function timeoutResult(timeoutMs: number): Promise<{ status: "timeout" }> {
  return new Promise<{ status: "timeout" }>(function scheduleTimeout(resolve) {
    setTimeout(function resolveTimeout() {
      resolve({ status: "timeout" });
    }, timeoutMs);
  });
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
 * （规则 id `charlie-other-passthrough`），charlie 的 Node 请求（UA=node，识别为 other）现在原样透传
 * system。所以这里按原角色发出，不再把 system 并进第一条 user。
 * 如果那条规则被删掉或 Agent2API 改回全局 custom，system 会再次被替换，需要改回并进 user 的写法。
 * 只有 system 没有对话消息时仍补一条 user，避免发出没有 user 消息的请求。
 */
function isAllSystemMessages(out: Array<Record<string, unknown>>): boolean {
  if (out.length === 0) return false;
  for (const m of out) {
    if (m.role !== "system") return false;
  }
  return true;
}

function joinSystemContents(out: Array<Record<string, unknown>>): string {
  const parts: string[] = [];
  for (const m of out) {
    const text = String(m.content).trim();
    if (text !== "") parts.push(text);
  }
  return parts.join("\n\n");
}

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
  if (isAllSystemMessages(out)) {
    return [{ role: "user", content: joinSystemContents(out) }];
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
  const maxTokens = opts.maxTokens ?? 8192;
  const timeoutMs = opts.timeoutMs ?? 180000;

  async function runPoolComplete(input: {
    messages: WorkerMessage[];
    tools: unknown[];
    timeoutMs?: number;
    maxTokens?: number;
    sessionId?: string;
  }): Promise<ModelTurn> {
    let baseUrl: string;
    let apiKey: string;
    try {
      ({ baseUrl, apiKey } = endpoint());
    } catch (err) {
      throw new ModelPoolError("config", (err as Error).message);
    }
    const body = {
      model,
      messages: serializePoolMessages(input.messages),
      tools: input.tools,
      tool_choice: "auto",
      max_tokens: input.maxTokens ?? maxTokens,
    };
    const ac = new AbortController();
    function abortRequest(): void {
      ac.abort();
    }
    const timer = setTimeout(abortRequest, input.timeoutMs ?? timeoutMs);
    try {
      const resp = await postPoolChat(baseUrl, apiKey, body, ac.signal, input.sessionId);
      if (!resp.ok) throw await poolHttpError(resp);
      const json = await readPoolResponseJson(resp);
      return buildPoolTurn(json);
    } finally {
      clearTimeout(timer);
    }
  }
  return runPoolComplete;
}

interface PoolResponseJson {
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
}

async function postPoolChat(baseUrl: string, apiKey: string, body: unknown, signal: AbortSignal, sessionId?: string): Promise<Response> {
  try {
    return await fetch(`${baseUrl}/chat/completions`, {
      method: "POST",
      signal,
      headers: buildPoolRequestHeaders(apiKey, sessionId),
      body: JSON.stringify(body),
    });
  } catch (err) {
    const e = err as Error;
    const timedOut = e.name === "TimeoutError" || e.name === "AbortError";
    throw new ModelPoolError(timedOut ? "timeout" : "unreachable", e.message);
  }
}

async function poolHttpError(resp: Response): Promise<ModelPoolError> {
  const detail = (await resp.text()).slice(0, 200);
  return new ModelPoolError("http", `模型池回了 ${resp.status}：${detail}`, resp.status);
}

async function readPoolResponseJson(resp: Response): Promise<PoolResponseJson> {
  try {
    return (await resp.json()) as PoolResponseJson;
  } catch (err) {
    const e = err as Error;
    const timedOut = e.name === "TimeoutError" || e.name === "AbortError";
    throw new ModelPoolError(timedOut ? "timeout" : "invalid", e.message);
  }
}

function buildPoolTurn(json: PoolResponseJson): ModelTurn {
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
}
