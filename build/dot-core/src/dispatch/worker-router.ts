/**
 * src/dispatch/worker-router.ts —— 无头工人灰度的派发侧路由（config.dispatch.zcode_worker）。
 *
 * 开关在 index.ts 装配处（默认关）：开着才把 createZCodeWorkerRuntime 包进本路由器，
 * 关着就直连旧本机工人，旧代码路径一行不换；回退 = 配置布尔改回 false。
 *
 * 这里只做两件事（施工单 §2c / 组 4）：
 *
 * 1. 任务判定档（taskTierOf）——「只把 judgeTier 档位 ≤ max_tier 的任务派新工人；
 *    档位 5/6（human/deny）永不派」。任务本身没有档位字段，这里按任务的「代表性
 *    动作」过 judgeTier 同一把尺：
 *    - 意图/声明先认代表性手：浏览器类 → browser（可逆给 3 档；带提交/发送类词
 *      按不可逆 → 4 档）、桌面类 → desktop（4 档）；
 *    - 动词给代表性动作：写类 → write、读类 → read（judgeTier 的 READ/WRITE_ACTION
 *      词表只收拉丁词，中文动词要先译成动作名才进得了 1/2 档）；
 *    - 其余语义判定（身份钱 5、删除危险 6、不可逆 4、拿不准 4）全部交给 judgeTier
 *      的关键词与六档规则，不在此处另立词表。
 *    口径与闸门一致：判不清 → 4 档（unclear）→ 一律旧工人，宁可保守（灰度节奏本来
 *    就是「tier≤2 跑一周再放量」）。判档函数可注入（deps.tierOf），测试与将来换
 *    判档器都不用动路由。
 *
 * 2. 按档路由（createWorkerRouter）——**认真度档位是 cheap**（用户显式选的便宜档）、
 *    档位 ≤ min(max_tier, 4) **且声明了工作区**的任务派 primary（无头工人），其余派
 *    fallback（旧本机工人）；waitForRun / cancel 跟着 runId 走同一个工人，不串台。
 *    工作区这一条是开工前提不是偏好：无头工人
 *    没工作区就拒单（zcode-worker 的 [needs-input] fail-closed），只读任务判 1 档
 *    又不需要工作区证据（judgeTier 第 10 条），不拦就会「派过去→拒单→paused→
 *    resume 再拒」永久卡死；旧工人对 explore 有 dispatch.default_workspace 兜底
 *    （local-worker.ts），这类任务留给它本来就能跑。primary.run 抛错同样回落
 *    fallback（探测不到/起不来的兜底，口径同 zcode_foreman 的 unavailable 回落）；
 *    run 之后的结局不换工人重跑，免得同一步在两处各记一遍账。
 */

import { judgeTier } from "../gate/judge.ts";
import type { GateInput, TierVerdict } from "../gate/types.ts";
import { taskIdFromSessionKey } from "../hands/identity.ts";
import { workspaceFromDeclared } from "../context/anchor.ts";
import { getTask, type LedgerDb } from "../ledger/index.ts";
import type { TaskRow } from "../ledger/types.ts";
import type {
  SubagentRunParamsLike,
  SubagentRunResultLike,
  SubagentRuntimeLike,
  SubagentWaitResultLike,
} from "../plugin-api.ts";

/** 浏览器类意图 → 代表性手 browser（judgeTier 第 7 条：可逆 3 档的唯一入口）。 */
const BROWSER_INTENT_RE = /浏览器|网页|网址|网站|https?:\/\/|www\.|\bbrowser\b|\bwebsite\b/i;

/** 桌面类意图 → 代表性手 desktop（judgeTier 第 6 条：电脑键鼠每次问，4 档）。 */
const DESKTOP_INTENT_RE = /桌面|电脑上点|点桌面上|键鼠|\bdesktop\b/i;

/** 写类动词 → 代表性动作 write（工作区内 2 档；危险/不可逆词仍由 judgeTier 先拦）。 */
const WRITE_VERB_RE =
  /写|新建|创建|建一个|修改|改动|编辑|保存|存到|归档|整理|复制|移动|压缩|解压|\bwrite\b|\bcreate\b|\bedit\b|\bmkdir\b|\bcopy\b|\bmove\b|\bfill\b|\btype\b/i;

/** 读类动词 → 代表性动作 read（1 档）。 */
const READ_VERB_RE =
  /读|查看|看一眼|列一下|列出|搜索|搜一下|找一下|汇总|统计|清点|\bread\b|\blist\b|\bsearch\b|\bview\b|\bfind\b|\bgrep\b|\bstat\b|\binspect\b/i;

/** 提交/发送类词：浏览器意图里带这些按不可逆（4 档），不给 3 档。 */
const SUBMIT_WORD_RE =
  /提交|发送|上传|发帖|下单|预约|支付|删除|\bsubmit\b|\bsend\b|\bupload\b|\bpost\b|\border\b|\bbook\b|\bpay\b|\bcommit\b|\bpush\b|\bdelete\b/i;

/**
 * 手机两只手（phone / phone_task）只挂在本机工人身上：无头工人的工具表里没有它们。
 * 2026-12-17 线上实测：意图原话点名 phone_task，无头工人还是拿 read/exec 翻了 23 步，
 * 最后被 dot_self 拒掉；只读的 list 任务更惨，零步骤直接回了一句结论。
 * 意图/声明里点到手机就按 4 档判，路由一律留给本机工人。
 */
const PHONE_INTENT_RE = /手机|phone_task|\bphone\b|言出|\bmika\b/i;

/**
 * 本机 LocalMCP 手（localmcp）同样只挂在本机工人身上，无头工人的工具表里没有它。
 * 2026-12-18：意图/声明里点到 localmcp 或本机 ZCode / 本机引擎时按 4 档判，
 * 路由留给本机工人（它再用 localmcp 手经 LocalMCP 把活派给 ZCode）。
 */
const LOCALMCP_INTENT_RE = /localmcp|本机\s*zcode|本地\s*zcode|\bzcode\b|本机引擎|本地引擎/i;

function declaredText(task: TaskRow): string {
  const raw = (task.declared_json ?? "").trim();
  if (raw === "" || raw === "null") return "";
  // 声明整段进判档文本：里面有 workspace/tool 之类的语义标记，关键词表吃得下。
  return raw.length > 400 ? raw.slice(0, 400) : raw;
}

/**
 * 任务判定档：代表性动作过 judgeTier（同一把六档尺）。
 * judge 可注入（测试用），默认 judgeTier。
 */
export function taskTierOf(task: TaskRow, judge: (input: GateInput) => TierVerdict = judgeTier): TierVerdict {
  const text = [task.intent ?? "", task.restated ?? "", declaredText(task)]
    .filter((part) => part.trim() !== "")
    .join(" ");
  // 手机两只手只在本机工人手里（见 PHONE_INTENT_RE 注释）：一律按 4 档判，
  // 让路由回落旧工人；判档结果只用于路由，真正的档位仍在手自己的闸门里。
  if (PHONE_INTENT_RE.test(text)) {
    return {
      tier: 4,
      rule: "phone_hand_local_only",
      reason: "手机两只手（phone / phone_task）只挂在本机工人身上",
      handling: "ask",
      sideEffect: "unknown",
      judgeNeeded: false,
    };
  }
  // localmcp 手只在本机工人手里（见 LOCALMCP_INTENT_RE 注释）：同样一律按 4 档判，
  // 让路由回落本机工人，再由本机工人用 localmcp 手把活派给本机 ZCode。
  if (LOCALMCP_INTENT_RE.test(text)) {
    return {
      tier: 4,
      rule: "localmcp_hand_local_only",
      reason: "本机 LocalMCP 手（localmcp）只挂在本机工人身上",
      handling: "ask",
      sideEffect: "unknown",
      judgeNeeded: false,
    };
  }
  const tool = BROWSER_INTENT_RE.test(text) ? "browser" : DESKTOP_INTENT_RE.test(text) ? "desktop" : "";
  const action = WRITE_VERB_RE.test(text) ? "write" : READ_VERB_RE.test(text) ? "read" : "";
  const workspace = workspaceFromDeclared(task) ?? undefined;
  const input: GateInput = {
    tool,
    action,
    // labelText 会吃 args.intent：意图原文是关键词判定的主要文本。
    args: { intent: text.slice(0, 600) },
    ...(tool === "browser" ? { reversible: !SUBMIT_WORD_RE.test(text) } : {}),
    // 任务声明了工作区 = 干活范围就在根内（写动作 2 档的前提）；
    // 没声明就不给 inWorkspace 证据，judgeTier 按「核对不了」给 4 档（拿不准），
    // 无头工人本来也只接声明了工作区的任务（zcode-worker 的开不了工拒单）。
    ...(workspace === undefined ? {} : { workspace, inWorkspace: true }),
  };
  return judge(input);
}

export interface WorkerRouterDeps {
  db: LedgerDb;
  /** 新工人（无头 ZCode）：判定档 ≤ max_tier 的任务派它。 */
  primary: SubagentRuntimeLike;
  /** 旧工人（本机工人）：其余任务与回落都走它。 */
  fallback: SubagentRuntimeLike;
  /** dispatch.zcode_worker_max_tier（0..4）；给函数取活值。 */
  maxTier: number | (() => number);
  /**
   * 总开关（dispatch.zcode_worker）。默认 true——装配处只在开着时才包路由；
   * 留这个口子是为了「关回 false 即回退」能在同一个进程里验证（也支持将来热拨）。
   */
  enabled?: boolean | (() => boolean);
  /** 判档注入口；默认 taskTierOf。 */
  tierOf?: (task: TaskRow) => TierVerdict;
  logger?: (level: "info" | "warn" | "error", message: string) => void;
}

function valueOf<T>(v: T | (() => T)): T {
  return typeof v === "function" ? (v as () => T)() : v;
}

/** sessionKey 认不出任务号时从消息里兜（task:<id>，与 zcode-worker 同口径）。 */
function taskIdFromMessage(message: string): string {
  const m = /(?:^|[:\s])task:([A-Za-z0-9_]+)/.exec(message ?? "");
  return m?.[1] ?? "";
}

/** 按判定档在新旧工人之间路由；接口与 SubagentRuntimeLike 一致，可整体换下旧工人。 */
export function createWorkerRouter(deps: WorkerRouterDeps): SubagentRuntimeLike {
  const log = deps.logger ?? ((): void => {});
  const runs = new Map<string, SubagentRuntimeLike>();

  function pick(taskId: string): { runtime: SubagentRuntimeLike; label: string } {
    const off = valueOf(deps.enabled ?? true) === false;
    if (off) return { runtime: deps.fallback, label: "本机工人（灰度关）" };
    if (taskId === "") return { runtime: deps.fallback, label: "本机工人（认不出任务号）" };
    const task = getTask(deps.db, taskId);
    if (task === null) return { runtime: deps.fallback, label: "本机工人（任务不存在，保守）" };
    // 认真度闸（K4）：用户选的档位优先于省钱路由。只有显式 cheap 才有资格走无头工人——
    // 无头引擎在 Windows 上不认 HOME/USERPROFILE/ZCODE_HOME 引导、读真实家目录配置，
    // per-run provider 配置无法保证选档（work5 实测），把 balanced/strong 派过去等于悄悄降级。
    if (task.profile !== "cheap") {
      return { runtime: deps.fallback, label: `本机工人（认真度档位 ${task.profile || "未设"} 不派无头）` };
    }
    // 开工前提：任务声明了工作区（无头工人的 --cwd）。没声明的任务——典型是只读
    // 调研（judgeTier 第 10 条只读 1 档不需要工作区证据）——派给无头工人只会被拒成
    // [needs-input] → scheduler 转 paused，resume 走同一路由再拒，永久卡死。
    // 一律留旧工人：local-worker 对 explore 有 dispatch.default_workspace 兜底，能跑。
    if (workspaceFromDeclared(task) === null) {
      return { runtime: deps.fallback, label: "本机工人（没声明工作区，无头工人开不了工）" };
    }
    const tierOf = deps.tierOf ?? taskTierOf;
    const verdict = tierOf(task);
    // 上限只到 4：5/6 档（human/deny）永不派新工人，配置写多大都不越界。
    const cap = Math.min(Math.max(0, Math.floor(valueOf(deps.maxTier))), 4);
    if (verdict.tier <= cap) {
      return { runtime: deps.primary, label: `无头工人（判定档 ${verdict.tier} ≤ ${cap}）` };
    }
    return { runtime: deps.fallback, label: `本机工人（判定档 ${verdict.tier} > ${cap}）` };
  }

  return {
    async run(params: SubagentRunParamsLike): Promise<SubagentRunResultLike> {
      const taskId = taskIdFromSessionKey(params.sessionKey) ?? taskIdFromMessage(params.message);
      const first = pick(taskId);
      let target = first.runtime;
      let started: SubagentRunResultLike;
      try {
        started = await target.run(params);
      } catch (err) {
        // 新工人起不来（探测不到/桥挂了）就回落旧工人，不把任务烧掉。
        // 旧工人自己抛错照旧抛（原有行为不变）。
        if (target !== deps.primary) throw err;
        log("warn", `任务 ${taskId || "?"} 无头工人起不来，回落本机工人：${(err as Error).message}`);
        target = deps.fallback;
        started = await target.run(params);
      }
      runs.set(started.runId, target);
      log("info", `任务 ${taskId || "?"} → ${target === deps.primary ? "无头工人" : "本机工人"}（${first.label}，runId=${started.runId}）`);
      return started;
    },
    async waitForRun(params: { runId: string; timeoutMs?: number }): Promise<SubagentWaitResultLike> {
      const target = runs.get(params.runId) ?? deps.fallback;
      return target.waitForRun(params);
    },
    cancel(params: { runId: string }): void {
      const target = runs.get(params.runId) ?? deps.fallback;
      target.cancel?.(params);
    },
  };
}
