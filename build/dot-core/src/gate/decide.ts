/**
 * src/gate/decide.ts —— 审批深模块的唯一入口（新人接手认知成本 第 4 步 4a）。
 *
 * 把四张安全表收进 gate/：
 *   ① 档位判定：verdict 缺省时调 judgeTier（judge.ts / policy.ts）；
 *   ② 是否自动同意：approvalPolicy 的 auto/ask_once/always、规则 3 同类免审、
 *      自动同意上限（max 4）与 modelJudge/dataClass/forceManualApproval 的压制；
 *   ③ 出卡内容：默认请示卡或调用方给的卡（入口只负责渲染，不重新拼语义）；
 *   ④ 审批落账：createApproval / decideApproval / markExecuting / sweepExpired。
 *
 * 行为口径与 hands/hand.ts 的 acquireApproval 一致（4b 再把调用方迁到这里）。
 * 对外只暴露 gateDecide（gate/index.ts 导出）和它的一对窄类型。
 */

import { computeSubjectKey, type ApprovalRow, type LedgerDb } from "../ledger/index.ts";
import {
  appendApprovalEvent,
  createApproval,
  decideApproval,
  findAskOnce,
  findOpenApproval,
  markApprovalExecuting,
  readApproval,
  sweepExpired,
} from "./approval.ts";
import { judgeTier } from "./judge.ts";
import type { GateInput, TierVerdict } from "./types.ts";

/** 审批策略（HandSpec.approvalPolicy 的结果）。 */
export interface GateApprovalPolicy {
  mode: "auto" | "ask_once" | "always";
  /** 规则 3 的同类键；缺省 = 动作键（pendingActionKey 或 action）。 */
  onceKey?: string;
}

/** 请示卡内容（gate 负责语义，入口只渲染）。 */
export interface GateApprovalCard {
  args: unknown;
  title: string;
  detail: unknown;
}

export interface GateDecideRequest {
  db: LedgerDb;
  taskId: string;
  /** 任务意图（默认出卡文案用）。 */
  intent?: string;
  tool: string;
  action: string;
  /** 判档结果（手 adjustVerdict 之后）；不给时用 gateInput 调 judgeTier。 */
  verdict?: TierVerdict;
  gateInput?: GateInput;
  /** 主体键；不给时按 taskId+tool+args 算（与 verifyIdempotent 同口径）。 */
  subjectKey?: string;
  args?: unknown;
  /** 出卡内容（spec.approvalCard 的结果）；不给用默认卡。 */
  card?: GateApprovalCard | null;
  /** 审批策略（spec.approvalPolicy 的结果）。 */
  policy?: GateApprovalPolicy | null;
  /** spec.pendingActionKey 的结果；缺省用 action。 */
  pendingActionKey?: string;
  /** req.forceManualApproval 或 spec.forceManualApproval 的结果。 */
  forceManualApproval?: boolean;
  /** spec.requiresModelJudge 的结果。 */
  requiresModelJudge?: boolean;
  /** 自动同意上限（approvals.auto_approve_max_tier 或 liveSettings 的值）。 */
  autoApproveMaxTier?: number;
  /** 审批单 TTL（毫秒）；缺省 24 小时（账本默认）。 */
  ttlMs?: number;
  now?: Date;
  log?: (level: "info" | "warn" | "error", message: string) => void;
}

export type GateApprovalOutcome = "approved" | "ask_user" | "exempt" | "denied" | "human";

export interface GateDecideResult {
  outcome: GateApprovalOutcome;
  /** 账本里的审批单；没走审批单（免审/拒绝/交人）为 null。 */
  approval: ApprovalRow | null;
  approvalId: string | null;
  /** 本次新建的请示卡内容；没出卡为 null。 */
  card: GateApprovalCard | null;
  /** 本次新建了审批单。 */
  created: boolean;
  /** 复用了已有审批单（同主体键重复、同类 pending、规则 3 同类免审等）。 */
  reused: boolean;
  /** 本次按档位自动同意（decided_by=system）。 */
  autoApproved: boolean;
  /** 本次决策有没有写账（建单 / 自动同意 / 标 executing / 同类免审事件）。 */
  recorded: boolean;
  subjectKey: string;
}

type PolicyMode = GateApprovalPolicy["mode"];

function resultOf(
  subjectKey: string,
  patch: Partial<GateDecideResult> & { outcome: GateApprovalOutcome },
): GateDecideResult {
  return {
    outcome: patch.outcome,
    approval: patch.approval ?? null,
    approvalId: patch.approvalId ?? patch.approval?.id ?? null,
    card: patch.card ?? null,
    created: patch.created ?? false,
    reused: patch.reused ?? false,
    autoApproved: patch.autoApproved ?? false,
    recorded: patch.recorded ?? false,
    subjectKey,
  };
}

function resolveVerdict(req: GateDecideRequest): TierVerdict {
  if (req.verdict !== undefined) return req.verdict;
  if (req.gateInput !== undefined) return judgeTier(req.gateInput);
  throw new TypeError("gateDecide 需要 verdict 或 gateInput");
}

/** 非 ask 档位不建审批单：allow/snapshot 直接免审，deny/human 原样带回。 */
function decideNonAsk(verdict: TierVerdict, subjectKey: string): GateDecideResult | null {
  if (verdict.handling === "deny") return resultOf(subjectKey, { outcome: "denied" });
  if (verdict.handling === "human") return resultOf(subjectKey, { outcome: "human" });
  if (verdict.handling === "allow" || verdict.handling === "snapshot") {
    return resultOf(subjectKey, { outcome: "exempt" });
  }
  return null;
}

/** 强制每次人批的来源（与 hand.ts 的 forcedAlways 同口径）。 */
function policyModeOf(req: GateDecideRequest, verdict: TierVerdict): PolicyMode {
  if (
    req.forceManualApproval === true ||
    verdict.dataClass !== undefined ||
    req.requiresModelJudge === true
  ) {
    return "always";
  }
  return req.policy?.mode ?? "auto";
}

function onceKeyOf(req: GateDecideRequest, policy: GateApprovalPolicy | null): string {
  const actionKey = req.pendingActionKey ?? req.action;
  return `${req.tool}#${policy?.onceKey ?? actionKey}`;
}

function defaultCardOf(req: GateDecideRequest, verdict: TierVerdict): GateApprovalCard {
  return {
    args: { action: req.action },
    title: `${req.tool} 动作需要批准：${req.action}`,
    detail: {
      question: `允许这一步吗：${verdict.reason}`,
      options: ["同意", "拒绝"],
      detail: `${req.intent ?? ""}\n工具：${req.tool}/${req.action}`,
    },
  };
}

/** 同主体键已有活动单：approved 抢占放行，其余（pending/executing）等人。 */
function decideOpen(req: GateDecideRequest, existing: ApprovalRow, subjectKey: string): GateDecideResult {
  if (existing.status === "approved") {
    if (markApprovalExecuting(req.db, existing.id)) {
      const after = readApproval(req.db, existing.id) ?? existing;
      return resultOf(subjectKey, {
        outcome: "approved",
        approval: after,
        reused: true,
        recorded: true,
      });
    }
    const after = readApproval(req.db, existing.id) ?? existing;
    return resultOf(subjectKey, { outcome: "ask_user", approval: after, reused: true });
  }
  return resultOf(subjectKey, { outcome: "ask_user", approval: existing, reused: true });
}

/** 规则 3：同任务同类只问一次（只在手声明了 approvalPolicy 且非 always 时启用）。 */
function tryAskOnce(
  req: GateDecideRequest,
  policy: GateApprovalPolicy | null,
  mode: PolicyMode,
  onceKey: string,
  subjectKey: string,
): GateDecideResult | null {
  if (policy === null || mode === "always") return null;
  const seen = findAskOnce(req.db, req.taskId, onceKey);
  if (seen === null) return null;
  if (seen.status === "pending") {
    return resultOf(subjectKey, { outcome: "ask_user", approval: seen, reused: true });
  }
  if (seen.status === "approved" && !markApprovalExecuting(req.db, seen.id)) {
    const after = readApproval(req.db, seen.id) ?? seen;
    return resultOf(subjectKey, { outcome: "ask_user", approval: after, reused: true });
  }
  appendApprovalEvent(req.db, req.taskId, "approval_ask_once_reused", {
    approval_id: seen.id,
    tool: req.tool,
    action: req.action,
    once_key: onceKey,
  });
  req.log?.("info", `${req.tool}/${req.action} 同任务同类免卡（规则 3）：#${seen.id} 已批过，直接放行`);
  const after = readApproval(req.db, seen.id) ?? seen;
  return resultOf(subjectKey, {
    outcome: "exempt",
    approval: after,
    reused: true,
    recorded: true,
  });
}

function autoMaxOf(req: GateDecideRequest, verdict: TierVerdict, mode: PolicyMode): number {
  const modelSaysAsk = verdict.modelJudge !== undefined && verdict.modelJudge !== "approved";
  if (mode !== "auto" || modelSaysAsk) return 0;
  return Math.min(4, Math.max(0, req.autoApproveMaxTier ?? 0));
}

/** 按档位自动同意（config.approvals.auto_approve_max_tier）；成功返回 approved。 */
function tryAutoApprove(
  req: GateDecideRequest,
  verdict: TierVerdict,
  autoMax: number,
  row: ApprovalRow,
  subjectKey: string,
  card: GateApprovalCard | null,
  created: boolean,
  reused: boolean,
): GateDecideResult | null {
  if (autoMax <= 0 || row.status !== "pending" || verdict.tier > autoMax) return null;
  try {
    decideApproval(req.db, row.id, {
      decision: "approved",
      decidedBy: "system",
      note: `自动同意（${verdict.tier} 档 ≤ 上限 ${autoMax}）`,
    });
    appendApprovalEvent(req.db, req.taskId, "approval_auto_approved", {
      approval_id: row.id,
      tier: verdict.tier,
      tool: req.tool,
      action: req.action,
      max_tier: autoMax,
    });
    req.log?.("info", `自动同意 ${req.tool}/${req.action}（${verdict.tier} 档 ≤ 上限 ${autoMax}）`);
    const afterAuto = readApproval(req.db, row.id) ?? row;
    if (afterAuto.status === "approved" && markApprovalExecuting(req.db, afterAuto.id)) {
      const after = readApproval(req.db, afterAuto.id) ?? afterAuto;
      return resultOf(subjectKey, {
        outcome: "approved",
        approval: after,
        card,
        created,
        reused,
        autoApproved: true,
        recorded: true,
      });
    }
  } catch (err) {
    // 自动同意失败不是致命错误：退回「等人点」，别把这一步直接判死。
    req.log?.("warn", `自动同意失败，改回等人点：${(err as Error).message}`);
  }
  return null;
}

interface CreatedApproval {
  row: ApprovalRow;
  card: GateApprovalCard | null;
  created: boolean;
  reused: boolean;
}

function createForRequest(
  req: GateDecideRequest,
  verdict: TierVerdict,
  card: GateApprovalCard,
  onceKey: string,
  mode: PolicyMode,
  subjectKey: string,
): CreatedApproval {
  const made = createApproval(req.db, {
    taskId: req.taskId,
    tool: req.tool,
    args: card.args,
    tier: verdict.tier,
    title: card.title,
    detail: card.detail,
    ttlMs: req.ttlMs,
    now: req.now,
    subjectKey,
    ...(mode !== "always" ? { askOnceKey: onceKey } : {}),
  });
  const row = readApproval(req.db, made.approval.id) ?? made.approval;
  const fresh = !made.reused;
  return { row, card: fresh ? card : null, created: fresh, reused: made.reused };
}

/**
 * 审批决策唯一入口：档位 → 是否自动同意/免审 → 出卡 + 落账。
 * 返回 outcome=approved/exempt 时可继续执行；ask_user 时停下等人。
 */
export function gateDecide(req: GateDecideRequest): GateDecideResult {
  const verdict = resolveVerdict(req);
  const subjectKey = req.subjectKey ?? computeSubjectKey(req.taskId, req.tool, req.args ?? null);

  const early = decideNonAsk(verdict, subjectKey);
  if (early !== null) return early;

  // TTL 到期：超时的 pending 先结 expired，同一动作随后可重新出卡。
  sweepExpired(req.db, req.now ?? new Date());

  const existing = findOpenApproval(req.db, subjectKey);
  if (existing !== null) return decideOpen(req, existing, subjectKey);

  const policy = req.policy ?? null;
  const mode = policyModeOf(req, verdict);
  const onceKey = onceKeyOf(req, policy);
  const reused = tryAskOnce(req, policy, mode, onceKey, subjectKey);
  if (reused !== null) return reused;

  const built = createForRequest(
    req,
    verdict,
    req.card ?? defaultCardOf(req, verdict),
    onceKey,
    mode,
    subjectKey,
  );
  const autoMax = autoMaxOf(req, verdict, mode);
  const auto = tryAutoApprove(
    req,
    verdict,
    autoMax,
    built.row,
    subjectKey,
    built.card,
    built.created,
    built.reused,
  );
  if (auto !== null) return auto;

  if (built.row.status === "approved" && markApprovalExecuting(req.db, built.row.id)) {
    const after = readApproval(req.db, built.row.id) ?? built.row;
    return resultOf(subjectKey, {
      outcome: "approved",
      approval: after,
      card: built.card,
      created: built.created,
      reused: built.reused,
      recorded: true,
    });
  }
  return resultOf(subjectKey, {
    outcome: "ask_user",
    approval: built.row,
    card: built.card,
    created: built.created,
    reused: built.reused,
    recorded: built.created,
  });
}
