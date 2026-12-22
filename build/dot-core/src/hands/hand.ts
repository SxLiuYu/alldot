/**
 * src/hands/hand.ts —— 手的外壳：A.4 的七步，串行语句，不靠钩子时序。
 *
 *   1) 按 toolCallId 从身份表取会话（取不到 → fail-closed）
 *   2) 解析 task：**只认会话身份**（sessionKey 的 `task:<id>` 或身份表里的 taskId）；
 *      参数里的 task_id 只在「没有会话身份」的直接调用里用，且与会话冲突时拒绝
 *   2.5) 动作归一化（由 spec 提供；只认这只手自己的动作表）
 *   3) 闸门判定（src/gate 的 judgeTier；6 档直接拒，5 档交人，4 档出请示卡）
 *   3.5) 主题键（computeSubjectKey；参数由 spec 给）
 *   4) 审批：pending 等、approved 执行（markApprovalExecuting → 执行 → markApprovalExecuted），
 *      建单时任务转 awaiting_approval 并写 blocked_on、同时把请示卡交给桥
 *   4.5) 单例锁（desktop / 浏览器；闸门放行后、写前记账前拿，finally 释放）
 *   5) steps 行 INSERT + COMMIT（写前记账；beginStep 返回时已提交）
 *   6) 第 2 档先快照再动手（src/hands/snapshot.ts），然后用 spec 的落地动作动手
 *   7) UPDATE 结果（endStep）；批准过的动作再把审批单推到 executed/failed
 *
 * 为什么 5 必须在 6 前面：崩在 6 和 7 之间时账本里留的是「started 未结束」，
 * 恢复协议（A.9）据此问人或重排；先动手后记账，崩在中间就留下没人知道的写。
 *
 * 两个「拒绝」不写 steps 行：身份缺失和任务归不到（含会话与参数冲突）。
 * 那时还不知道该记到哪个任务上，写进去等于伪造归因。
 *
 * 2026-11-25 起的结构：本文件是**通用壳**（身份/任务/六档/审批/记账/快照/结果），
 * 每只手的差异收进 `HandSpec`：动作归一化、闸门输入、主题键参数、快照目标、
 * 落地动作、审批卡文案、步骤与结果 artifact 形状、单例锁资源。
 * 最小手（practice）是这个接口的第一个实例，`runPracticeHand` 保持原签名。
 */

import { closeSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, resolve, sep } from "node:path";
import {
  beginStep,
  computeSubjectKey,
  StaleWriterError,
  appendEvent,
  endStep,
  findAskOnceApproval,
  findOpenApprovalBySubjectKey,
  findSucceededStepBySubjectKey,
  getApproval,
  getArtifact,
  getTask,
  listSteps,
  markApprovalExecuted,
  markApprovalExecuting,
  parseBlockedOn,
  putArtifact,
  setTaskState,
  type ApprovalRow,
  type LedgerDb,
  type TaskRow,
} from "../ledger/index.ts";
import { createApproval, decideApproval, judgeTier } from "../gate/index.ts";
import type { GateInput, Handling, TierVerdict } from "../gate/types.ts";
import { looksLikeOutboundOrSystem, HINT_LIMIT, INTENT_LIMIT, SCRIPT_EXCERPT_LIMIT } from "../gate/model-judge.ts";
import type { ApprovalJudge, MaterialExcerpt, ModelJudgeVerdict, ScriptExcerpt } from "../gate/model-judge.ts";
import { isExecToolName } from "../gate/judge.ts";
import { isLowRiskReadOnlyCommand } from "../gate/low-risk.ts";
import { declaredAllowedTools, declaredWorkspaceOfTask } from "../task-declared.ts";
import { snapshotDir } from "../rollback/fs-snapshot.ts";
import type { DotCoreConfig } from "../config.ts";
import {
  PracticeError,
  listDir,
  makeDir,
  practiceRootOf,
  resolvePracticePath,
  writeTextFile,
  type ListResult,
  type MkdirResult,
  type WriteResult,
} from "./practice.ts";
import { IdentityMissingError, taskIdFromSessionKey, type IdentityTable, type ToolCallIdentity } from "./identity.ts";
import { snapshotPath } from "./snapshot.ts";
import { acquireHandLock } from "./singleton.ts";

export const PRACTICE_TOOL_NAME = "practice";
/**
 * 我们自己的手（工具名）。内置工具治理（src/hands/builtin.ts）要跳过这些工具：
 * 它们在 execute 里已经走完七步，钩子再判一次会变成双份审批/双行 steps。
 *
 * **"files" 必须在这张表里**（2026-11-25 评审实测）：漏了它，工人在会话里调 files
 * 会被通用钩子当成名单外工具，判 4 档出请示卡，runFilesHand → runHandShell 那条
 * 写前记账/快照/单例锁的路径一次都跑不到。工具名与 src/hands/hand-tool.ts:64 的
 * FILES_TOOL_NAME 一致。
 */
export const DOT_HAND_TOOL_NAMES: readonly string[] = Object.freeze([
  PRACTICE_TOOL_NAME,
  "files",
  "desktop",
  "logged_browser",
  "clean_browser",
  "wechat",
  "wecom",
  "phone",
  "phone_task",
  "localmcp",
  "tmall",
  "devices",
  "feishu",
  "email",
  "exec",
  "bash",
  "todo_rules",
]);
/**
 * 返回给模型的正文上限（A.10：手的输出由我们的代码截短）。
 * 2026-11-30 从 4000 提到 20000：4000 字符只够约 2000 汉字，一个 8500 字符的源码
 * 文件读进来只能看到约 40%，模型看不到全貌就反复用不同命令重读同一文件
 * （账本实测同一文件被读 48 次）。20000 字符约 5K tokens，相对 131072 的窗口是安全余量。
 * 各手若有自己的更严限制（browser snapshot 等）仍以自己的为准。
 */
export const HAND_TEXT_LIMIT = 20_000;

/**
 * 崩溃恢复跳过重做时，回带给模型的上一次结果正文上限。
 * 2026-11-30 从 1500 提到 8000：只带 1500 字符时模型拿到的信息不全，会换个命令再问一遍
 * （2026-11-27 真机上同一条任务在 epoch 3 里连着重试 cat/ls/rg 十几步）。
 * 2026-12-14 提到 20000，与手给模型的即时回话上限 HAND_TEXT_LIMIT 同口径：
 * 邮箱 read 的正文在 artifact 里最多 20000 字，回带只给 8000 会让模型重读那封邮件。
 */
const PRIOR_TEXT_CHARS = 20_000;

/**
 * 上一步的结果正文（给「同一步之前已经成功过」那条提示用）。
 * 结果 artifact 是 JSON（{ok, action, data:{path/cmd/stdout…}}），这里挑对模型有用的字段；
 * 不是 JSON 就当纯文本截一段。挑不出任何真实内容时返回空串——调用方按
 * 「上步结果不可恢复，需重做」处理，不许拿占位句冒充结果（2026-12-09 真机：
 * email list 的 artifact 只有 count，summary 是「明细见上式字段」，工人换着参数
 * 连问 3 遍拿到的都是这句占位）。
 */
function priorResultText(db: LedgerDb, ref: string | null): string {
  if (ref === null) return "";
  try {
    const art = getArtifact(db, ref);
    if (!art.found || art.content == null) return "";
    const raw = String(art.content);
    let parsed: Record<string, unknown> | null = null;
    try {
      parsed = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      // 不是 JSON：下面按原文给
    }
    if (parsed !== null) {
      const data = parsed["data"];
      const d =
        data !== null && typeof data === "object" && !Array.isArray(data)
          ? (data as Record<string, unknown>)
          : {};
      // recall_text 是「模型当时看到的正文」的留存（email read 为续跑/去重专门存的），
      // 优先于 summary：email 的 summary 是占位句，正文只在这里（2026-12-09 真机踩坑）。
      const recall = typeof d["recall_text"] === "string" ? (d["recall_text"] as string) : "";
      if (recall.trim() !== "") return recall.slice(0, PRIOR_TEXT_CHARS);
      const summary = parsed["summary"];
      // 占位 summary（「…（明细见上式字段）」这类）不是真实结果，继续往下挑字段。
      if (typeof summary === "string" && summary.trim() !== "" && !summary.includes("明细见上式字段")) {
        return summary.slice(0, PRIOR_TEXT_CHARS);
      }
      // 真实内容才算「上次的结果」（2026-12-09 审查）：正文/清单类字段；只有
      // account/folder/count/uid/subject/body_chars 这类元数据时按「上步结果不可恢复」
      // 处理（返回空串）——回元数据等于换了种假占位（旧 email list/read artifact 正是
      // 这种形状：data 只有 count 或 uid/subject，summary 是占位句）。
      const contentBits: string[] = [];
      for (const key of ["stdout", "text", "content", "recall_text"]) {
        const v = d[key];
        if (typeof v === "string" && v.trim() !== "") contentBits.push(v);
      }
      for (const key of ["messages", "rows", "items", "lines", "list", "entries", "records"]) {
        const v = d[key];
        if (typeof v === "string" && v.trim() !== "") contentBits.push(v);
        else if (Array.isArray(v) && v.length > 0) contentBits.push(`${key}: ${JSON.stringify(v)}`);
      }
      if (contentBits.length === 0) return "";
      const labels: string[] = [];
      for (const key of ["path", "cmd", "action"]) {
        const v = d[key];
        if (typeof v === "string" && v.trim() !== "") labels.push(`${key}: ${v}`);
      }
      return [...labels, ...contentBits].join("\n").slice(0, PRIOR_TEXT_CHARS);
    }
    return raw.slice(0, PRIOR_TEXT_CHARS);
  } catch {
    return "";
  }
}

/**
 * 上步结果不可恢复（artifact 被回收/读不出）时的回话。必须让工人看见这句实话并重做，
 * 不能回「结果同上一次，不用再查」那种假占位。
 */
const UNRECOVERABLE_RESULT_TEXT = "上步结果不可恢复，需重做。";

/**
 * 这个 subject_key 上有没有已经喊过一次「上步结果不可恢复」的跳过标记（在 afterSeq 之后）。
 * 有＝工人已经收到过「需重做」，它的重新调用要放行真执行，否则永远撞同一堵墙。
 */
function hasUnrecoverableRedoMarker(db: LedgerDb, taskId: string, subjectKey: string, afterSeq: number): boolean {
  try {
    return listSteps(db, taskId).some(
      (s) =>
        s.seq > afterSeq &&
        s.subject_key === subjectKey &&
        s.status === "skipped" &&
        (s.error ?? "").includes("上步结果不可恢复"),
    );
  } catch {
    return false;
  }
}

const TERMINAL_TASK_STATES = new Set(["done", "failed", "cancelled"]);

/**
 * 这个任务的 run_epoch 是怎么涨上去的。
 *
 * `run_epoch > 0` 既可能是「进程崩了重来」，也可能是「审批通过后正常重新排队」，
 * 两者的正确说法完全不同。2026-11-30 真机：审批通过重排后，工人每次重复读文件都收到
 * 「崩溃恢复：同一步之前已经成功过……没有重做」，它以为自己把什么弄坏了，接着又去读别的。
 * 事件表里 `task_requeued` 的 `from` 字段能区分：`awaiting_approval` 是审批重排。
 */
function requeueNoteFor(db: LedgerDb, taskId: string): string {
  try {
    const row = db
      .prepare(
        "SELECT payload_json FROM events WHERE task_id = ? AND type = 'task_requeued' ORDER BY seq DESC LIMIT 1",
      )
      .get(taskId) as { payload_json?: string } | undefined;
    if (row === undefined || typeof row.payload_json !== "string") return "崩溃恢复";
    const payload = JSON.parse(row.payload_json) as Record<string, unknown>;
    return payload["from"] === "awaiting_approval" ? "重新排队" : "崩溃恢复";
  } catch {
    return "崩溃恢复";
  }
}


export interface HandDeps {
  db: LedgerDb;
  config: DotCoreConfig;
  /** 有身份表＝插件运行时；没有＝直接调用（测试/脚本），此时必须显式给 task_id。 */
  identity?: IdentityTable;
  /** 默认 judgeTier；测试注入用。 */
  judge?: (input: GateInput) => TierVerdict;
  /** 把请示卡交给桥（A.6 链路第一跳）。没有就只记日志，不假装通知过。 */
  notify?: (approvalId: string) => Promise<{ ok: boolean; detail: string }>;
  /** snapshots 根目录；没给＝不拍快照，步骤结果里如实标 unavailable。 */
  snapshotsRoot?: string;
  logger?: (level: "info" | "warn" | "error", message: string) => void;
  now?: () => Date;
  /**
   * 少数「改了要马上生效」的配置项（自动同意档位 + 四类数据开关）。
   * 没给就用 config 里那份启动快照（src/runtime/live-config.ts）。
   * refreshDataClasses 在拼 GateInput 前调用，独立派发器进程不必等下一次 autoMax 判定才刷新。
   */
  liveSettings?: {
    autoApproveMaxTier: () => number;
    refreshDataClasses?: () => void;
  };
  /**
   * 模型审批员（用户口径 2026-12-16）。给了才启用：规则判不清、要问人、会被直接拒的动作，
   * 以及跑代码但不拍快照的 exec/bash，先交给它判断是不是不可逆或影响很大。
   * 普通操作由它同意；不可逆或大影响的、以及它给不出结论的，照旧请用户批准。
   */
  judgeApproval?: ApprovalJudge;
}

export interface HandApprovalFields {
  question?: string;
  options?: string[];
  detail?: string;
  /** 审批卡标题；不传用手默认标题。 */
  title?: string;
  /** 结构化字段，审批卡逐行展示（主动值班建日程会在这里放来源/事项/时间等）。 */
  fields?: Array<{ label: string; value: string }>;
}

export interface HandRequest {
  toolCallId?: string;
  taskId?: string;
  action?: string;
  path?: string;
  content?: string;
  overwrite?: boolean;
  /** 非 practice 手（desktop / 浏览器）的原始参数；practice 不读它。 */
  params?: Record<string, unknown>;
  /** 审批卡结构化展示字段；由调用方（如主动值班 coordinator）注入，手没消费就忽略。 */
  approval_detail?: HandApprovalFields;
  /** 这个动作必须人工明确批准；runHandShell 会跳过自动同意。 */
  forceManualApproval?: boolean;
}

export type HandCode =
  | "ok"
  | "identity_missing"
  | "no_task"
  | "task_mismatch"
  | "task_not_found"
  | "task_terminal"
  | "task_paused"
  | "practice_root_missing"
  | "workspace_missing"
  | "denied"
  | "disabled"
  | "read_only"
  | "human_required"
  | "awaiting_approval"
  | "bad_action"
  | "busy"
  | "human_took_over"
  | "captcha_handoff"
  | "stale_run"
  | "failed";

export type HandData = ListResult | MkdirResult | WriteResult | Record<string, unknown> | null;

export interface HandOutcome {
  ok: boolean;
  code: HandCode;
  /** 给模型看的正文（已截短）。 */
  text: string;
  /** 归因与审计用；不参与提示词。 */
  taskId: string | null;
  stepId: string | null;
  approvalId: string | null;
  tier: number | null;
  rule: string | null;
  sideEffect: string | null;
  /**
   * 失败时的具体错误码（手自己给的，例如 scope_missing / mcp_failed）。
   * `code` 只到 HandCode 这一层（failed 是统称），工人靠这个判断「换个手也没用」。
   */
  errorCode?: string;
  /** 这一步的完整结果存在 artifacts 里，这里的 hash 可被 dot_recall 取回。 */
  resultRef: string | null;
  /** 第 2 档拍过的快照行号；没拍或拍不了为 null。 */
  snapshotRef: string | null;
  data?: HandData;
}

// ── 壳与具体手的接口 ────────────────────────────────────────────────────────

export interface HandActResult {
  data: HandData;
  /** 给模型看的正文（不含截短，由壳统一 clamp）。 */
  summary: string;
}

export interface HandApprovalCard {
  args: unknown;
  title: string;
  detail: unknown;
}

/** 手壳在动作成功后停手（验证码交接等）；approvalId 用于「第 3 次先问」这类新单。 */
export interface HandStop {
  code: HandCode;
  text: string;
  approvalId?: string | null;
}

export interface HandStepExtra {
  taskId: string;
  approvalId: string | null;
  verdict: TierVerdict;
}

export interface HandResultExtra {
  data: HandData;
  snapshotRef: string | null;
  approvalId: string | null;
  verdict: TierVerdict;
}

export type HandPrepareResult<C> =
  | { ok: true; ctx: C }
  | { ok: false; code: HandCode; text: string };

/** 审批策略（见 HandSpec.approvalPolicy）。 */
export interface ApprovalPolicy {
  mode: "auto" | "ask_once" | "always";
  /** 规则 3 的同类键；缺省 = 动作名。 */
  onceKey?: string;
}

/**
 * 一只手的差异面。壳保证身份、任务、六档、审批、写前记账、endStep 的顺序不因手而异。
 */
export interface HandSpec<C = unknown> {
  /** 账本里的工具名（steps.tool / 审批单 tool / 主题键）。 */
  toolName: string;
  /** 闸门看的工具名；默认同 toolName。clean_browser 用 "browser" 才能落第 3 档。 */
  gateTool?: string;
  /** 动作归一化；null = 不认识，按 bad_action 拒。 */
  normalize(req: HandRequest): string | null;
  /** bad_action 的中文提示（每只手的动作枚举不同）。 */
  badActionText: string;
  /** 动作上下文（练习根、MCP 客户端、当前窗口等）。执行前的停手检查也在这里。 */
  prepare(
    deps: HandDeps,
    task: TaskRow,
    action: string,
    req: HandRequest,
  ): HandPrepareResult<C> | Promise<HandPrepareResult<C>>;
  /** 构造 GateInput（给闸门看的事实，不是断言）。 */
  gateInput(action: string, req: HandRequest, ctx: C): GateInput;
  /** 闸门判完后的最后修正；只用于补判档缺口（例如只读电脑动作）。 */
  adjustVerdict?(verdict: TierVerdict, action: string, req: HandRequest, ctx: C): TierVerdict;
  /** 是否禁用自动同意（如飞书 create 必须真人点）。2026-12-10 起按 "always" 吃（见 approvalPolicy）。 */
  forceManualApproval?(action: string, req: HandRequest, ctx: C): boolean;
  /**
   * 审批策略（用户拍板 2026-12-10 三条规则）。**规则 3 只在手声明了这个钩子时启用**：
   * 没声明的手维持 B.9「一次性消耗，再做要新单」（email 改正文/换账号另出卡、feishu 换参数
   * 另出卡这些防绕过口径都钉在测试里，动作名粒度的「同类」会把它们豁免掉）。
   * - "auto"（缺省）：tier ≤ auto_approve_max_tier 自动同意；同任务同类（onceKey）人工批过
   *   一次后，后续同类不再出卡（规则 3「同类只问一次」）。
   * - "ask_once"：不自动同意（第一回必须人批），但吃规则 3（浏览器写类 evaluate）。
   * - "always"：每次都出卡，不自动同意也不吃规则 3（浏览器 handle_dialog：弹窗逐次确认新内容）。
   * 调用方 req.forceManualApproval、既有 forceManualApproval（企微 send）与四类敏感数据
   * （verdict.dataClass）恒按 "always"，不吃规则 3——那几类是「每次都要人点头」。
   * onceKey：规则 3 的「同类」键，缺省 = 动作名；浏览器带验证码交接轮次（交接后重新出卡）。
   * 跨任务不豁免：同类键只在同 task_id 里查（ledger.findAskOnceApproval）。
   */
  approvalPolicy?(action: string, req: HandRequest, ctx: C): ApprovalPolicy;
  /**
   * 这个动作必须由模型审批员判断（用户口径 2026-12-22：手机写动作全部走模型审批员）。
   * 返回 true 时：
   * - 即使 approvalPolicy 声明了 "always"（不接受按档位自动同意与同类免卡），仍送模型审批；
   * - 模型同意才执行（账本落 model_judge_approved）；模型判要用户批准、标了不可逆/高影响、
   *   超时、出错或没结论，以及模型审批开关关着/没接上，一律出请示卡，不退回按档位自动同意；
   * - 四类敏感数据、调用方点名必须人批的动作仍不送模型，按原规则直接出卡。
   */
  requiresModelJudge?(action: string, req: HandRequest, ctx: C): boolean;
  /**
   * 同任务同动作键 pending 去重时用的动作键，缺省 = 动作名。
   * 需要把「轮次」算进动作身份的手（例如桌面人接管后要重新问）覆盖它。
   */
  pendingActionKey?(action: string, req: HandRequest, ctx: C): string;
  /**
   * 这一步是不是只会把内容交给用户本人，没有可选的第三方收件人。是的话不送模型审批
   * （用户口径 2026-12-16：普通操作不用用户批；发给用户本人的交付不算对外发送），
   * 按上线前的做法处理：第 4 档在自动同意上限以内就自动同意。
   * 例：飞书 send_file / send_image 固定发到用户自己的飞书。
   */
  deliversToUserOnly?(action: string, req: HandRequest, ctx: C): boolean;
  /**
   * 送模型审批时附带的内容摘录（2026-12-16 优化）：邮件正文、文件写入内容等——
   * 主体键里为了不带全文只放了哈希，模型看到参数时看不到「到底要发/写什么」。
   * 只附前 MATERIAL_EXCERPT_LIMIT 字；没声明或返回空数组就不附。
   */
  approvalMaterials?(action: string, req: HandRequest, ctx: C): MaterialExcerpt[];
  /** 主题键参数（同一动作重发必须得到同一个 key）。 */
  subjectParams(action: string, req: HandRequest, ctx: C): unknown;
  /** 快照目标；null = 不拍（例如只读）。抛错按 snapshot_failed 处理。 */
  snapshotTarget(action: string, req: HandRequest, ctx: C): { abs: string; label: string } | null;
  /** 动作前置校验；返回非 null 就拒，不记账（批量上限等）。 */
  validate?(action: string, req: HandRequest, ctx: C): { code: HandCode; text: string } | null | Promise<{ code: HandCode; text: string } | null>;
  /** 落地动作。抛出的异常由壳标 failed 步骤。 */
  act(action: string, req: HandRequest, ctx: C): HandActResult | Promise<HandActResult>;
  /** 动作失败时进 artifact/error 的业务 code；默认 "unexpected"。 */
  errorCode?(err: unknown): string;
  /** 第 4 档请示卡的参数与文案。 */
  approvalCard?(action: string, req: HandRequest, ctx: C, task: TaskRow, verdict: TierVerdict): HandApprovalCard;
  /** 步骤 args artifact 内容。 */
  stepArgs?(action: string, req: HandRequest, ctx: C, extra: HandStepExtra): unknown;
  /** 结果 artifact 内容。 */
  resultArtifact?(action: string, req: HandRequest, ctx: C, extra: HandResultExtra): unknown;
  /**
   * 结果 artifact 是否并入 actResult.summary（默认 true）。
   * 涉及凭据/正文的手（email）设 false：summary 是给模型看的即时回话，
   * 里面含邮件全文，不能进 artifact / dot_recall / 崩溃恢复回带链。
   */
  artifactIncludesSummary?: boolean;
  /** 动作成功后、记结果之前的停手检查（验证码交接等）。approvalId 用于「第 3 次先问」这类新单。 */
  afterAct?(
    deps: HandDeps,
    task: TaskRow,
    action: string,
    req: HandRequest,
    ctx: C,
    result: HandActResult,
  ): HandStop | null | Promise<HandStop | null>;
  /** 一次性资源锁；null = 这把锁不适用。 */
  lockResource?(action: string, req: HandRequest, ctx: C): string | null;
}

function clamp(text: string): string {
  if (text.length <= HAND_TEXT_LIMIT) return text;
  return `${text.slice(0, HAND_TEXT_LIMIT)}\n…（已截短，完整内容见 artifacts）`;
}

function refusal(code: HandCode, text: string, extra: Partial<HandOutcome> = {}): HandOutcome {
  return {
    ok: false,
    code,
    // 拒得早（准备阶段、参数校验、动作名不认识）也要带错误码：工人靠它认硬失败。
    // 2026-11-25 真机：files 报 workspace_missing 时没带码，工人白试了一步才收工，
    // 任务结论写成「一步都没做（no_steps）」，把真正的原因盖掉了。
    errorCode: extra.errorCode ?? code,
    text: clamp(text),
    taskId: extra.taskId ?? null,
    stepId: extra.stepId ?? null,
    approvalId: extra.approvalId ?? null,
    tier: extra.tier ?? null,
    rule: extra.rule ?? null,
    sideEffect: extra.sideEffect ?? null,
    resultRef: extra.resultRef ?? null,
    snapshotRef: extra.snapshotRef ?? null,
    data: extra.data ?? null,
  };
}

function normalizeAction(action: unknown): "list" | "mkdir" | "write" | "read" | null {
  const a = typeof action === "string" ? action.trim().toLowerCase() : "";
  if (a === "list" || a === "ls" || a === "dir") return "list";
  if (a === "mkdir" || a === "create_dir" || a === "createdir") return "mkdir";
  if (a === "write" || a === "write_text" || a === "writefile") return "write";
  if (a === "read" || a === "cat" || a === "view" || a === "show" || a === "read_file") return "read";
  return null;
}

/** 第 1 步：身份。有身份表就必须取到；取到后只能用一次（重放拒）。 */
function resolveIdentity(deps: HandDeps, req: HandRequest): ToolCallIdentity | null {
  if (deps.identity === undefined) return null;
  const toolCallId = typeof req.toolCallId === "string" ? req.toolCallId : "";
  if (toolCallId === "") throw new IdentityMissingError("");
  const found = deps.identity.take(toolCallId);
  if (found === null) throw new IdentityMissingError(toolCallId);
  return found;
}

type TaskResolution =
  | { ok: true; task: TaskRow }
  | { ok: false; code: HandCode; text: string };

/**
 * 第 2 步：任务。**归因只认会话身份**（A.4 第 2 步、A.7「归不到就拒绝」、A.8）。
 * 参数里的 task_id 不能改写归属：会话是 task:A、参数写 B，就拒绝，不记到 B 名下。
 * 没有身份表（脚本/测试直接调用）时没有会话可认，才允许用显式 task_id。
 */
function resolveTask(deps: HandDeps, req: HandRequest, identity: ToolCallIdentity | null): TaskResolution {
  const fromParams = typeof req.taskId === "string" ? req.taskId.trim() : "";

  if (deps.identity === undefined) {
    if (fromParams === "") {
      return { ok: false, code: "no_task", text: "没有会话身份，也没有 task_id：拒绝执行、不记账。" };
    }
    const task = getTask(deps.db, fromParams);
    if (task === null) return { ok: false, code: "task_not_found", text: `账本里没有任务 ${fromParams}` };
    return { ok: true, task };
  }

  const sessionTask = identity?.taskId ?? taskIdFromSessionKey(identity?.sessionKey) ?? "";
  if (sessionTask === "") {
    return {
      ok: false,
      code: "no_task",
      text: "这个会话不是工人会话（sessionKey 不是 task:<task_id>）：手只给工人会话用，拒绝执行、不记账。",
    };
  }
  if (fromParams !== "" && fromParams !== sessionTask) {
    return {
      ok: false,
      code: "task_mismatch",
      text: `参数 task_id=${fromParams} 与会话任务 ${sessionTask} 不一致：拒绝（归因只认会话）。`,
    };
  }
  const task = getTask(deps.db, sessionTask);
  if (task === null) return { ok: false, code: "task_not_found", text: `账本里没有任务 ${sessionTask}` };
  return { ok: true, task };
}

/**
 * 目标是不是真的在练习根里（给闸门看的事实，不是断言）。
 * 解析不了（绝对路径 / `..` / 盘符 / 符号链接）一律算「不在」，于是闸门按
 * B.9「超声明范围」给第 4 档提问——而不是让手先假装 inWorkspace=true 再在落地时炸。
 */
function pathInsideRoot(root: string, relPath: string | undefined): boolean {
  try {
    resolvePracticePath(root, relPath, { allowRoot: true });
    return true;
  } catch (err) {
    if (err instanceof PracticeError) return false;
    throw err;
  }
}

function gateInputFor(action: "list" | "mkdir" | "write", req: HandRequest, root: string): GateInput {
  return {
    tool: PRACTICE_TOOL_NAME,
    action,
    args: { path: req.path ?? null, action },
    target: typeof req.path === "string" && req.path !== "" ? req.path : ".",
    workspace: root,
    inWorkspace: pathInsideRoot(root, req.path),
  };
}

function isAllow(handling: Handling): boolean {
  return handling === "allow" || handling === "snapshot";
}

// ── 审批与任务状态（A.6、B.9）──────────────────────────────────────────────

/** 把任务写到「等待输入」，并把 blocked_on 指向这张审批单（可重复调用）。 */
function markTaskAwaiting(db: LedgerDb, taskId: string, approvalId: string, reason: string): void {
  const current = getTask(db, taskId);
  if (current === null || TERMINAL_TASK_STATES.has(current.state)) return;
  const blocked = current.blocked_on_json === null ? null : parseBlockedOn(current.blocked_on_json);
  if (current.state === "awaiting_approval" && blocked !== null && (blocked.approval_ids ?? []).includes(approvalId)) {
    return;
  }
  setTaskState(db, taskId, "awaiting_approval", {
    reason,
    blocked_on: { type: "human", reason, approval_ids: [approvalId] },
  });
}

/** 审批通过并执行完后，把任务从「等待输入」放回 running（只放我们自己挂上去的那个）。 */
function resumeTaskIfWaiting(db: LedgerDb, taskId: string, approvalId: string): void {
  const current = getTask(db, taskId);
  if (current === null || current.state !== "awaiting_approval") return;
  const blocked = current.blocked_on_json === null ? null : parseBlockedOn(current.blocked_on_json);
  if (blocked !== null && (blocked.approval_ids ?? []).length > 0 && !(blocked.approval_ids ?? []).includes(approvalId)) {
    return;
  }
  setTaskState(db, taskId, "running", { blocked_on: null, reason: "审批通过，继续执行" });
}

interface ApprovalAcquisition {
  mode: "execute" | "wait";
  approvalId: string;
  /** true = 这一轮新建的单（要转发给桥）。 */
  created: boolean;
  row: ApprovalRow;
}

/**
 * 第 4 步的完整状态机：pending → 等；approved → 抢占成 executing 后放行；
 * 没有活动单 → 建单。同一 subject_key 的幂等由账本的部分唯一索引兜底。
 */
function acquireApproval<C>(
  deps: HandDeps,
  task: TaskRow,
  verdict: TierVerdict,
  subjectKey: string,
  action: string,
  req: HandRequest,
  spec: HandSpec<C>,
  ctx: C,
): ApprovalAcquisition {
  const existing = findOpenApprovalBySubjectKey(deps.db, subjectKey);

  if (existing !== null && existing.status === "approved") {
    if (markApprovalExecuting(deps.db, existing.id)) {
      return { mode: "execute", approvalId: existing.id, created: false, row: existing };
    }
    const after = getApproval(deps.db, existing.id);
    return { mode: "wait", approvalId: existing.id, created: false, row: after ?? existing };
  }
  if (existing !== null) {
    return { mode: "wait", approvalId: existing.id, created: false, row: existing };
  }

  // ── 规则 3：同任务同类只问一次（2026-12-10 用户拍板三条规则）────────────────
  // 同一任务里同一「同类键」只问一次：还有 pending 的同类卡就等它（不重复出卡）；
  // 人工批过一次（approved/executing/executed）后续同类免卡直接放行。
  // 只在手声明 approvalPolicy 时启用（见 HandSpec.approvalPolicy 注释：别的手维持
  // B.9 一次性消耗，email/feishu 的防绕过口径钉在测试里，动作名粒度会把它们豁免掉）。
  // 恒「每次出卡」不吃这条：调用方 forceManualApproval / 既有 forceManualApproval
  // （企微 send）/ 四类敏感数据（dataClass）/ 必须走模型审批员的动作（requiresModelJudge：
  // 模型没同意时只能请人批，不能靠「人工批过同类」跳过）/ 手声明 "always"（浏览器 handle_dialog）。
  // 跨任务不豁免（findAskOnceApproval 只查本 task_id）；自动同意（decided_by='system'）
  // 不算「批过」；最近一次人工决定是拒绝/撤销就重新出卡（人说了不，就再问）。
  const policy = spec.approvalPolicy?.(action, req, ctx) ?? null;
  const forcedAlways =
    req.forceManualApproval === true ||
    spec.forceManualApproval?.(action, req, ctx) === true ||
    verdict.dataClass !== undefined ||
    spec.requiresModelJudge?.(action, req, ctx) === true;
  const policyMode = forcedAlways ? "always" : policy?.mode ?? "auto";
  // 同类键带工具名：logged_browser 与 clean_browser 的 evaluate 不互相豁免。
  // 没声明 approvalPolicy 的手用 pendingActionKey（缺省动作名）只做 pending 去重。
  const actionKey = spec.pendingActionKey?.(action, req, ctx) ?? action;
  const onceKey = `${spec.toolName}#${policy?.onceKey ?? actionKey}`;
  if (policy !== null && policyMode !== "always") {
    const seen = findAskOnceApproval(deps.db, task.id, onceKey);
    if (seen !== null && seen.status === "pending") {
      return { mode: "wait", approvalId: seen.id, created: false, row: seen };
    }
    if (seen !== null) {
      // 走到这里只剩「人工批过」的锚点（findAskOnceApproval 的口径）。
      if (seen.status === "approved" && !markApprovalExecuting(deps.db, seen.id)) {
        const after = getApproval(deps.db, seen.id);
        return { mode: "wait", approvalId: seen.id, created: false, row: after ?? seen };
      }
      appendEvent(deps.db, {
        type: "approval_ask_once_reused",
        task_id: task.id,
        payload: { approval_id: seen.id, tool: spec.toolName, action, once_key: onceKey },
      });
      deps.logger?.("info", `${spec.toolName}/${action} 同任务同类免卡（规则 3）：#${seen.id} 已批过，直接放行`);
      return { mode: "execute", approvalId: seen.id, created: false, row: seen };
    }
  }

  const card: HandApprovalCard = spec.approvalCard?.(action, req, ctx, task, verdict) ?? {
    args: { action },
    title: `${spec.toolName} 动作需要批准：${action}`,
    detail: {
      question: `允许这一步吗：${verdict.reason}`,
      options: ["同意", "拒绝"],
      detail: `${task.intent}\n工具：${spec.toolName}/${action}`,
    },
  };

  const created = createApproval(deps.db, {
    taskId: task.id,
    tool: spec.toolName,
    args: card.args,
    tier: verdict.tier,
    title: card.title,
    detail: card.detail,
    ttlMs: deps.config.approvals.ttl_hours * 3600 * 1000,
    subjectKey,
    // 同任务同动作键的 pending 卡只出一张（所有非 always 的手都带 ask_once_key）：
    // 声明了 approvalPolicy 的手还用它做「人工批过免卡」；没声明的手（email/feishu…）
    // 只会被建单入口用来复用 pending，已批单不复用（B.9 防绕过口径不变）。
    ...(policyMode !== "always" ? { askOnceKey: onceKey } : {}),
  });

  const row = getApproval(deps.db, created.approval.id) ?? created.approval;

  // 自动同意（config.approvals.auto_approve_max_tier）：0 = 关。
  // 这是一件**安全开关**，所以边界写死在代码里：
  //   · 上限最多到 4 档（配置里写 9 也只当 4）；
  //   · 5 档（身份/钱）与 6 档（危险/直接拒）永远不自动 —— 那两档本来就是「交还人手」；
  //   · 四类敏感数据即使自动同意开到 4 档也必须出卡（verdict.dataClass 是 A2 打的标记）；
  //   · "always"/"ask_once" 策略不自动同意（见 approvalPolicy）：写类脚本、弹窗确认、
  //     企微 send 这些要人点头的，auto_approve_max_tier 压不住；
  //   · 每一次自动同意都落一条 approval_auto_approved 事件，账本里查得到是谁放的。
  // 模型审批员判定「要交人」、模型没给出结论、或规则已写明不可逆时，不走按档位的自动同意
  // （用户口径 2026-12-16：只有不可逆、影响大的才由用户审批，这些正是要交人的那几类）。
  const modelSaysAsk = verdict.modelJudge !== undefined && verdict.modelJudge !== "approved";
  const autoMax =
    policyMode === "auto" && !modelSaysAsk
      ? Math.min(
          4,
          Math.max(0, deps.liveSettings?.autoApproveMaxTier() ?? deps.config.approvals.auto_approve_max_tier),
        )
      : 0;
  if (autoMax > 0 && row.status === "pending" && verdict.tier <= autoMax) {
    try {
      decideApproval(deps.db, row.id, {
        decision: "approved",
        decidedBy: "system",
        note: `自动同意（${verdict.tier} 档 ≤ 上限 ${autoMax}）`,
      });
      appendEvent(deps.db, {
        type: "approval_auto_approved",
        task_id: task.id,
        payload: { approval_id: row.id, tier: verdict.tier, tool: spec.toolName, action, max_tier: autoMax },
      });
      deps.logger?.("info", `自动同意 ${spec.toolName}/${action}（${verdict.tier} 档 ≤ 上限 ${autoMax}）`);
      const afterAuto = getApproval(deps.db, row.id) ?? row;
      if (afterAuto.status === "approved" && markApprovalExecuting(deps.db, afterAuto.id)) {
        return { mode: "execute", approvalId: afterAuto.id, created: true, row: afterAuto };
      }
    } catch (err) {
      // 自动同意失败不是致命错误：退回「等人点」，别把这一步直接判死。
      deps.logger?.("warn", `自动同意失败，改回等人点：${(err as Error).message}`);
    }
  }

  if (row.status === "approved" && markApprovalExecuting(deps.db, row.id)) {
    return { mode: "execute", approvalId: row.id, created: true, row };
  }
  return { mode: "wait", approvalId: row.id, created: true, row };
}

/**
 * 规则已经写明「不可逆 / 大影响」的动作：不交给模型判断，也不按档位自动同意，直接请用户批准。
 * 用户口径（2026-12-16）：一般的执行、写操作由模型判断是否同意；只有不可逆、影响大的才由用户审批。
 */
const ALWAYS_USER_RULES: ReadonlySet<string> = new Set(["browser_submit", "git_push", "git_destructive"]);

/**
 * 规则直接拒或交还人手的条目里，只有这两条可以交给模型重新判断（它们靠关键词命中，
 * 「备注里写了登录」「给脚本加执行权限」都会撞上）。凭据文件、dot 自己的配置和账本、
 * 受保护程序这些硬边界不重判，照旧直接拒。
 */
const JUDGEABLE_DENY_RULES: ReadonlySet<string> = new Set(["dangerous", "identity_money"]);

function appendJudgeEvent(db: LedgerDb, taskId: string, type: string, payload: Record<string, unknown>): void {
  try {
    appendEvent(db, { type, task_id: taskId, payload });
  } catch {
    // 账本写不进不影响审批结论；步骤行里仍带着档位与规则。
  }
}

/** 工作区外的只读命令只对这些目录送模型（2026-12-16 方案 P1-4）：用户个人资料目录。 */
const PERSONAL_DIR_NAMES: readonly string[] = Object.freeze([
  "Documents",
  "Desktop",
  "Downloads",
  "Pictures",
  "Videos",
  "Music",
  "OneDrive",
  "桌面",
  "文档",
  "下载",
  "图片",
  "音乐",
  "视频",
]);

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * 命令或参数里有没有引用用户个人目录（或家目录本身）。
 * 只读命令（闸门第 1 档 exec_readonly 放行）碰到这些路径时送模型判断；其余只读照旧不打扰。
 */
export function touchesPersonalDirs(text: string): boolean {
  // JSON.stringify 把 Windows 路径里的 `\` 写成 `\\`（2026-12-16 评估实测：不先归并时
  // `C:\\Users\\user\\Documents` 归一成 `c://users//user//documents`，匹配不上 `home/dir`）。
  const norm = String(text ?? "").replace(/\\\\/g, "/").replace(/\\/g, "/").toLowerCase();
  const home = (homedir() || "").replace(/\\/g, "/").toLowerCase().replace(/\/+$/, "");
  if (home !== "") {
    for (const name of PERSONAL_DIR_NAMES) {
      const dir = name.toLowerCase();
      if (norm.includes(`${home}/${dir}`) || norm.includes(`~/${dir}`)) return true;
    }
    const homeRe = new RegExp(`(?:^|[\\s"'(=,])${escapeRegExp(home)}/?(?=$|[\\s"');,|&/])`);
    if (homeRe.test(norm)) return true;
  }
  return /(?:^|[\s"'(=,])~(?:$|[\s"'),;|&])/.test(norm);
}

function workspaceRootOf(task: TaskRow): string | null {
  return declaredWorkspaceOfTask(task);
}

const SCRIPT_EXCERPT_MAX = 3;
const SCRIPT_READ_BYTES = 256 * 1024;
/** 会运行脚本/代码的解释器或壳；只有命令里出现它们才去读工作区脚本（`cat x.py` 不读）。 */
const SCRIPT_RUNNERS = new Set([
  "bash", "sh", "zsh", "pwsh", "powershell", "cmd", "cmd.exe",
  "python", "python3", "py", "node", "deno", "bun", "tsx", "ts-node", "ruby", "perl", "php",
]);

/** 这条命令是不是用解释器/壳在跑东西（按 shell 分隔符切段，看每段第一个词）。 */
function runsScript(paramsText: string): boolean {
  let text = String(paramsText ?? "");
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    const cmd = typeof parsed["command"] === "string"
      ? parsed["command"]
      : typeof parsed["cmd"] === "string"
        ? (parsed["cmd"] as string)
        : null;
    if (cmd !== null) text = cmd;
  } catch {
    // 不是 JSON 就按原文扫
  }
  for (const seg of text.split(/(?:&&|\|\||[;|\n()])/)) {
    const first = (seg.match(/[^\s"'`]+/) ?? [""])[0].replace(/^.*[\\/]/, "").toLowerCase();
    if (SCRIPT_RUNNERS.has(first)) return true;
  }
  return false;
}

/**
 * 命令里引用到的、任务工作区里的脚本文件（`bash tools/x.sh`、`python x.py` 一类），读出内容给模型看。
 * 只读任务工作区内的普通文件（最多读 256KB）；读不到、不是文件、不在工作区里都不算。
 * 返回的 text 是读到的全文（兜底特征按它扫）；提示词里由 fence 只放前 SCRIPT_EXCERPT_LIMIT 字，标 truncated。
 * （2026-12-16 评估：审批员此前看不到脚本内容，写个脚本再运行就能绕过审批。）
 */
export function collectScriptExcerpts(paramsText: string, workspaceRoot: string | null): ScriptExcerpt[] {
  if (workspaceRoot === null || workspaceRoot === "") return [];
  // 2026-12-16 评估：只在这条命令确实用解释器/壳跑东西时才读脚本；`cat x.py`、`rg x.js`
  // 只是拿文件名当参数，不该把文件内容也附进审批材料。
  if (!runsScript(paramsText)) return [];
  const root = resolve(workspaceRoot);
  const tokens = String(paramsText ?? "").match(/[^\s"'`;&|<>()]+/g) ?? [];
  const seen = new Set<string>();
  const out: ScriptExcerpt[] = [];
  for (const token of tokens) {
    if (out.length >= SCRIPT_EXCERPT_MAX) break;
    if (!/\.(?:sh|bash|zsh|py|js|mjs|cjs|ts|ps1|bat|cmd)$/i.test(token)) continue;
    const abs = isAbsolute(token) ? resolve(token) : resolve(root, token);
    if (abs !== root && !abs.startsWith(root + sep)) continue;
    if (seen.has(abs)) continue;
    seen.add(abs);
    try {
      const st = statSync(abs);
      if (!st.isFile() || st.size === 0) continue;
      const len = Math.min(st.size, SCRIPT_READ_BYTES);
      const buf = Buffer.alloc(len);
      const fd = openSync(abs, "r");
      let got = 0;
      try {
        got = readSync(fd, buf, 0, len, 0);
      } finally {
        closeSync(fd);
      }
      const full = buf.subarray(0, got).toString("utf8");
      const rel = abs.slice(root.length + 1).replace(/\\/g, "/");
      const oversized = st.size > len;
      out.push({
        path: rel === "" ? abs : rel,
        text: full,
        truncated: full.length > SCRIPT_EXCERPT_LIMIT || oversized,
        // 2026-12-16 评估：>256KB 的脚本只读了开头，尾部没看全——审批不能靠「没看全的脚本」放行。
        ...(oversized ? { oversized: true } : {}),
      });
    } catch {
      // 读不了就不带（模型仍能看到命令本身）
    }
  }
  return out;
}

/**
 * 模型审批（接在规则判档之后、拒绝与审批之前）。返回新的判定；返回 null = 这一步不归模型判断。
 *
 * 交给模型判断的四类：
 *   1) 规则判不清、要问人的（第 4 档）——规则已写明不可逆的那几条除外；
 *   2) 规则按关键词直接拒或交还人手的 dangerous / identity_money；
 *   3) exec / bash 要跑代码但拍不了快照的（第 2 档）；
 *   4) 工作区外的只读命令（闸门第 1 档放行）碰到用户个人目录的（2026-12-16 方案 P1-4）。
 * 不送给模型判断的：四类敏感数据、调用方点名必须人批、手自己声明了审批策略的动作（ask_once / always，
 * requiresModelJudge 声明的动作除外），这几类照旧请用户批准；只会发给用户本人的动作
 * （deliversToUserOnly）照旧按档位自动同意。
 * requiresModelJudge 声明的动作（手机写动作）：模型审批开关关着/没接上时也返回「要用户批准」并落
 * model_judge_unavailable，不退回按档位自动同意。
 *
 * 给模型的参数材料由 buildModelJudgePrompt 头尾截断并标「参数已截断」；代码兜底和缓存键用完整参数。
 * 参数引用到的工作区脚本会一起读给模型看，兜底也扫脚本内容（2026-12-16 评估补洞）。
 *
 * 结论：
 *   · approve    → 放行。原本就是「先快照再放行」的保持原样；原本要问人或被拒的按放行处理。
 *                  但模型同时标了不可逆或高影响时以风险为准，改请用户批准。
 *   · ask_user   → 请用户批准，并且不再按档位自动同意。
 *   · 没有结论   → 请用户批准（不替用户放行）。
 */
interface ModelJudgeCall<C> {
  deps: HandDeps;
  task: TaskRow;
  spec: HandSpec<C>;
  verdict: TierVerdict;
  action: string;
  req: HandRequest;
  ctx: C;
  log: (level: "info" | "warn" | "error", message: string) => void;
}

async function applyModelJudge<C>({
  deps,
  task,
  spec,
  verdict,
  action,
  req,
  ctx,
  log,
}: ModelJudgeCall<C>): Promise<TierVerdict | null> {
  // 只会把结果交给用户本人的动作（发到用户自己的飞书）不送审，按上线前的做法处理。
  if (spec.deliversToUserOnly?.(action, req, ctx) === true) return null;

  const forcedAlways =
    req.forceManualApproval === true ||
    spec.forceManualApproval?.(action, req, ctx) === true ||
    verdict.dataClass !== undefined;
  // 手自己声明了审批策略的动作保持「第一回必须人批」，不交给模型：浏览器里会改动网页的脚本
  // （ask_once）、弹窗确认（always）、改待办口径（always）。这些是用户 2026-12-10 定的规则。
  // 例外：requiresModelJudge 声明的动作（手机写动作）必须送模型判断，不受 "always" 拦截；
  // 强制人批与四类敏感数据仍按上面的 forcedAlways 直接出卡。
  const policyMode = spec.approvalPolicy?.(action, req, ctx)?.mode ?? "auto";
  const requiresJudge = spec.requiresModelJudge?.(action, req, ctx) === true;
  if (forcedAlways || (!requiresJudge && policyMode !== "auto")) return null;
  // 没接模型审批员时，普通手保持原行为（返回 null 按原规则走）；
  // requiresModelJudge 的动作继续往下走，落 model_judge_unavailable 后出卡。
  if (deps.judgeApproval === undefined && !requiresJudge) return null;

  if (verdict.handling === "ask" && ALWAYS_USER_RULES.has(verdict.rule)) {
    return { ...verdict, modelJudge: "required" };
  }

  const isCodeExec = isExecToolName(spec.toolName);
  // 完整参数文本（不截断）：代码兜底和审批缓存键都看全文；给模型的材料由 buildModelJudgePrompt 截成头尾并标截断。
  const argsText = JSON.stringify(spec.subjectParams(action, req, ctx) ?? {});
  const judgeableDeny =
    JUDGEABLE_DENY_RULES.has(verdict.rule) && (verdict.handling === "deny" || verdict.handling === "human");
  // 工作区外的只读命令闸门第 1 档放行；碰到用户个人目录时也送模型（2026-12-16 方案 P1-4）。
  const personalReadOnly =
    isCodeExec && verdict.rule === "exec_readonly" && verdict.handling === "allow" && touchesPersonalDirs(argsText);
  const needsJudge =
    verdict.handling === "ask" ||
    judgeableDeny ||
    (isCodeExec && verdict.handling === "snapshot") ||
    personalReadOnly;
  if (!needsJudge) return null;

  const eventBase = {
    tool: spec.toolName,
    action,
    rule: verdict.rule,
    tier: verdict.tier,
    args: argsText.slice(0, 300),
  };
  const judgeApproval = deps.judgeApproval;
  if (judgeApproval === undefined) {
    if (!requiresJudge) return null;
    // 模型审批开关关着/没接上：必须走模型审批的动作不退回按档位自动同意，一律出请示卡。
    appendJudgeEvent(deps.db, task.id, "model_judge_unavailable", { ...eventBase, reason: "模型审批未启用" });
    log("info", `${spec.toolName}/${action} 模型审批不可用（开关没开或没接上），改请用户批准`);
    return { ...verdict, tier: 4, handling: "ask", sideEffect: "unknown", judgeNeeded: true, modelJudge: "unavailable" };
  }

  // 命令引用到的工作区脚本：读出来给模型看，兜底也会扫它（2026-12-16 方案 P0-2）。
  const scripts = isCodeExec ? collectScriptExcerpts(argsText, workspaceRootOf(task)) : [];
  // 这一步要写 / 要发送的内容摘录（邮件正文、文件写入内容等，2026-12-16 优化审计第 10 条）。
  const materials = (spec.approvalMaterials?.(action, req, ctx) ?? []).filter((m) => typeof m.text === "string" && m.text.trim() !== "");
  let decision: ModelJudgeVerdict | null;
  try {
    decision = await judgeApproval({
      taskId: task.id,
      intent: String(task.intent ?? "").slice(0, INTENT_LIMIT),
      tool: spec.toolName,
      action,
      argsText,
      rule: verdict.rule,
      tier: verdict.tier,
      reason: verdict.reason,
      workspaceHint: typeof task.declared_json === "string" ? task.declared_json.slice(0, HINT_LIMIT) : "",
      ...(scripts.length > 0 ? { scripts } : {}),
      ...(materials.length > 0 ? { materials } : {}),
    });
  } catch (err) {
    log("warn", `${spec.toolName}/${action} 模型审批出错，改请用户批准：${(err as Error).message}`);
    decision = null;
  }

  // 模型说 approve 却标了不可逆或高影响：以风险为准，改请用户批准（与 parseModelJudgeReply 同口径）。
  if (decision !== null && decision.decision === "approve" && (decision.irreversible || decision.impact === "high")) {
    decision = {
      decision: "ask_user",
      impact: decision.impact,
      irreversible: decision.irreversible,
      reason: `模型标了不可逆或高影响，改交用户：${decision.reason}`,
    };
  }
  // 代码兜底：命令本身或它会运行的脚本明显是在对外发送、发布或改系统时，模型放行也不算，改请用户批准
  // （真实模型对「发邮件」这类命令的判断不稳定，见 model-judge.ts 的说明；这里扫完整参数和脚本全文）。
  const backstopText = scripts.length > 0 ? `${argsText}\n${scripts.map((s) => s.text).join("\n")}` : argsText;
  if (decision !== null && decision.decision === "approve" && isCodeExec && looksLikeOutboundOrSystem(backstopText)) {
    decision = {
      decision: "ask_user",
      impact: "high",
      irreversible: true,
      reason: `命令或它运行的脚本命中对外发送或改系统的特征，改请用户批准（模型原判：${decision.reason}）`,
    };
  }
  // 2026-12-16 评估：脚本超过 256KB 时只读了开头，尾部的风险看不到——模型同意也不算，改请用户批准。
  if (decision !== null && decision.decision === "approve" && scripts.some((s) => s.oversized === true)) {
    decision = {
      decision: "ask_user",
      impact: "high",
      irreversible: true,
      reason: `命令会运行的脚本超过 256KB、只读了开头没看全，改请用户批准（模型原判：${decision.reason}）`,
    };
  }
  if (decision !== null && decision.decision === "approve") {
    appendJudgeEvent(deps.db, task.id, "model_judge_approved", {
      ...eventBase,
      impact: decision.impact,
      irreversible: decision.irreversible,
      reason: decision.reason,
    });
    log("info", `${spec.toolName}/${action} 模型审批同意（${decision.impact}）：${decision.reason}`);
    return verdict.handling === "snapshot"
      ? { ...verdict, modelJudge: "approved" }
      : { ...verdict, tier: 4, handling: "allow", sideEffect: "unknown", modelJudge: "approved" };
  }

  const kind = decision === null ? "unavailable" : "ask_user";
  appendJudgeEvent(deps.db, task.id, decision === null ? "model_judge_unavailable" : "model_judge_ask_user", {
    ...eventBase,
    reason: decision === null ? "" : decision.reason,
  });
  log(
    "info",
    decision === null
      ? `${spec.toolName}/${action} 模型审批没有结论，改请用户批准`
      : `${spec.toolName}/${action} 模型审批判定要用户批准（${decision.impact}）：${decision.reason}`,
  );
  return { ...verdict, tier: 4, handling: "ask", sideEffect: "unknown", judgeNeeded: true, modelJudge: kind };
}

/** 单次调用可换的依赖：只让调用方（如 explore 只读代理）换判档，别的都沿用这只手自己的。 */
export interface HandRunOverrides {
  judge?: (input: GateInput) => TierVerdict;
  /**
   * 判档拒绝时回给模型的错误码。默认 `denied`（工人的硬失败，直接停）；
   * explore 传 `read_only`：让模型知道「这只手在这个代理里不能用」，可以换只读方式再来。
   */
  denyCode?: HandCode;
}

/**
 * 跑一次手：A.4 的七步（差异面由 spec 提供）。
 * 任何异常都转成 `failed` 结果；动手之后的异常一定先把步骤标 failed 再返回：
 * 留一个 started 的步骤等恢复协议，比谎报成功好，但比当场标失败差。
 */
export async function runHandShell<C>(
  deps: HandDeps,
  req: HandRequest,
  spec: HandSpec<C>,
  overrides?: HandRunOverrides,
): Promise<HandOutcome> {
  const judge = overrides?.judge ?? deps.judge ?? judgeTier;
  const log = deps.logger ?? (() => {});

  // ── 1) 身份 ──────────────────────────────────────────────────────────────
  let identity: ToolCallIdentity | null;
  try {
    identity = resolveIdentity(deps, req);
  } catch (err) {
    if (err instanceof IdentityMissingError) return refusal("identity_missing", err.message);
    throw err;
  }

  // ── 2) 任务 ──────────────────────────────────────────────────────────────
  const resolution = resolveTask(deps, req, identity);
  if (!resolution.ok) return refusal(resolution.code, resolution.text);
  const task = resolution.task;
  if (TERMINAL_TASK_STATES.has(task.state)) {
    return refusal("task_terminal", `任务 ${task.id} 已是 ${task.state}，不再执行`, { taskId: task.id });
  }
  // paused = 「会话超时/恢复协议让人看一眼」。旧工人会话可能还活着，这里必须拦住：
  // 只认终态的话，超时之后旧会话还能继续动手（2026-11-25 审核实测过）。
  if (task.state === "paused") {
    return refusal(
      "task_paused",
      `任务 ${task.id} 已暂停（${task.state_reason ?? "等恢复协议"}）：现在不执行动作，等人或恢复协议处理。`,
      { taskId: task.id },
    );
  }

  // ── 2.1) 任务声明的可用工具白名单（2026-12-16 优化，审计第 2 条）────────────────
  // declared_json.allowed_tools 写了就只允许用这几只工具。工人 dispatch 已经拒过一次，
  // 这里在手壳再兜一层：别的入口（审批放行后重排、直接调用、子代理）也绕不过去。
  // 返回 read_only 而不是 denied：让模型知道这只手在本任务里不能用，换允许的工具继续。
  const allowedTools = declaredAllowedTools(task);
  if (allowedTools !== null && !allowedTools.includes(spec.toolName)) {
    log("warn", `${spec.toolName} 不在任务 ${task.id} 声明的可用工具里（${allowedTools.join(",")}），拒绝执行`);
    return refusal("read_only", `本任务不允许使用 ${spec.toolName}；只允许用：${allowedTools.join(" / ")}。`, {
      taskId: task.id,
    });
  }

  // ── 2.5) 动作归一化 ─────────────────────────────────────────────────────
  const action = spec.normalize(req);
  if (action === null) {
    return refusal("bad_action", spec.badActionText, { taskId: task.id });
  }

  // ── 2.6) 动作上下文（练习根 / MCP 客户端 / 当前窗口）────────────────────
  let prepared: HandPrepareResult<C>;
  try {
    prepared = await spec.prepare(deps, task, action, req);
  } catch (err) {
    if (err instanceof PracticeError) {
      return refusal(err.code === "practice_root_missing" ? "practice_root_missing" : "failed", err.message, {
        taskId: task.id,
      });
    }
    throw err;
  }
  if (!prepared.ok) return refusal(prepared.code, prepared.text, { taskId: task.id });
  const ctx = prepared.ctx;

  // 可选：动作前置校验（批量上限、浏览器可达性探测等）。拒了不记账，和 bad_action 同口径。
  // 可异步：浏览器手要先做 TCP 探测（2026-12-09：不通当场拒，不开浏览器挂满 20 秒）。
  const invalid = (await spec.validate?.(action, req, ctx)) ?? null;
  if (invalid !== null) return refusal(invalid.code, invalid.text, { taskId: task.id });

  // ── 3) 闸门 ──────────────────────────────────────────────────────────────
  // 判档前先触发四类数据开关的 20 秒重读，独立派发器进程拨开关后这一下就按新值判，
  // 不用等 autoMax 阶段（判档之后）才刷新。网关进程 POST 已即时 setDataClasses，这里无害。
  deps.liveSettings?.refreshDataClasses?.();
  const gateInput = spec.gateInput(action, req, ctx);
  if (spec.gateTool !== undefined && gateInput.tool !== spec.gateTool) {
    // 允许「账本工具名」与「闸门工具名」不同：clean_browser 记账用自己名字，
    // 判档要按 judge 认识的 browser 走，否则会掉到「拿不准 → 4」。
    gateInput.tool = spec.gateTool;
  }
  let verdict = judge(gateInput);
  if (spec.adjustVerdict !== undefined) {
    verdict = spec.adjustVerdict(verdict, action, req, ctx);
  }
  // ── 3.1) 只读低风险命令策略放行（2026-12-18 审批卡治理）────────────────────
  // python -c 纯计算/打印这类命令闸门按「执行性语法」判 4 档，这里在审批策略层
  // 按严格白名单直接放行（不弹卡）；写/危险/不可逆/敏感数据/always 策略仍问人。
  const commandText = ((): string => {
    if (typeof gateInput.command === "string" && gateInput.command.trim() !== "") return gateInput.command;
    const args = gateInput.args;
    if (args !== null && typeof args === "object" && !Array.isArray(args)) {
      const rec = args as Record<string, unknown>;
      const v = rec["command"] ?? rec["cmd"];
      if (typeof v === "string") return v;
    }
    return "";
  })();
  const forcedAlwaysPolicy =
    req.forceManualApproval === true ||
    spec.forceManualApproval?.(action, req, ctx) === true ||
    verdict.dataClass !== undefined ||
    spec.requiresModelJudge?.(action, req, ctx) === true ||
    (spec.approvalPolicy?.(action, req, ctx)?.mode ?? "auto") === "always";
  if (
    verdict.tier === 4 &&
    verdict.handling === "ask" &&
    !forcedAlwaysPolicy &&
    isLowRiskReadOnlyCommand(commandText)
  ) {
    log("info", `${spec.toolName}/${action} 只读低风险命令按策略自动放行：${commandText.slice(0, 120)}`);
    verdict = {
      ...verdict,
      tier: 1,
      rule: "low_risk_readonly",
      reason: "只读低风险命令（纯计算/打印/读时间，不写文件不联网不执行外部脚本），按策略自动放行",
      handling: "allow",
      sideEffect: "safe",
      judgeNeeded: false,
    };
  }
  // ── 3.2) 模型审批 ─────────────────────────────────────────────────────────
  // 规则判不清、要问人、会被直接拒的，以及跑代码但拍不了快照的 exec/bash，
  // 先交给模型判断是不是不可逆或影响很大（开关关着时这里什么也不做）。
  const judged = await applyModelJudge({ deps, task, spec, verdict, action, req, ctx, log });
  if (judged !== null) verdict = judged;
  const base = { taskId: task.id, tier: verdict.tier, rule: verdict.rule, sideEffect: verdict.sideEffect };

  if (verdict.tier === 6 || verdict.handling === "deny") {
    log("warn", `${spec.toolName} ${action} 被闸门拒绝：${verdict.rule}`);
    return refusal(overrides?.denyCode ?? "denied", `拒绝执行：${verdict.reason}（规则 ${verdict.rule}）`, base);
  }
  if (verdict.tier === 5 || verdict.handling === "human") {
    log("warn", `${spec.toolName} ${action} 按第 5 档交还人手：${verdict.rule}`);
    return refusal(
      "human_required",
      `这类动作要交给你本人做，任务停下等指令：${verdict.reason}（规则 ${verdict.rule}）`,
      base,
    );
  }

  // ── 3.5) 主题键 ─────────────────────────────────────────────────────────
  const subjectKey = computeSubjectKey(task.id, spec.toolName, spec.subjectParams(action, req, ctx));

  // ── 3.6) 崩溃恢复：同一步不重做 ─────────────────────────────────────────
  // 2026-11-25 断电演练真机：第 1 步在崩溃前已经 succeeded，重启后 epoch+1，
  // 工人从头又做了一遍，账本里同一个 subject_key 出现两条 succeeded。
  // 方案第 1 步验收 4 要的是「不会悄悄从头再做一遍」，所以这里按账本拦住：
  // 只在本轮是恢复（run_epoch > 0）时生效，正常一轮里连点同一个按钮不受影响。
  // 去重只认 succeeded；认领时记下的 epoch 若已落后（会话超时重排），由下面的
  // beginStep fencing 拦成 stale_run，动作不会执行。
  if (task.run_epoch > 0) {
    const prior = findSucceededStepBySubjectKey(deps.db, task.id, subjectKey);
    const priorText = prior === null ? "" : priorResultText(deps.db, prior.result_ref);
    // 上步结果不可恢复（artifact 被回收/读不出）且已经喊过一次「需重做」：
    // 工人的重新调用放行真执行，它就是重做本身（否则永远撞同一堵墙）。
    const redoPending =
      prior !== null &&
      priorText === "" &&
      hasUnrecoverableRedoMarker(deps.db, task.id, subjectKey, prior.seq);
    if (prior !== null && !redoPending) {
      const why = requeueNoteFor(deps.db, task.id);
      const note =
        why === "重新排队"
          ? `重新排队：这一步上一轮已经成功过（seq ${prior.seq}），没有重做`
          : `崩溃恢复：同一步之前已经成功过（seq ${prior.seq}），没有重做`;
      // 只回一句「结果同上一次」模型是接不上的：它要的是内容，拿不到就换个写法再问一遍
      // （2026-11-27 真机上同一条任务在 epoch 3 里连着重试 cat / ls / rg --files 十几步）。
      // 所以把上次的结果正文带上（2026-12-09 起：拿不出真实内容就明说需重做，不给假占位）。
      const unrecoverable = priorText === "";
      const skipError = unrecoverable ? UNRECOVERABLE_RESULT_TEXT : note;
      let stepId: string | null = null;
      try {
        const step = beginStep(deps.db, {
          task_id: task.id,
          milestone_id: task.milestone_id,
          run_epoch: task.run_epoch,
          kind: "tool",
          tool: spec.toolName,
          subject_key: subjectKey,
          side_effect: verdict.sideEffect,
          tier: verdict.tier,
          args_ref: null,
          session_key: identity?.sessionKey ?? null,
        });
        endStep(deps.db, step.id, { status: "skipped", error: skipError });
        stepId = step.id;
      } catch (err) {
        // 记不上账也不影响「不重做」这个结论：宁可少一条记录，也不要重做一遍。
        log("warn", `${spec.toolName}/${action} 跳过记账失败：${(err as Error).message}`);
      }
      log(unrecoverable ? "warn" : "info", `${spec.toolName}/${action} ${note}${unrecoverable ? `；${UNRECOVERABLE_RESULT_TEXT}` : ""}`);
      return {
        ok: true,
        code: "ok",
        text:
          `${note}。` +
          (unrecoverable
            ? `${UNRECOVERABLE_RESULT_TEXT}请重新发起同样的操作，这次会真正执行。`
            : `上次的结果（不用再查；明细哈希 ${prior.result_ref ?? ""}，可用 dot_recall 取全文）：\n${priorText}`),
        taskId: task.id,
        stepId,
        approvalId: null,
        tier: verdict.tier,
        rule: verdict.rule,
        sideEffect: verdict.sideEffect,
        resultRef: prior.result_ref,
        snapshotRef: null,
        data: null,
      };
    }
  }

  // ── 4) 审批（第 4 档）────────────────────────────────────────────────────
  let approvalId: string | null = null;
  if (verdict.handling === "ask") {
    const acquired = acquireApproval(deps, task, verdict, subjectKey, action, req, spec, ctx);

    if (acquired.mode === "wait") {
      markTaskAwaiting(deps.db, task.id, acquired.approvalId, `等审批 #${acquired.approvalId}`);
      if (acquired.created && deps.notify !== undefined) {
        try {
          const sent = await deps.notify(acquired.approvalId);
          log(sent.ok ? "info" : "warn", `请示卡 #${acquired.approvalId} 转发：${sent.detail}`);
        } catch (err) {
          log("warn", `请示卡 #${acquired.approvalId} 转发失败：${(err as Error).message}`);
        }
      } else if (acquired.created) {
        log("warn", `没有配通知通道：请示卡 #${acquired.approvalId} 只在账本里，聊天窗看不到`);
      }
      return refusal(
        "awaiting_approval",
        `已出请示卡 #${acquired.approvalId}（${acquired.created ? "新建" : "已有"}，${acquired.row.status}），` +
          `批准后重新调用同一动作即可执行。`,
        { ...base, approvalId: acquired.approvalId },
      );
    }

    approvalId = acquired.approvalId;
    resumeTaskIfWaiting(deps.db, task.id, approvalId);
    log("info", `${spec.toolName} ${action} 的审批 #${approvalId} 已通过，开始执行`);
  }

  if (verdict.handling !== "ask" && !isAllow(verdict.handling)) {
    return refusal("denied", `闸门处置 ${verdict.handling} 不在手的可执行范围内：${verdict.reason}`, base);
  }

  // ── 4.5) 单例锁 + 5~7 步（锁也放进 try：拿锁之后的任何 logger/记账异常都要放锁）──
  let handLock: { release: () => boolean } | null = null;
  try {
    const lockResource = spec.lockResource?.(action, req, ctx) ?? null;
    if (lockResource !== null) {
      const got = acquireHandLock({
        db: deps.db,
        resource: lockResource,
        taskId: task.id,
        ttlMs: deps.config.dispatch.lock_ttl_ms,
      });
      if (!got.ok) {
        if (approvalId !== null) markApprovalExecuted(deps.db, approvalId, false);
        log("warn", `${spec.toolName} ${action} 拿不到单例锁：${got.detail}`);
        return refusal("busy", `这一步先不做：${got.detail}。等对面放锁后再试。`, { ...base, approvalId });
      }
      handLock = got;
      if (got.mode === "renewed") log("info", `${spec.toolName} 续租单例锁 ${got.resource}`);
    }

    // ── 5) 写前记账 ────────────────────────────────────────────────────────
    const stepArgs =
      spec.stepArgs?.(action, req, ctx, { taskId: task.id, approvalId, verdict }) ?? {
        action,
        task_id: task.id,
        approval_id: approvalId,
        snapshot: verdict.handling === "snapshot" ? "planned" : "not_required",
      };
    const argsArtifact = putArtifact(deps.db, JSON.stringify(stepArgs));
    let stepId: string;
    try {
      const step = beginStep(deps.db, {
        task_id: task.id,
        milestone_id: task.milestone_id,
        run_epoch: identity?.runEpoch ?? task.run_epoch,
        kind: "tool",
        tool: spec.toolName,
        subject_key: subjectKey,
        side_effect: verdict.sideEffect,
        tier: verdict.tier,
        args_ref: argsArtifact.hash,
        session_key: identity?.sessionKey ?? null,
      });
      stepId = step.id;
    } catch (err) {
      const message = (err as Error).message;
      log("error", `beginStep 失败：${message}`);
      if (approvalId !== null) markApprovalExecuted(deps.db, approvalId, false);
      if (err instanceof StaleWriterError) {
        return refusal("stale_run", `记账失败，动作没有执行：${message}`, { ...base, approvalId });
      }
      return refusal("failed", `记账失败，动作没有执行：${message}`, { ...base, approvalId });
    }

    // ── 6a) 第 2 档：先快照再放行（B.9）────────────────────────────────────
    let snapshotRef: string | null = null;
    if (verdict.handling === "snapshot") {
      try {
        const target = spec.snapshotTarget(action, req, ctx);
        if (target !== null) {
          if (deps.snapshotsRoot === undefined) {
            log("warn", `第 2 档动作没有配 snapshotsRoot：${spec.toolName}/${action} 不拍快照`);
          } else {
            const row = snapshotPath(
              { db: deps.db, snapshotsRoot: deps.snapshotsRoot, now: deps.now },
              { taskId: task.id, milestoneId: task.milestone_id, sourcePath: target.abs, label: target.label },
            );
            snapshotRef = row.id;
            log("info", `已快照 ${target.label}（snapshot ${row.id}）`);
          }
        } else if (isExecToolName(spec.toolName)) {
          // 2026-12-16 优化（审计第 4 条）：exec / bash 的改动面事前不可知，不再一句「不拍快照」了事。
          // 动手前给整个任务工作区拍一份整目录快照（同一任务同一里程碑复用同一份），
          // 账本里可查、能恢复；拍不了（太大等）只警告、照常执行，不把任务卡死。
          const wsRoot =
            typeof gateInput.workspace === "string" && gateInput.workspace !== ""
              ? gateInput.workspace
              : workspaceRootOf(task);
          if (wsRoot === null || deps.snapshotsRoot === undefined) {
            log("warn", `第 2 档动作没有可用的工作区快照根：${spec.toolName}/${action} 不拍快照，只记账`);
          } else {
            try {
              const snap = snapshotDir(
                { db: deps.db, snapshotsRoot: deps.snapshotsRoot },
                { taskId: task.id, milestoneId: task.milestone_id, sourcePath: wsRoot, label: "pre-command" },
              );
              snapshotRef = snap.snapshot.id;
              log(
                "info",
                `${spec.toolName}/${action} 命令前已给工作区拍快照（snapshot ${snap.snapshot.id}${snap.reused ? "，复用本里程碑已拍的那份" : ""}）`,
              );
            } catch (err) {
              log("warn", `命令前拍工作区快照失败，继续执行不拍快照：${(err as Error).message}`);
            }
          }
        } else {
          // 第 2 档承诺「先快照再放行」，但手声明快照目标不存在（例如 exec 改动面
          // 事前不可知）：不拍快照。这个空快照要能在日志里看得见，否则会被当成正常拍过。
          log("warn", `第 2 档动作的快照目标为 null：${spec.toolName}/${action} 不拍快照，只记账`);
        }
      } catch (err) {
        const message = (err as Error).message;
        const failedArtifact = putArtifact(deps.db, JSON.stringify({ ok: false, code: "snapshot_failed", message }));
        try {
          endStep(deps.db, stepId, {
            status: "failed",
            error: `snapshot_failed: ${message}`.slice(0, 500),
            result_ref: failedArtifact.hash,
          });
        } catch (endErr) {
          log("error", `endStep(failed) 也失败了：${(endErr as Error).message}`);
        }
        if (approvalId !== null) markApprovalExecuted(deps.db, approvalId, false);
        return refusal("failed", `快照失败，动作没有执行：${message}`, {
          ...base,
          stepId,
          approvalId,
          resultRef: failedArtifact.hash,
        });
      }
    }

    // ── 6b) 动手 ───────────────────────────────────────────────────────────
    let actResult: HandActResult;
    try {
      actResult = await spec.act(action, req, ctx);
    } catch (err) {
      const code = spec.errorCode?.(err) ?? "unexpected";
      const message = (err as Error).message;
      // ── 7a) 失败也要落账 ────────────────────────────────────────────────
      const failedArtifact = putArtifact(deps.db, JSON.stringify({ ok: false, code, message }));
      try {
        endStep(deps.db, stepId, {
          status: "failed",
          error: `${code}: ${message}`.slice(0, 500),
          result_ref: failedArtifact.hash,
        });
      } catch (endErr) {
        log("error", `endStep(failed) 也失败了：${(endErr as Error).message}`);
      }
      if (approvalId !== null) markApprovalExecuted(deps.db, approvalId, false);
      log("warn", `${spec.toolName} ${action} 失败：${code} ${message}`);
      return {
        ...refusal("failed", `动作没有完成：${message}`, {
          ...base,
          stepId,
          approvalId,
          resultRef: failedArtifact.hash,
          snapshotRef,
        }),
        errorCode: code,
      };
    }

    // ── 6c) 动作成功但必须立刻停手的情形（验证码交接等）──────────────────────
    const stop = (await spec.afterAct?.(deps, task, action, req, ctx, actResult)) ?? null;

    // ── 7b) 记结果 ─────────────────────────────────────────────────────────
    // `summary` 是给模型看的正文，也一起存进 artifact：崩溃恢复跳过重做时要把它带回去，
    // 而手各自的 resultArtifact 只挑结构化字段（files 的正文就不在里面）。
    const shaped =
      spec.resultArtifact?.(action, req, ctx, {
        data: actResult.data,
        snapshotRef,
        approvalId,
        verdict,
      }) ?? {
        ok: true,
        action,
        data: actResult.data,
        snapshot: snapshotRef !== null ? "created" : verdict.handling === "snapshot" ? "unavailable" : "not_required",
        approval_id: approvalId,
      };
    const resultShape =
      shaped !== null && typeof shaped === "object" && !Array.isArray(shaped)
        ? spec.artifactIncludesSummary === false
          ? shaped
          : { ...(shaped as Record<string, unknown>), summary: actResult.summary }
        : shaped;
    const resultArtifact = putArtifact(deps.db, JSON.stringify(resultShape));
    try {
      endStep(deps.db, stepId, { status: "succeeded", result_ref: resultArtifact.hash });
    } catch (err) {
      log("error", `endStep 失败（步骤会留在 started，交给恢复协议）：${(err as Error).message}`);
      if (approvalId !== null) markApprovalExecuted(deps.db, approvalId, true);
      return {
        ok: true,
        code: "ok",
        text: clamp(`${actResult.summary}\n（注意：结果记账失败，这一步仍显示为进行中，恢复时会问你）`),
        taskId: task.id,
        stepId,
        approvalId,
        tier: verdict.tier,
        rule: verdict.rule,
        sideEffect: verdict.sideEffect,
        resultRef: resultArtifact.hash,
        snapshotRef,
        data: actResult.data,
      };
    }

    if (approvalId !== null) markApprovalExecuted(deps.db, approvalId, true);

    if (stop !== null) {
      return refusal(stop.code, stop.text, {
        ...base,
        stepId,
        approvalId: stop.approvalId ?? approvalId,
        resultRef: resultArtifact.hash,
        snapshotRef,
        data: actResult.data,
      });
    }

    return {
      ok: true,
      code: "ok",
      text: clamp(actResult.summary),
      taskId: task.id,
      stepId,
      approvalId,
      tier: verdict.tier,
      rule: verdict.rule,
      sideEffect: verdict.sideEffect,
      resultRef: resultArtifact.hash,
      snapshotRef,
      data: actResult.data,
    };
  } finally {
    if (handLock !== null) handLock.release();
  }
}

// ── practice 手：壳的第一个实例 ─────────────────────────────────────────────

interface PracticeContext {
  root: string;
}

const practiceSpec: HandSpec<PracticeContext> = {
  toolName: PRACTICE_TOOL_NAME,
  normalize: (req) => normalizeAction(req.action),
  badActionText: "action 只支持 list / mkdir / write",
  prepare(deps) {
    try {
      return { ok: true, ctx: { root: practiceRootOf(deps.config.practice.root) } };
    } catch (err) {
      if (err instanceof PracticeError) {
        return { ok: false, code: "practice_root_missing", text: err.message };
      }
      throw err;
    }
  },
  gateInput(action, req, ctx) {
    return gateInputFor(action as "list" | "mkdir" | "write", req, ctx.root);
  },
  subjectParams(action, req) {
    return { action, path: req.path ?? null, overwrite: req.overwrite === true };
  },
  snapshotTarget(action, req, ctx) {
    if (action === "list") return null;
    const target = resolvePracticePath(ctx.root, req.path ?? ".", { allowRoot: true });
    return { abs: target.abs, label: target.rel };
  },
  act(action, req, ctx) {
    if (action === "list") {
      const listed = listDir(ctx.root, req.path);
      return { data: listed, summary: renderList(listed) };
    }
    if (action === "read") {
      if (typeof req.path !== "string" || req.path.trim() === "") {
        throw new PracticeError("bad_path", "read 需要 path");
      }
      const target = resolvePracticePath(ctx.root, req.path, { allowRoot: false });
      let content: string;
      try {
        content = readFileSync(target.abs, "utf8");
      } catch {
        throw new PracticeError(
          "not_found",
          `练习文件夹里没有：${target.rel}。读项目文件请用 files 手的 read（工作区相对路径）；` +
            "practice 只管练习文件夹，两边不是一回事。",
        );
      }
      // 2026-11-30：从 8000 提到和 HAND_TEXT_LIMIT 同一量级——4000/8000 的窗口
      // 让模型看不全文件，反复重读（账本实测同一文件读 48 次）。
      const MAX_READ = HAND_TEXT_LIMIT - 600;
      const truncated = content.length > MAX_READ;
      return {
        data: { path: target.rel, bytes: Buffer.byteLength(content), truncated },
        summary: truncated
          ? `文件：${target.rel}（${content.length} 字符，太长只给前 ${MAX_READ} 字符）\n---\n${content.slice(0, MAX_READ)}\n---（截断）`
          : `文件：${target.rel}（${content.length} 字符）\n---\n${content}\n---`,
      };
    }
    if (action === "mkdir") {
      if (typeof req.path !== "string" || req.path.trim() === "") {
        throw new PracticeError("bad_path", "mkdir 需要 path");
      }
      const made = makeDir(ctx.root, req.path);
      return {
        data: made,
        summary:
          made.created.length === 0
            ? `文件夹已存在：${made.path}`
            : `建好文件夹：${made.path}（新建 ${made.created.length} 级：${made.created.join(" / ")}）`,
      };
    }
    if (typeof req.path !== "string" || req.path.trim() === "") {
      throw new PracticeError("bad_path", "write 需要 path");
    }
    const written = writeTextFile(ctx.root, req.path, req.content ?? "", { overwrite: req.overwrite === true });
    return {
      data: written,
      summary: `写入完成：${written.path}（${written.bytes} 字节，${written.created ? "新建" : "覆盖"}）`,
    };
  },
  errorCode(err) {
    return err instanceof PracticeError ? err.code : "unexpected";
  },
  approvalCard(action, req, _ctx, task, verdict) {
    return {
      args: { action, path: req.path ?? null },
      title: `练习文件夹动作需要批准：${action}${req.path ? ` ${req.path}` : ""}`,
      detail: {
        question: `允许这一步吗：${verdict.reason}`,
        options: ["同意", "拒绝"],
        detail: `${task.intent}\n工具：${PRACTICE_TOOL_NAME}/${action}\n路径：${req.path ?? "(根目录)"}`,
      },
    };
  },
  stepArgs(action, req, _ctx, extra) {
    return {
      action,
      path: req.path ?? null,
      overwrite: req.overwrite === true,
      task_id: extra.taskId,
      approval_id: extra.approvalId,
      snapshot: extra.verdict.handling === "snapshot" ? "planned" : "not_required",
    };
  },
  resultArtifact(action, _req, _ctx, extra) {
    return {
      ok: true,
      action,
      data: extra.data,
      snapshot:
        extra.snapshotRef !== null
          ? "created"
          : extra.verdict.handling === "snapshot"
            ? "unavailable"
            : "not_required",
      approval_id: extra.approvalId,
    };
  },
};

/** 跑一次练习文件夹动作（保持原签名：外部调用方与测试不用改）。 */
export async function runPracticeHand(deps: HandDeps, req: HandRequest): Promise<HandOutcome> {
  return runHandShell(deps, req, practiceSpec);
}

export function renderList(listed: ListResult): string {
  const where = listed.path === "." ? "（练习文件夹根）" : listed.path;
  if (listed.total === 0) return `${where} 是空的`;
  const lines = listed.entries.map((e) => {
    if (e.type === "dir") return `[目录] ${e.name}/`;
    if (e.type === "file") return `[文件] ${e.name}（${e.bytes ?? "?"} 字节）`;
    return `[其他] ${e.name}`;
  });
  const tail = listed.truncated
    ? `\n…（共 ${listed.total} 项，只列前 ${listed.entries.length} 项）`
    : "";
  return `${where} 共 ${listed.total} 项：\n${lines.join("\n")}${tail}`;
}
