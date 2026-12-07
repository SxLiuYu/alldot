/**
 * src/agenda/coordinator.ts —— 主动值班协调器（第 1 期阶段 D）。
 *
 * 职责：从来源事件提取一次完整事项数组，按 stable matterKey 建多条提案，
 * 单任务每次只推进一条未终结提案；审批后继续下一条，全部终结才 done。
 * 不自己实现审批，不直接调飞书 API，不让模型重新决定时间。
 *
 * 阶段 B：提取完成/提案生成/出审批/建日程成功/拒绝各自写 source、proposal 状态；
 * 保存 proposal artifact 与业务行在同一事务，matter_key 由稳定内容 hash 生成，
 * 时间修改复用同一条提案并递增 version。阶段 C：双标记 + 分页查重前置到
 * create 前；执行中/结果未知的提案先恢复查重，命中补记，未命中转人工。
 * 阶段 D：取消 matter_index/child task，完整 Matter[] 从 extraction_hash 缓存读取；
 * 旧 matter_index 字段只读兼容但忽略其选索引行为。预算原子预留、usage 增强和
 * 数据保留仍留阶段 E。
 */

import { createHash } from "node:crypto";
import {
  appendEvent,
  deleteArtifacts,
  getArtifact,
  getTask,
  inTransaction,
  listApprovals,
  putArtifact,
  queryEvents,
  recordSpend,
  requeueTask,
  scanEventsDesc,
  type LedgerDb,
} from "../ledger/index.ts";
import type { AgendaHandlerContext, AgendaHandlerResult, AgendaTaskState } from "../dispatch/types.ts";
import { SourceEventStore } from "../proactive/source-event-store.ts";
import { AgendaStore, type AgendaExecutionState, type AgendaProposalRow } from "./store.ts";
import {
  budgetDay,
  clearExtractionRetry,
  isRetryDue,
  recordExtractionFailure,
  reserveExtraction,
  retryStateOf,
  retryWaitMs,
} from "./budget.ts";
import { RECYCLED_BODY_REASON, type RetentionSettings } from "./retention.ts";
import { extractMatter, type ExtractResult, type Matter } from "./matter-extractor.ts";
import { plan, type PlannerConfig, type PlannerDeps, type ScheduleProposal } from "./planner.ts";
import { listBusy, type FeishuHandLike, type FeishuRunResult } from "./feishu-calendar.ts";
import {
  createDescription,
  eventIdOf,
  fetchEventsForDedupe,
  findExistingEventByMarks,
  sourceOnlyHint,
  type DedupeFetchResult,
  type CalendarEventLike,
} from "./dedupe.ts";
import type { ModelComplete } from "../dispatch/local-worker.ts";

export const AGENT_EVENT_TYPES = {
  extracted: "matter_extracted",
  proposed: "agenda_proposed",
  created: "agenda_created",
  dismissed: "agenda_dismissed",
} as const;

export interface AgendaDeclared {
  kind?: string;
  source_event_id?: string;
  proposal_id?: string;
  /**
   * 旧版多事项索引字段。阶段 D 只读兼容：解析时保留在类型里，但选提案完全
   * 按 proposal 状态和创建顺序，不再用它选索引、更不建 child task。
   */
  matter_index?: number;
  /** 明确重试创建的版本；只给 retry_create 的既定动作使用。 */
  retry_version?: number;
  /** 明确重试创建时，旧提案 id；旧记录只读保留。 */
  previous_proposal_id?: string;
}

export interface CoordinatorDeps {
  db: LedgerDb;
  config: PlannerConfig;
  complete: ModelComplete;
  feishu?: FeishuHandLike;
  now?: () => number;
  /** 阶段 E：保留策略；不给时用配置缺省（0 之外的默认天数）。 */
  retention?: RetentionSettings;
}

export interface RunResult {
  ok: boolean;
  proposal: ScheduleProposal;
  /** 给工人执行的确定动作；action!=create 时为 null。 */
  toolCall: { action: "create"; params: Record<string, unknown> } | null;
  reason?: string;
  /** 阶段 D：副作用或人工状态未确认时必须暂停，不能当普通确认事项 dismissed。 */
  pauseForReview?: boolean;
  /** 阶段 D：本轮已推动到某个提案的终结态，任务应回 queued 继续下一条，而不是 done。 */
  continueTask?: boolean;
}

export interface ProposalPlanResult {
  proposal: ScheduleProposal;
  matter: Matter | null;
  injectionHits: string[];
  /** 新提案已经落行业务行，调用方需要把 declared.proposal_id 指向它。 */
  created?: boolean;
}

interface CurrentProposal {
  row: AgendaProposalRow;
  plan: ScheduleProposal;
}

/** 阶段 E：来源正文/提案 artifact 被回收时，明确标记，绝不返回空正文当正常。 */
export function bodyIsRecycled(db: LedgerDb, sourceId: string): boolean {
  const store = new AgendaStore(db);
  const source = store.getSource(sourceId);
  if (source !== null && !getArtifact(db, source.bodyHash).found) return true;
  return store.listProposalsOfSource(sourceId).some(
    (row) => !getArtifact(db, row.artifactHash).found,
  );
}

function recycledProposal(sourceId: string, reason: string, matterId = "none"): ScheduleProposal {
  return {
    id: `spp_${sourceId}_body_recycled`,
    sourceEventId: sourceId,
    matterId,
    action: "confirm_time",
    reason: `${RECYCLED_BODY_REASON}：${reason}，需人工确认，不能再调模型`,
  };
}

/** 提取失败兜底行的稳定 id 与 matterKey：退避、预算、none 共用，避免重复行。 */
export const EXTRACTION_FALLBACK_ID_SUFFIX = "extraction_failed";
export const EXTRACTION_FALLBACK_MATTER_KEY = `none:${EXTRACTION_FALLBACK_ID_SUFFIX}`;
/** 不落库、只暂停的信号标记：调度器靠它识别提取重试暂停并重排。 */
export const AGENT_EXTRACTION_RETRY_MARKER = "agenda_extraction_retry";
/** A4 无副作用失败后暂停的信号标记：调度器靠它识别并重新排队重试提案。 */
export const AGENT_PROPOSAL_RETRY_MARKER = "agenda_proposal_retry";

export function extractionFallbackId(sourceId: string): string {
  return `spp_${sourceId}_${EXTRACTION_FALLBACK_ID_SUFFIX}`;
}

/** 识别新旧兜底行的 matterKey；body_recycled 等真实 confirm_time 不算。 */
export function isExtractionFallbackMatterKey(key: string): boolean {
  if (key === EXTRACTION_FALLBACK_MATTER_KEY) return true;
  if (!key.startsWith("none:spp_")) return false;
  return key.endsWith("_none") || key.endsWith("_retry_backoff") || key.endsWith("_budget");
}

function extractionRetryResult(sourceId: string, reason: string): RunResult {
  const marked = `${AGENT_EXTRACTION_RETRY_MARKER}：${reason}`;
  return {
    ok: true,
    proposal: {
      id: extractionFallbackId(sourceId),
      sourceEventId: sourceId,
      matterId: EXTRACTION_FALLBACK_MATTER_KEY,
      action: "confirm_time",
      reason: marked,
    },
    toolCall: null,
    reason: marked,
    pauseForReview: true,
  };
}

/** 阶段 E：正文回收后的明确兜底，不带正文就不出审批、不静默失败。 */
function ensureBodyAvailable(db: LedgerDb, taskId: string, sourceId: string): boolean {
  if (!bodyIsRecycled(db, sourceId)) return true;
  appendEvent(db, {
    task_id: taskId,
    type: "agenda_body_recycled",
    payload: { source_event_id: sourceId, reason: RECYCLED_BODY_REASON },
  });
  return false;
}

function proposalArtifact(proposal: ScheduleProposal): string {
  return JSON.stringify(proposal);
}

/** 不依赖时间的时间无关哈希：分类 + 标题 + 规范化证据。 */
export function matterKeyOf(matter: Matter): string {
  const normalized = {
    category: String(matter.category ?? "").trim().toLowerCase(),
    title: String(matter.title ?? "").replace(/\s+/g, " ").trim().toLowerCase(),
    evidence: (matter.evidence ?? [])
      .map((e) => String(e).replace(/\s+/g, " ").trim().toLowerCase())
      .filter(Boolean),
  };
  return createHash("sha256").update(JSON.stringify(normalized), "utf8").digest("hex").slice(0, 24);
}

function startMinuteOf(proposal: ScheduleProposal): string {
  return proposal.start === undefined ? "" : proposal.start.slice(0, 16);
}

/** 新版本提案需要独立的 matter_key，绕开旧行的 UNIQUE(source_id, matter_key)。 */
function retryMatterKey(key: string, version: number): string {
  return `${key}:retry:v${version}`;
}

/** 按原提案 execution_state 决定建前查重的口径。 */
export function preCreateCheckPolicy(
  executionState: AgendaExecutionState | undefined,
): "normal" | "recover_or_pause" {
  return executionState === "executing" || executionState === "uncertain"
    ? "recover_or_pause"
    : "normal";
}

/**
 * 建前/审批前解析并固定目标日历：先可信配置值，再飞书 calendars 列表。
 * 列表返回空/失败都拒绝继续；不允许 create 在缺 calendar_id 时回退 primary。
 */
export async function resolveAgendaCalendarId(
  hand: FeishuHandLike,
  taskId: string,
  configured: string,
): Promise<string> {
  const expected = String(configured ?? "").trim();
  if (expected !== "") return expected;
  const out = await hand.run({ taskId, action: "calendars", params: {}, toolCallId: `agenda-calendar:${taskId}` });
  if (!out.ok) throw new Error(`目标日历解析失败：${out.code ?? out.text ?? "unknown"}`);
  const data = out.data !== null && typeof out.data === "object" ? out.data as Record<string, unknown> : {};
  const list = Array.isArray(data["calendars"]) ? data["calendars"] : [];
  for (const raw of list) {
    if (raw === null || typeof raw !== "object") continue;
    const c = raw as Record<string, unknown>;
    const id = typeof c["calendar_id"] === "string" ? c["calendar_id"].trim() : "";
    if (id !== "") return id;
  }
  throw new Error("飞书日历列表为空，不能猜目标日历");
}

/** 来源显示：邮件用发件人 + 主题，网站用域名 + 页面标题；事件 ID 是次要信息。 */
export function sourceDisplayOf(event: {
  kind?: string;
  from?: string;
  subject?: string;
  url?: string;
} | null): string {
  if (event === null) return "(来源已回收)";
  if (event.kind === "web") {
    let domain = "";
    try {
      domain = new URL(String(event.url ?? "")).hostname;
    } catch {
      domain = String(event.url ?? "").replace(/^https?:\/\//, "").split("/")[0] ?? "";
    }
    const title = String(event.subject ?? "").trim();
    return [domain, title].filter(Boolean).join(" · ") || "(网站来源)";
  }
  const from = String(event.from ?? "").trim();
  const subject = String(event.subject ?? "").trim();
  return [from, subject].filter(Boolean).join(" · ") || "(邮件来源)";
}

/**
 * 审批卡要给人看的六项：来源、事项、时间、冲突、原文依据、操作。
 * 做成纯函数，handler 和单测都能直接验。
 */
export function approvalFieldsOf(
  proposal: ScheduleProposal,
  sourceBody: string,
  sourceEvent: {
    kind?: string;
    from?: string;
    subject?: string;
    url?: string;
  } | null = null,
): Array<{ label: string; value: string }> {
  const evidence = proposal.description?.split("\n").find((l) => l.startsWith("原文依据："))?.slice("原文依据：".length) ?? "";
  const time = proposal.start !== undefined && proposal.end !== undefined
    ? `${proposal.start} → ${proposal.end}（${proposal.calendarId ?? "(默认日历)"}）`
    : "待确认";
  const conflict = proposal.reason.includes("冲突")
    ? proposal.reason
    : proposal.alternatives !== undefined && proposal.alternatives.length > 0
      ? `有备选：${proposal.alternatives.map((a) => a.start).join("、")}`
      : "无";
  const excerpt = sourceBody.replace(/\s+/g, " ").slice(0, 200);
  return [
    { label: "来源", value: `${sourceDisplayOf(sourceEvent)}（事件 ID ${proposal.sourceEventId}）` },
    { label: "事项", value: proposal.summary ?? "(无标题)" },
    { label: "时间", value: time },
    { label: "冲突", value: conflict },
    { label: "原文依据", value: evidence || excerpt },
    { label: "操作", value: `同意后在「${proposal.calendarId ?? "(默认日历)"}」建飞书日程；拒绝则不建` },
  ];
}

/** 从 declared.proposal_id 回读 plan；返回空表示声明缺失或正文不可用。 */
function findProposal(deps: CoordinatorDeps, id: string | undefined): ScheduleProposal | null {
  if (id === undefined || id === "") return null;
  const row = proposalRowByArtifactId(deps.db, id);
  if (row !== null) return loadProposalById(deps.db, row.id);
  const hit = scanEventsDesc(deps.db, {
    type: AGENT_EVENT_TYPES.proposed,
    pageSize: 500,
    maxEvents: 100_000,
    match: (event) => {
      try {
        const payload = JSON.parse(event.payload_json) as Record<string, unknown>;
        return payload["proposal_id"] === id ? payload : null;
      } catch {
        return null;
      }
    },
  });
  if (hit === null) return null;
  const hash = typeof hit["hash"] === "string" ? hit["hash"] : "";
  const artifact = hash === "" ? null : getArtifact(deps.db, hash);
  if (artifact === null || !artifact.found) return null;
  try {
    return JSON.parse(artifact.content) as ScheduleProposal;
  } catch {
    return null;
  }
}

/** 从 proposal.id 回查业务行，供 handler 推进 status/execution_state。 */
function proposalRowByArtifactId(db: LedgerDb, id: string): AgendaProposalRow | null {
  return new AgendaStore(db).getProposal(id);
}

/** SQLite 单连接上把异步回调包进同一个显式事务；任一写入失败整体回滚。 */
async function inTransactionAsync<T>(db: LedgerDb, fn: () => Promise<T>): Promise<T> {
  if (db.isTransaction) return fn();
  db.exec("BEGIN IMMEDIATE");
  try {
    const out = await fn();
    db.exec("COMMIT");
    return out;
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // 连接已坏时保留原始错误，不把它盖掉。
    }
    throw err;
  }
}

function readCachedMatters(db: LedgerDb, extractionHash: string): { matters: Matter[]; recycled: boolean } {
  if (extractionHash === "") return { matters: [], recycled: false };
  const artifacts = getArtifact(db, extractionHash);
  if (!artifacts.found) return { matters: [], recycled: true };
  try {
    const data = JSON.parse(artifacts.content) as { matters?: Matter[] };
    return { matters: Array.isArray(data.matters) ? data.matters : [], recycled: false };
  } catch {
    return { matters: [], recycled: false };
  }
}

/** 阶段 D：所有事项都终结才算来源终态；只有 scheduled/dismissed 算终结。 */
function allProposalsTerminal(rows: AgendaProposalRow[]): boolean {
  return rows.every((p) => p.status === "scheduled" || p.status === "dismissed");
}

function planForRow(db: LedgerDb, row: AgendaProposalRow): ScheduleProposal {
  return loadProposalById(db, row.id) ?? {
    id: row.id,
    sourceEventId: row.sourceId,
    matterId: row.matterKey,
    action: "confirm_time",
    reason: `提案 ${row.id} 正文不可用，需人工确认`,
  };
}

/** 阶段 D：来源终态仅由「全部提案终结」决定；有多条时按来源收口，不取消整任务。 */
function settleSourceIfAllTerminal(db: LedgerDb, store: AgendaStore, sourceId: string): boolean {
  const rows = store.listProposalsOfSource(sourceId);
  if (!allProposalsTerminal(rows)) return false;
  const latest = store.getSource(sourceId);
  // B5：提取未完成时不判死来源，不能因为兜底提案全终结就把来源设成终态。
  if (latest !== null && latest.extractionStatus === "complete"
    && latest.status !== "scheduled" && latest.status !== "dismissed") {
    const anyScheduled = rows.some((p) => p.status === "scheduled");
    store.advanceSource(latest.id, latest.status, anyScheduled ? "scheduled" : "dismissed");
  }
  return true;
}

/** 阶段 D：找到本任务当前要推进的提案；按创建顺序取第一条未终结提案，草稿不插队。 */
function currentProposalOf(
  store: AgendaStore,
  rows: AgendaProposalRow[],
): CurrentProposal | null {
  const row = rows.find((p) => p.status !== "scheduled" && p.status !== "dismissed");
  if (row === undefined) return null;
  return { row, plan: planForRow(storeDb(store), row) };
}

function storeDb(store: AgendaStore): LedgerDb {
  return (store as unknown as { db: LedgerDb }).db;
}

/**
 * 阶段 D：每个可行动事项都建/复用独立提案，并把第一条未终结提案交给调用方。
 * 已存在的非 draft 提案也算「有事项待推进」，不能因为 first=null 静默丢弃
 * confirm_time/ignore 或已出审批的提案。
 */
export async function ensureProposalsFromExtraction(
  db: LedgerDb,
  sourceId: string,
  taskId: string,
  matters: Matter[],
  deps: { config: PlannerConfig; now?: () => number; feishu?: FeishuHandLike },
): Promise<ProposalPlanResult | null> {
  const newFirst = await ensureProposalsFromExtractionImpl(db, sourceId, taskId, matters, deps);
  const store = new AgendaStore(db);
  const undone = store.listProposalsOfSource(sourceId).find((p) => (
    p.status === "draft" || p.status === "waiting_approval" || p.status === "approved"
    || p.status === "needs_review" || p.executionState === "executing" || p.executionState === "uncertain"
  ));
  if (undone === undefined) return newFirst;
  const loaded = loadProposalById(db, undone.id);
  if (newFirst !== null && newFirst.proposal.id === undone.id) return newFirst;
  return {
    proposal: loaded ?? {
      id: undone.id,
      sourceEventId: sourceId,
      matterId: undone.matterKey,
      action: "confirm_time",
      reason: "提案正文不可用，需人工确认",
    },
    matter: null,
    injectionHits: [],
    created: newFirst !== null && newFirst.proposal.id === undone.id,
  };
}

/**
 * 阶段 D：每个可行动事项都按稳定 matterKey 建/复用独立提案。
 * 首次提取成功后调用；后续执行只读 extraction_hash 缓存，不再调模型。
 */
async function ensureProposalsFromExtractionImpl(
  db: LedgerDb,
  sourceId: string,
  taskId: string,
  matters: Matter[],
  deps: { config: PlannerConfig; now?: () => number; feishu?: FeishuHandLike },
): Promise<ProposalPlanResult | null> {
  const store = new AgendaStore(db);
  const plannerDeps: PlannerDeps = { config: deps.config, now: deps.now };
  if (deps.feishu !== undefined) {
    plannerDeps.listBusy = (calendarId, start, end) =>
      listBusy(start, end, { hand: deps.feishu!, taskId, calendarId });
  }
  let first: ProposalPlanResult | null = null;
  for (const matter of matters) {
    const proposal = await plan(
      { sourceEventId: sourceId, matterId: matterKeyOf(matter), matter },
      plannerDeps,
    );
    const key = matterKeyOf(matter);
    const existing = store.findProposalByKey(sourceId, key);
    if (existing !== null && existing.status !== "draft") continue;
    const saved = await finish(taskId, proposal, { db, config: deps.config, now: deps.now } as CoordinatorDeps, {
      matter,
      injectionHits: [],
    });
    const result: ProposalPlanResult = {
      proposal: saved.proposal,
      matter,
      injectionHits: [],
      created: true,
    };
    if (first === null) first = result;
  }
  return first;
}

/**
 * 跑一轮协调。阶段 D：同一来源只提取一次，完整事项数组落 extraction_hash；
 * 后续执行从缓存读取，按 matterKey 建齐提案后每次只推进一条。
 */
export async function runCoordinator(taskId: string, deps: CoordinatorDeps): Promise<RunResult> {
  const settings = deps as CoordinatorDeps & {
    /** 恢复扫描/桥人工入口专用：不重解析目标日历，仍用提案固定值。 */
    skipResolveCalendar?: boolean;
  };
  if (settings.skipResolveCalendar !== true && typeof deps.feishu !== "undefined") {
    const resolved = await resolveAgendaCalendarId(deps.feishu, taskId, deps.config.calendarId);
    deps = { ...deps, config: { ...deps.config, calendarId: resolved } };
  }
  const task = getTask(deps.db, taskId);
  if (task === null) throw new Error(`任务不存在：${taskId}`);
  let declared: AgendaDeclared = {};
  try {
    declared = JSON.parse(task.declared_json || "{}") as AgendaDeclared;
  } catch {
    // 坏 declared 当空，下面会报缺 source_event_id
  }
  const sourceId = declared.source_event_id;
  if (sourceId === undefined || sourceId === "") {
    throw new Error("agenda 任务缺 source_event_id");
  }

  const store = new AgendaStore(deps.db);
  const source = store.getSource(sourceId);
  if (source === null) {
    // 兼容老 setup：来源事件只在 events/artifacts 里，没有业务行时补一行。
    const saved = new SourceEventStore(deps.db).get(sourceId);
    if (saved === null) throw new Error(`来源事件 ${sourceId} 不存在或正文已回收`);
    store.putSource({
      id: sourceId,
      triggerId: saved.event.triggerId,
      sourceKey: saved.event.sourceKey,
      contentHash: saved.event.contentHash,
      kind: saved.event.kind,
      bodyHash: saved.event.bodyHash,
      fullBodyHash: saved.event.fullBodyHash,
      status: "dispatched",
      taskId: taskId,
    });
  } else if (source.taskId === null) {
    store.advanceSource(source.id, source.status, "dispatched", taskId);
  }
  const currentSource = store.getSource(sourceId)!;

  // 审批已否决/过期/撤销：只处理当前 declared.proposal_id 对应的审批，其他事项不受影响。
  const currentRow = declared.proposal_id === undefined
    ? null
    : proposalRowByArtifactId(deps.db, declared.proposal_id);
  const approvals = listApprovals(deps.db, { task_id: taskId });
  const currentApprovalId = currentRow?.approvalId ?? "";
  const currentApproval = currentApprovalId === ""
    ? null
    : approvals.find((a) => a.id === currentApprovalId) ?? null;
  // 副作用未知闸门：只在提案不存在或执行态为 executing/uncertain 时暂停。
  // 审批单 failed/executing 本身不代表副作用未知——已无副作用失败会把 execution_state
  // 写回 none 并把提案降回 draft，这种必须继续重试，不能被这张旧审批卡住。
  const blockedBySideEffect = currentRow === null
    || currentRow.executionState === "executing"
    || currentRow.executionState === "uncertain";
  if (blockedBySideEffect && currentApproval !== null
    && (currentApproval.status === "failed" || currentApproval.status === "executing")) {
    return {
      ok: true,
      proposal: currentRow === null
        ? {
            id: `spp_${sourceId}_side_effect_unknown`,
            sourceEventId: sourceId,
            matterId: "none",
            action: "confirm_time",
            reason: `审批 ${currentApproval.id} ${currentApproval.status}，副作用未确认；禁止自动重发，请人工确认`,
          }
        : planForRow(deps.db, currentRow),
      toolCall: null,
      reason: "approval_side_effect_unknown",
      pauseForReview: true,
    };
  }
  const denied = currentApproval !== null && (
    currentApproval.status === "rejected"
    || currentApproval.status === "expired"
    || currentApproval.status === "revoked"
  ) ? currentApproval : null;
  if (denied !== null) {
    const allAfterDenied = store.listProposalsOfSource(sourceId);
    const anyToGo = allAfterDenied.some((p) => p.status !== "scheduled" && p.status !== "dismissed");
    inTransaction(deps.db, () => {
      const row = currentRow;
      if (row !== null) {
        store.setProposalExecution(row.id, row.status, { lastError: `approval_${denied.status}` });
        if (!store.advanceProposal(row.id, row.status, "dismissed")) {
          throw new Error(`提案 ${row.id} 状态已变，不能标 dismissed`);
        }
      }
      settleSourceIfAllTerminal(deps.db, store, sourceId);
      appendEvent(deps.db, {
        task_id: taskId,
        type: AGENT_EVENT_TYPES.dismissed,
        payload: { source_event_id: sourceId, proposal_id: currentRow?.id ?? null, reason: "approval_denied", approval_id: denied.id },
      });
    });
    return {
      ok: true,
      proposal: {
        id: currentRow?.id ?? `spp_${sourceId}_dismissed`,
        sourceEventId: sourceId,
        matterId: currentRow?.matterKey ?? "none",
        action: "ignore",
        reason: `审批 ${denied.status}，该事项已 dismissed${anyToGo ? "，继续下一条" : ""}`,
      },
      toolCall: null,
      reason: "approval_denied",
      continueTask: anyToGo,
    };
  }

  // 阶段 D：多事项只靠 proposal 行推进，旧 declared.matter_index 只读兼容但不参与选择。
  // 阶段 C 明确 retry_create：桥建的 v2 先复用；旧版声明但没有 v2 时，
  // 从旧提案正文构造新版本。只处理当前 declared.proposal_id，不动其他事项。
  if (declared.retry_version !== undefined) {
    const declaredProposal = findProposal(deps, declared.proposal_id);
    const declaredRow = declared.proposal_id === undefined
      ? null
      : proposalRowByArtifactId(deps.db, declared.proposal_id);
    const bridgeAlreadyCreatedRetry = declared.previous_proposal_id !== undefined
      && declared.proposal_id !== declared.previous_proposal_id
      && declaredProposal !== null
      && (declaredRow?.approvalId ?? "") !== "";
    if (bridgeAlreadyCreatedRetry && declaredProposal !== null) {
      const pinned = declaredRow !== null
        ? { ...declaredProposal, id: declaredRow.id, calendarId: declaredProposal.calendarId ?? declaredRow.calendarId ?? deps.config.calendarId }
        : { ...declaredProposal, calendarId: declaredProposal.calendarId ?? deps.config.calendarId };
      return {
        ok: true,
        proposal: pinned,
        toolCall: null,
        reason: "retry_proposal_reused_awaiting_approval",
      };
    }
    if (currentRow !== null) {
      const oldProposal = loadProposalById(deps.db, currentRow.id);
      if (oldProposal === null || oldProposal.action !== "create" || oldProposal.start === undefined || oldProposal.end === undefined) {
        throw new Error(`重试提案 ${currentRow.id} 正文不可用，不能重发`);
      }
      const version = Math.max(currentRow.version + 1, declared.retry_version);
      const newId = `${currentRow.id}:retry:v${version}`;
      const retry: ScheduleProposal = {
        ...oldProposal,
        id: newId,
        description: createDescription(oldProposal.description, oldProposal.sourceEventId, newId),
      };
      const artifactHash = putArtifact(deps.db, proposalArtifact(retry)).hash;
      const row = store.putProposal({
        id: newId,
        sourceId: currentRow.sourceId,
        matterKey: retryMatterKey(currentRow.matterKey, version),
        status: "draft",
        artifactHash,
        taskId,
        calendarId: retry.calendarId,
        executionState: "none",
        lastError: "",
        startMinute: startMinuteOf(retry),
      });
      deps.db.prepare("UPDATE tasks SET declared_json = ? WHERE id = ?").run(JSON.stringify({
        kind: "agenda",
        source_event_id: sourceId,
        proposal_id: row.id,
        previous_proposal_id: currentRow.id,
        retry_version: version,
      }), taskId);
      appendEvent(deps.db, {
        task_id: taskId,
        type: "agenda_retry_proposal_created",
        payload: {
          proposal_id: row.id,
          previous_proposal_id: currentRow.id,
          version: row.version,
          hash: artifactHash,
        },
      });
      return {
        ok: true,
        proposal: retry,
        toolCall: {
          action: "create",
          params: {
            calendar_id: retry.calendarId,
            summary: retry.summary ?? "(无标题)",
            description: retry.description,
            start: Math.floor(Date.parse(retry.start!) / 1000),
            end: Math.floor(Date.parse(retry.end!) / 1000),
          },
        },
        reason: retry.reason,
      };
    }
  }

  const proposals = store.listProposalsOfSource(sourceId);
  let supersededExtractionFallback = false;
  if (proposals.length > 0) {
    const current = currentProposalOf(store, proposals);
    const currentIsFallback = current !== null
      && isExtractionFallbackMatterKey(current.row.matterKey)
      && currentSource.extractionStatus !== "complete";
    if (currentIsFallback && current !== null) {
      // B3：提取未完成时的兜底行不当 needs_review 永久卡住。
      const retryNow = retryStateOf(deps.db, sourceId);
      if (!isRetryDue(retryNow, deps.now ?? Date.now)) {
        const waitMs = retryWaitMs(retryNow, deps.now ?? Date.now);
        return extractionRetryResult(
          sourceId,
          `提取失败后退避中（还需 ${Math.ceil(waitMs / 1000)} 秒），本轮不调模型；原因：${retryNow.lastError ?? "unknown"}`,
        );
      }
      inTransaction(deps.db, () => {
        const latest = store.getProposal(current.row.id);
        if (latest !== null && latest.status !== "scheduled" && latest.status !== "dismissed") {
          if (!store.advanceProposal(latest.id, latest.status, "dismissed")) {
            throw new Error(`兜底提案 ${latest.id} 状态已变，不能 superseded`);
          }
        }
        appendEvent(deps.db, {
          task_id: taskId,
          type: "agenda_proposal_superseded",
          payload: { source_event_id: sourceId, proposal_id: current.row.id, reason: "extraction_retry_due" },
        });
      });
      supersededExtractionFallback = true;
    } else if (current !== null) {
      // 兼容阶段 B 的草稿覆盖：只有 declared 明确指向这条 draft 且模型/缓存给出了新
      // 时间时才更新；阶段 D 的已存在提案一律复用，不因为同一来源第二个任务重提取。
      if (current.row.status === "draft" && current.row.id === declared.proposal_id) {
        const latest = store.getProposal(current.row.id);
        const fresh = latest !== null && latest.status === "draft" ? findProposal(deps, declared.proposal_id) : null;
        if (fresh !== null && fresh.id === current.row.id && fresh.start !== current.plan.start) {
          const saved = await finish(taskId, fresh, deps, { matter: null, injectionHits: [] });
          return { ...saved, continueTask: true };
        }
      }
      if (current.row.status === "needs_review"
        || current.row.executionState === "uncertain"
        || current.row.executionState === "executing") {
        return {
          ok: true,
          proposal: current.plan,
          toolCall: null,
          reason: current.plan.reason,
          pauseForReview: true,
        };
      }
      if (current.plan.action === "ignore") {
        inTransaction(deps.db, () => {
          store.advanceProposal(current.row.id, current.row.status, "dismissed");
          settleSourceIfAllTerminal(deps.db, store, sourceId);
          appendEvent(deps.db, {
            task_id: taskId,
            type: AGENT_EVENT_TYPES.dismissed,
            payload: {
              source_event_id: sourceId,
              proposal_id: current.row.id,
              reason: current.plan.reason,
              action: current.plan.action,
            },
          });
        });
        return {
          ok: true,
          proposal: current.plan,
          toolCall: null,
          reason: current.plan.reason,
          continueTask: !allProposalsTerminal(store.listProposalsOfSource(sourceId)),
        };
      }
      if (current.plan.action === "confirm_time") {
        // 阶段 D：确认时间事项进入并保持在 needs_review；只有 handler 收到明确
        // ignore 才 dismiss。coordinator 绝不替人确认时间、更不推进来源终态。
        inTransaction(deps.db, () => {
          if (current.row.status !== "needs_review") {
            store.advanceProposal(current.row.id, current.row.status, "needs_review");
          }
          store.setProposalExecution(current.row.id, "needs_review", {
            // 从未调用飞书 create：只是等待用户补时间，不能标成副作用未知。
            executionState: "none",
            lastError: current.plan.reason,
          });
          appendEvent(deps.db, {
            task_id: taskId,
            type: AGENT_EVENT_TYPES.proposed,
            payload: {
              source_event_id: sourceId,
              proposal_id: current.row.id,
              reason: current.plan.reason,
              needs_confirmation: true,
            },
          });
        });
        return {
          ok: true,
          proposal: current.plan,
          toolCall: null,
          reason: current.plan.reason,
          pauseForReview: true,
        };
      }
      const toolCall = current.plan.action === "create" && current.plan.start !== undefined && current.plan.end !== undefined
        ? {
            action: "create" as const,
            params: {
              calendar_id: current.plan.calendarId,
              summary: current.plan.summary ?? "(无标题)",
              description: createDescription(current.plan.description, current.plan.sourceEventId, current.plan.id),
              start: Math.floor(Date.parse(current.plan.start) / 1000),
              end: Math.floor(Date.parse(current.plan.end) / 1000),
            },
          }
        : null;
      return {
        ok: true,
        proposal: current.plan,
        toolCall,
        reason: current.plan.reason,
      };
    }
    // 兜底行已 superseded：跳过终态收敛，直接进入下面的提取流程。
    if (!supersededExtractionFallback) {
      // 全部提案已终结：source 跟到终态；不能因为当前声明的旧提案已 scheduled 就提前 done。
      // B3：提取未完成时即使全部提案终结也继续提取，不收敛来源。
      if (currentSource.extractionStatus === "complete" && allProposalsTerminal(proposals)) {
        const anyScheduled = proposals.some((p) => p.status === "scheduled");
        const to = anyScheduled ? "scheduled" : "dismissed";
        if (currentSource.status !== to) store.advanceSource(currentSource.id, currentSource.status, to);
        const fallback = findProposal(deps, declared.proposal_id)
          ?? {
            id: `spp_${sourceId}_all_terminal`,
            sourceEventId: sourceId,
            matterId: "none",
            action: "ignore" as const,
            reason: `所有事项已终结（${to}）`,
          };
        return {
          ok: true,
          proposal: fallback,
          toolCall: null,
          reason: fallback.reason,
        };
      }
      // 有提案但未终结却没有可用正文（由 currentProposalOf 创建兜底 plan）：
      // 绝不跳到下一条；转人工，等第一条提案补正文或明确处理。
      // 提取未完成且全部提案已终结时没有 stuck，继续走下面的提取流程。
      const stuck = proposals.find((p) => p.status !== "scheduled" && p.status !== "dismissed");
      if (stuck !== undefined) {
        const stuckPlan: ScheduleProposal = {
          id: stuck.id,
          sourceEventId: sourceId,
          matterId: stuck.matterKey,
          action: "confirm_time",
          reason: `提案 ${stuck.id} 正文不可用或状态 ${stuck.status}，需人工确认，不能跳过`,
        };
        return { ok: true, proposal: stuckPlan, toolCall: null, reason: stuckPlan.reason, pauseForReview: true };
      }
    }
  }

  const saved = new SourceEventStore(deps.db).get(sourceId);
  if (saved === null) throw new Error(`来源事件 ${sourceId} 不存在或正文已回收`);
  // 阶段 E：正文已回收时明确转人工，不拿空正文去调模型/建审批。
  if (!ensureBodyAvailable(deps.db, taskId, sourceId)) {
    return finish(taskId, recycledProposal(sourceId, RECYCLED_BODY_REASON), deps, {
      matter: null, injectionHits: [], paused: true,
    });
  }

  // 阶段 E：先查持久化退避；退避未到不预留、不调模型。
  const now = deps.now ?? Date.now;
  const retry = retryStateOf(deps.db, sourceId);
  if (!isRetryDue(retry, now)) {
    const waitMs = retryWaitMs(retry, now);
    // B1：退避未到只返回带标记的暂停，不落阻塞提案行。
    return extractionRetryResult(
      sourceId,
      `提取失败后退避中（还需 ${Math.ceil(waitMs / 1000)} 秒），本轮不调模型；原因：${retry.lastError ?? "unknown"}`,
    );
  }

  // 阶段 E：原子预留一次模型调用；只有拿到名额才允许进入 extractMatter。
  const budgetSettings = {
    maxExtractionsPerSource: deps.config.maxExtractionsPerSource ?? 2,
    maxDailyExtractions: deps.config.maxDailyExtractions ?? 50,
    retryBaseDelayMs: deps.config.retryBaseDelayMs ?? 60_000,
  };
  const reservation = reserveExtraction(deps.db, sourceId, budgetSettings, now);
  if (!reservation.ok) {
    appendEvent(deps.db, {
      task_id: taskId,
      type: "agenda_extraction_budget_denied",
      payload: { source_event_id: sourceId, day: reservation.day, reason: reservation.reason },
    });
    // 当天预算/重试用尽才落人可见兜底提案；统一稳定 id 与 matterKey，避免重复行。
    return finish(taskId, {
      id: extractionFallbackId(sourceId), sourceEventId: sourceId, matterId: EXTRACTION_FALLBACK_MATTER_KEY,
      action: "confirm_time", reason: reservation.reason,
    }, deps, { matter: null, injectionHits: [], paused: true, matterKey: EXTRACTION_FALLBACK_MATTER_KEY });
  }
  appendEvent(deps.db, {
    task_id: taskId,
    type: "agenda_extraction_reserved",
    payload: {
      source_event_id: sourceId, day: reservation.day,
      source_used: reservation.sourceUsed, daily_used: reservation.dailyUsed,
    },
  });

  // 阶段 D：多事项只靠 proposal 行推进，旧 declared.matter_index 只读兼容但不参与选择。
  void declared.matter_index;
  let matters: Matter[] = [];
  if (currentSource.extractionStatus !== "complete") {
      let extracted: ExtractResult;
      try {
        extracted = await extractMatter(saved.body, {
          complete: deps.complete,
          occurredAt: saved.event.occurredAt,
          timezone: deps.config.timezone,
          timeoutMs: deps.config.extractionTimeoutMs ?? 180_000,
          // usage 回调每次实际请求都会触发（包括 JSON 修复重试），各自入账一条 spend_ledger。
          onUsage: (usage, attempt, requestId) => {
            // requestId 在提取器内绑定每个实际请求；超时后迟到响应也用同一 id，recordSpend 幂等。
            recordSpend(deps.db, {
              id: requestId,
              task_id: taskId,
              worker_id: `agenda-${taskId}`,
              model: "agenda-extractor",
              input_tokens: usage.input_tokens,
              output_tokens: usage.output_tokens,
            });
          },
          requestIdPrefix: `spend_agenda_${sourceId}_${reservation.day}_${reservation.sourceUsed}`,
        });
      } catch (err) {
        // 超时也是一次失败：预算已消耗，退避持久化，下一次调用前必须等待。
        // B1：不 throw（否则任务落 failed，scheduler 只重排 paused），只返回带标记的暂停。
        recordExtractionFailure(deps.db, sourceId, err, budgetSettings, now);
        return extractionRetryResult(
          sourceId,
          `提取失败（${err instanceof Error ? err.message : String(err)}），本轮不建提案；下次调用前需等退避`,
        );
      }
    const extractionHash = await inTransactionAsync(deps.db, async () => {
      const hash = putArtifact(deps.db, JSON.stringify(extracted)).hash;
      // 缓存正文、来源提取终态、审计事件同一事务提交；崩溃后绝不会只留
      // extraction_hash 而没有 artifact，导致下一轮重复调用模型。
      // B4：from 用来源当前提取态，failed→complete 也必须能走通；条件写失败照旧抛。
      if (!new AgendaStore(deps.db).setExtraction(currentSource.id, currentSource.extractionStatus, "complete", { hash })) {
        throw new Error(`来源 ${currentSource.id} 提取状态已变，不能落缓存`);
      }
      appendEvent(deps.db, {
        task_id: taskId,
        type: AGENT_EVENT_TYPES.extracted,
        payload: { source_event_id: sourceId, hash, ok: extracted.ok, attempts: extracted.attempts },
      });
      appendEvent(deps.db, {
        task_id: taskId,
        type: "agenda_extraction",
        payload: { source_event_id: sourceId, ok: extracted.ok, attempts: extracted.attempts },
      });
      return hash;
    });
      if (extracted.ok && extracted.matters.length > 0) clearExtractionRetry(deps.db, sourceId);
      if (!extracted.ok || extracted.matters.length === 0) {
        const fallback: ScheduleProposal = {
          id: extractionFallbackId(sourceId),
          sourceEventId: sourceId,
          matterId: EXTRACTION_FALLBACK_MATTER_KEY,
          action: "confirm_time",
          reason: extracted.ok ? "没有可建日程的事项" : `提取失败：${extracted.reason ?? "unknown"}`,
        };
        if (!extracted.ok) {
          recordExtractionFailure(deps.db, sourceId, extracted.reason ?? "unknown", budgetSettings, now);
          if (!new AgendaStore(deps.db).setExtraction(currentSource.id, "complete", "failed", {
            error: extracted.reason ?? "unknown",
          })) {
            throw new Error(`来源 ${currentSource.id} 提取状态已变，不能标 failed`);
          }
          // B1：ok=false 只返回带标记的暂停，不落阻塞提案行；退避到期后再提取。
          return extractionRetryResult(sourceId, `提取失败：${extracted.reason ?? "unknown"}`);
        }
        return finish(taskId, fallback, deps, {
          matter: null, injectionHits: extracted.injectionHits,
          matterKey: EXTRACTION_FALLBACK_MATTER_KEY,
        });
      }
      matters = extracted.matters;
    } else {
      const extractionHash = currentSource.extractionHash ?? "";
      const cached = readCachedMatters(deps.db, extractionHash);
      if (cached.recycled) {
        return finish(taskId, recycledProposal(sourceId, "提取结果 artifact 已回收"), deps, {
          matter: null, injectionHits: [], paused: true,
        });
      }
      matters = cached.matters;
    }

    // 阶段 D：首次提取成功后一次性建齐所有 matterKey 对应的提案；
  // 后续执行从 extraction_hash 缓存再建一次缺失提案（幂等），但绝不重新调模型。
  const first = await ensureProposalsFromExtraction(deps.db, sourceId, taskId, matters, {
    config: deps.config,
    now: deps.now,
    feishu: deps.feishu,
  });
  if (first !== null) {
    const task = [
      { id: first.proposal.id, sourceId: first.proposal.sourceEventId },
      ...store.listProposalsOfSource(sourceId)
        .filter((p) => p.id !== first.proposal.id && p.status === "draft" && p.taskId !== null)
        .map((p) => ({ id: p.id, sourceId: p.sourceId })),
    ];
    const next = task.find((p) => p.id !== first.proposal.id) ?? null;
    if (next !== null) {
      appendEvent(deps.db, {
        task_id: taskId,
        type: "agenda_proposal_advanced",
        payload: { source_event_id: sourceId, proposal_id: next.id, reason: "first_draft_ready" },
      });
    }
    return {
      ok: true,
      proposal: first.proposal,
      toolCall: first.proposal.action === "create" && first.proposal.start !== undefined && first.proposal.end !== undefined
        ? {
            action: "create",
            params: {
              calendar_id: first.proposal.calendarId,
              summary: first.proposal.summary ?? "(无标题)",
              description: createDescription(first.proposal.description, first.proposal.sourceEventId, first.proposal.id),
              start: Math.floor(Date.parse(first.proposal.start) / 1000),
              end: Math.floor(Date.parse(first.proposal.end) / 1000),
            },
          }
        : null,
      reason: first.proposal.reason,
      continueTask: true,
    };
  }
  const allRows = store.listProposalsOfSource(sourceId);
  const allDone = allRows.length > 0 && allRows.every((p) => p.status === "scheduled" || p.status === "dismissed");
  const fallback: ScheduleProposal = allDone
    ? {
        id: `spp_${sourceId}_all_terminal`, sourceEventId: sourceId, matterId: "none",
        action: "ignore", reason: "所有事项已终结",
      }
    : {
        id: `spp_${sourceId}_nomatter`, sourceEventId: sourceId, matterId: "none",
        action: "confirm_time", reason: "缓存的事项数组没有可行动提案",
      };
  return finish(taskId, fallback, deps, { matter: null, injectionHits: [] });
}

/**
 * 保存提取 artifact、proposal artifact 和 agenda_proposals 业务行在同一事务；
 * 同 (source_id, matter_key) 复用，时间修改更新同一行并递增 version。
 */
async function finish(
  taskId: string,
  proposal: ScheduleProposal,
  deps: CoordinatorDeps,
  extra: { matter: Matter | null; injectionHits: string[]; paused?: boolean; matterKey?: string } = { matter: null, injectionHits: [] },
): Promise<RunResult> {
  const store = new AgendaStore(deps.db);
  const declaredSourceId = proposal.sourceEventId;
  const matterKey = extra.matterKey ?? (extra.matter === null ? `none:${proposal.id}` : matterKeyOf(extra.matter));
  const status = proposal.action === "create" ? "draft" : "needs_review";
  // 目标日历已解析完成时原子回写业务行，让忙闲、查重、create 和审批卡
  // 都从同一个 proposal.calendar_id 读；没有解析值就保持原值不猜。
  const pinnedCalendarId = firstNonEmptyString(proposal.calendarId, deps.config.calendarId) ?? undefined;

  const artifactHash = putArtifact(deps.db, proposalArtifact(proposal)).hash;
  const existing = store.findProposalByKey(declaredSourceId, matterKey);
  inTransaction(deps.db, () => {
    // 只有 draft 允许更新草稿内容；scheduled/waiting_approval/dismissed/needs_review
    // 一律不改业务行，审批后续跑复用既有 proposal，不能降级成 draft/none。
    if (existing === null || existing.status === "draft") {
      store.putProposal({
        id: proposal.id,
        sourceId: declaredSourceId,
        matterKey,
        status,
        artifactHash,
        taskId,
        calendarId: pinnedCalendarId,
        startMinute: startMinuteOf(proposal),
        executionState: "none",
        lastError: proposal.action === "ignore" ? proposal.reason : undefined,
      });
      appendEvent(deps.db, {
        task_id: taskId,
        type: AGENT_EVENT_TYPES.proposed,
        payload: {
          proposal_id: proposal.id,
          source_event_id: declaredSourceId,
          hash: artifactHash,
          action: proposal.action,
          injection_hits: extra.injectionHits,
        },
      });
    }
    // 阶段 D：只把第一条当前提案写进 declared；第二/第三条在 handler 推进到它时
    // 原子切换。完整提案按 hash 存 artifacts，不在 declared 里塞事项数组。
    const declaredRow = getTask(deps.db, taskId);
    let declaredJson: Record<string, unknown> = {};
    try {
      declaredJson = JSON.parse(declaredRow?.declared_json || "{}") as Record<string, unknown>;
    } catch {
      declaredJson = {};
    }
    if (typeof declaredJson["proposal_id"] !== "string" || declaredJson["proposal_id"] === "") {
      declaredJson["proposal_id"] = existing === null || existing.status === "draft" ? proposal.id : existing.id;
      declaredJson["kind"] = "agenda";
      declaredJson["source_event_id"] = declaredSourceId;
      deps.db.prepare("UPDATE tasks SET declared_json = ? WHERE id = ?").run(JSON.stringify(declaredJson), taskId);
    }
  });

  // 审批后续跑必须复用既有业务行，不能把新的 draft 提案交给 handler 再写一遍。
  const row = store.getProposal(proposal.id) ?? existing;
  const effectiveCalendarId = firstNonEmptyString(row?.calendarId ?? undefined, proposal.calendarId, deps.config.calendarId);
  const effectiveProposal: ScheduleProposal = {
    ...proposal,
    ...(effectiveCalendarId === null ? {} : { calendarId: effectiveCalendarId }),
    ...(row !== null && row.id !== proposal.id ? { id: row.id } : {}),
  };

  // 阶段 D：非 create 事项也要落独立提案行（confirm_time/ignore 不静默丢弃）。
  // 这些事项在 handler 侧只 dismiss 当前提案并继续下一条，不生成飞书动作。
  const needsConfirmation = effectiveProposal.action === "confirm_time" || effectiveProposal.action === "ignore";
  if (needsConfirmation && row === null) {
    const saved = store.putProposal({
      id: effectiveProposal.id,
      sourceId: declaredSourceId,
      matterKey,
      status: "draft",
      artifactHash,
      taskId,
      calendarId: pinnedCalendarId ?? undefined,
      executionState: "none",
      lastError: effectiveProposal.reason,
      startMinute: startMinuteOf(effectiveProposal),
    });
    appendEvent(deps.db, {
      task_id: taskId,
      type: AGENT_EVENT_TYPES.proposed,
      payload: {
        proposal_id: saved.id,
        source_event_id: declaredSourceId,
        hash: artifactHash,
        action: effectiveProposal.action,
        injection_hits: extra.injectionHits,
      },
    });
  }
  const finalRow = store.getProposal(effectiveProposal.id) ?? row;
  const finalCalendarId = firstNonEmptyString(finalRow?.calendarId ?? undefined, proposal.calendarId, deps.config.calendarId);
  const finalProposal: ScheduleProposal = {
    ...effectiveProposal,
    ...(finalCalendarId === null ? {} : { calendarId: finalCalendarId }),
  };

  if (finalProposal.action === "create" && finalProposal.start !== undefined && finalProposal.end !== undefined) {
    // 新版本提案一律先出审批卡；重试不能绕过飞书 create 的审批。
    // requireNewApproval 只看当前声明的提案：桥建的 v2 已绑好 v2 审批，
    // 不能再拿旧 retry_version 当成「这条也没审批」而要求建 v3。
    const requireNewApproval = currentRetryIsNewVersion(deps.db, taskId, finalProposal.id);
    if (!requireNewApproval) {
      return {
        ok: true,
        proposal: finalProposal,
        toolCall: {
          action: "create",
          params: {
            calendar_id: finalProposal.calendarId,
            summary: finalProposal.summary ?? "(无标题)",
            description: createDescription(finalProposal.description, finalProposal.sourceEventId, finalProposal.id),
            start: Math.floor(Date.parse(finalProposal.start) / 1000),
            end: Math.floor(Date.parse(finalProposal.end) / 1000),
          },
        },
      };
    }
  }
  return {
    ok: true,
    proposal: finalProposal,
    toolCall: null,
    reason: finalProposal.reason,
    pauseForReview: extra.paused === true
      || finalProposal.action === "confirm_time"
      || finalProposal.action === "ignore",
  };
}

function currentRetryIsNewVersion(db: LedgerDb, taskId: string, proposalId: string): boolean {
  const retryVersion = declaredRetryVersionOf(db, taskId);
  if (retryVersion === undefined) return false;
  const row = proposalRowByArtifactId(db, proposalId);
  if (row === null) return true;
  if (row.approvalId !== null && row.approvalId !== "") return true;
  // 只有 :retry:vN 形态才是「刚生出来还没审批」的新版本；桥直接建的 v2
  // 已经是当前声明提案，交给 handler 用同一 id 出卡/复用 v2 审批即可。
  return row.id.endsWith(`:retry:v${retryVersion}`);
}

function declaredRetryVersionOf(db: LedgerDb, taskId: string): number | undefined {
  const task = getTask(db, taskId);
  if (task === null) return undefined;
  try {
    const declared = JSON.parse(task.declared_json || "{}") as AgendaDeclared;
    return typeof declared.retry_version === "number" ? declared.retry_version : undefined;
  } catch {
    return undefined;
  }
}

/** 出审批前把 proposal 标 waiting_approval；审批单 ID 由 feishu.run 返回后回填。 */
export function markProposalWaiting(db: LedgerDb, proposalId: string, taskId: string, approvalId?: string): void {
  const store = new AgendaStore(db);
  const row = proposalRowByArtifactId(db, proposalId);
  if (row === null) return;
  inTransaction(db, () => {
    if (!store.advanceProposal(row.id, row.status, "waiting_approval")) {
      throw new Error(`提案 ${row.id} 状态已变，不能出审批`);
    }
    if (approvalId !== undefined && approvalId !== "") {
      store.setProposalExecution(row.id, "waiting_approval", { approvalId });
    }
    appendEvent(db, {
      task_id: taskId,
      type: "agenda_proposal_waiting",
      payload: { proposal_id: row.id, approval_id: approvalId ?? null },
    });
  });
}

/** 明确开始 create 前写 executing；真正开始之前保持 none。 */
function markProposalExecuting(db: LedgerDb, proposalId: string, taskId: string, approvalId: string | null): void {
  const store = new AgendaStore(db);
  const row = proposalRowByArtifactId(db, proposalId);
  if (row === null) return;
  inTransaction(db, () => {
    if (!store.setProposalExecution(row.id, row.status, {
      ...(approvalId === null || approvalId === "" ? {} : { approvalId }),
      executionState: "executing",
      lastError: "",
    })) {
      throw new Error(`提案 ${row.id} 状态已变，不能标记 executing`);
    }
    appendEvent(db, {
      task_id: taskId,
      type: "agenda_proposal_executing",
      payload: { proposal_id: row.id, approval_id: approvalId },
    });
  });
}

/** 明确失败写 failed 对应的 none 状态；结果未知写 uncertain + needs_review。 */
/** 明确无副作用的飞书错误码；只有这些能把 execution_state 写回 none。 */
const NO_SIDE_EFFECT_CODES = new Set([
  "bad_action",
  "bad_request",
  "missing_summary",
  "missing_start",
  "missing_end",
  "bad_range",
  "missing_event_id",
  "validation_failed",
  "invalid_parameter",
  "scope_missing",
]);

/** 超时/网络/5xx/未知结果都当副作用未知；明确参数/权限错误才当没产生副作用。 */
export function isNoSideEffectFailure(run: Pick<FeishuRunResult, "ok" | "code" | "text">): boolean {
  const code = String(run.code ?? "").trim().toLowerCase();
  if (NO_SIDE_EFFECT_CODES.has(code)) return true;
  if (/timeout|timed?[ _-]?out|network|econn|socket|fetch failed|abort/.test(code)) return false;
  if (/status[ _-]?5\d\d|\b5\d\d\b/.test(code)) return false;
  if (/timeout|timed?[ _-]?out|network|econn|socket|fetch failed|abort|未知|5\d\d/.test(run.text ?? "")) return false;
  return code === "" ? false : code.startsWith("no_") || code.includes("invalid");
}

function isAwaitingApproval(run: Pick<FeishuRunResult, "code" | "text">): boolean {
  return run.code === "awaiting_approval" || run.text?.includes("请示卡") === true;
}

/**
 * A4 无副作用失败：暂停详情带上机器可识别的标记，调度器据此重新排队重试；
 * 副作用未知的失败保持原详情，停在 paused 等人工确认，不自动重试。
 */
function pausedFailureDetail(run: Pick<FeishuRunResult, "ok" | "code" | "text">): string {
  const text = run.text ?? run.code ?? "飞书动作明确失败";
  return isNoSideEffectFailure(run) ? `${AGENT_PROPOSAL_RETRY_MARKER}：${text}` : text;
}

/**
 * A1：不成功的 awaiting_approval 分支收敛执行状态为 approved。
 * 仅当 execution_state=executing 且 status∈{waiting_approval,approved} 时写回 approved、
 * 清 lastError、追加事件；不动 status、不清 approval_id、不碰 uncertain。
 */
export function markProposalApprovalPending(
  db: LedgerDb,
  proposalId: string,
  taskId: string,
): void {
  const store = new AgendaStore(db);
  const row = proposalRowByArtifactId(db, proposalId);
  if (row === null) return;
  if (row.executionState !== "executing") return;
  if (row.status !== "waiting_approval" && row.status !== "approved") return;
  inTransaction(db, () => {
    const latest = proposalRowByArtifactId(db, proposalId) ?? row;
    if (latest.executionState !== "executing") return;
    if (latest.status !== "waiting_approval" && latest.status !== "approved") return;
    if (!store.setProposalExecution(latest.id, latest.status, {
      executionState: "approved",
      lastError: "",
    })) return;
    appendEvent(db, {
      task_id: taskId,
      type: "agenda_proposal_approval_pending",
      payload: { proposal_id: row.id, from_execution_state: "executing" },
    });
  });
}

function markProposalRunFailure(
  db: LedgerDb,
  proposalId: string,
  taskId: string,
  reason: string,
  uncertain: boolean,
): void {
  const store = new AgendaStore(db);
  const row = proposalRowByArtifactId(db, proposalId);
  if (row === null) return;
  inTransaction(db, () => {
    const latest = proposalRowByArtifactId(db, proposalId) ?? row;
    store.setProposalExecution(latest.id, latest.status, {
      executionState: uncertain ? "uncertain" : "none",
      lastError: reason.slice(0, 500),
    });
    if (uncertain && latest.status !== "scheduled" && latest.status !== "dismissed") {
      store.advanceProposal(latest.id, latest.status, "needs_review");
    }
    // 明确无副作用失败：把还停在审批态的提案降回 draft，清掉 approval_id，
    // 否则 recovery.ts 会把 waiting_approval 改成 needs_review 再被永久 pause。
    if (!uncertain && (latest.status === "waiting_approval" || latest.status === "approved")) {
      if (!store.advanceProposal(latest.id, latest.status, "draft")) {
        throw new Error(`提案 ${latest.id} 状态已变，不能降回 draft 重试`);
      }
      store.setProposalExecution(latest.id, "draft", { approvalId: null });
    }
    appendEvent(db, {
      task_id: taskId,
      type: uncertain ? "agenda_proposal_uncertain" : "agenda_proposal_failed_retryable",
      payload: { proposal_id: row.id, reason },
    });
  });
}

/**
 * 阶段 C：统一的飞书恢复查重。
 * 返回 hit / not_found / failed / already_done；命中真实 event_id 只补记，不 POST。
 * 命中但没 event_id、分页失败或截断一律转 needs_review + uncertain。
 */
export async function recoverCreateSideEffect(
  proposal: ScheduleProposal,
  deps: {
    db: LedgerDb;
    feishu: FeishuHandLike;
    taskId: string;
    toolCallId: string;
    identity?: { remember(toolCallId: string, identity: Record<string, unknown>): void };
  },
): Promise<{
  status: "hit" | "not_found" | "failed" | "already_done";
  eventId: string;
  reason: string;
}> {
  const store = new AgendaStore(deps.db);
  const row = store.getProposal(proposal.id) ?? proposalRowByArtifactId(deps.db, proposal.id);
  if (row !== null && row.status === "scheduled" && (row.eventId ?? "") !== "") {
    return { status: "already_done", eventId: row.eventId!, reason: "提案已记 scheduled，无需再查" };
  }
  if (deps.identity !== undefined) {
    deps.identity.remember(deps.toolCallId, { taskId: deps.taskId, agentId: "agenda-coordinator" });
  }
  const fetched: DedupeFetchResult = await fetchEventsForDedupe({
    hand: deps.feishu,
    taskId: deps.taskId,
    calendarId: typeof proposal.calendarId === "string" && proposal.calendarId !== ""
      ? proposal.calendarId
      : "",
    toolCallId: deps.toolCallId,
    window: { start: proposal.start, end: proposal.end },
  });
  if (!fetched.ok) {
    if (row !== null) {
      markProposalRunFailure(
        deps.db, proposal.id, deps.taskId, fetched.reason, true,
      );
    }
    return { status: "failed", eventId: "", reason: fetched.reason };
  }
  const existing = findExistingEventByMarks(
    fetched.events as CalendarEventLike[],
    proposal.sourceEventId,
    proposal.id,
  );
  const eventId = eventIdOf(existing);
  if (existing !== null && eventId !== "") {
    markProposalScheduled(deps.db, proposal.id, deps.taskId, eventId);
    return { status: "hit", eventId, reason: "飞书已存在同提案日程，补记 event_id" };
  }
  if (existing !== null) {
    if (row !== null) {
      markProposalRunFailure(
        deps.db, proposal.id, deps.taskId,
        "查重命中但没有真实 event_id，结果需人工确认", true,
      );
    }
    return { status: "failed", eventId: "", reason: "查重命中但没有真实 event_id，请人工确认" };
  }
  const hint = sourceOnlyHint(fetched.events as CalendarEventLike[], proposal.sourceEventId);
  if (hint !== null) {
    const reason = `${hint}；source-only 不能自动判定已建，需人工确认`;
    if (row !== null) markProposalRunFailure(deps.db, proposal.id, deps.taskId, reason, true);
    return { status: "failed", eventId: "", reason };
  }
  return { status: "not_found", eventId: "", reason: "查重未命中" };
}

/** 从提案 ID 回读 artifact，用于恢复/桥：只认完整提案，不猜。 */
export function loadProposalById(db: LedgerDb, proposalId: string): ScheduleProposal | null {
  const row = proposalRowByArtifactId(db, proposalId);
  if (row === null) return null;
  const artifact = getArtifact(db, row.artifactHash);
  if (!artifact.found) return null;
  try {
    return JSON.parse(artifact.content) as ScheduleProposal;
  } catch {
    return null;
  }
}

/** 任务 declared.proposal_id → 提案行；恢复扫描与桥 resume 共用。 */
export function proposalRowForTask(db: LedgerDb, taskId: string): AgendaProposalRow | null {
  const task = getTask(db, taskId);
  if (task === null) return null;
  let declared: Record<string, unknown> = {};
  try {
    declared = JSON.parse(task.declared_json || "{}") as Record<string, unknown>;
  } catch {
    return null;
  }
  const id = declared["proposal_id"];
  return typeof id === "string" && id !== "" ? proposalRowByArtifactId(db, id) : null;
}

/** 飞书 create 成功后写 scheduled + event_id，来源按全部提案情况推进。 */
export function markProposalScheduled(
  db: LedgerDb,
  proposalId: string,
  taskId: string,
  eventId: string,
): void {
  const store = new AgendaStore(db);
  const row = proposalRowByArtifactId(db, proposalId);
  if (row === null) return;
  inTransaction(db, () => {
    if (!store.advanceProposal(row.id, row.status, "scheduled", eventId)) {
      throw new Error(`提案 ${row.id} 状态已变，不能标 scheduled`);
    }
    const allProposals = store.listProposalsOfSource(row.sourceId);
    const allTerminal = allProposals.every((p) => p.status === "scheduled" || p.status === "dismissed");
    const anyScheduled = allProposals.some((p) => p.status === "scheduled");
    const source = store.getSource(row.sourceId);
    if (source !== null && source.status !== "scheduled" && allTerminal && anyScheduled) {
      store.advanceSource(source.id, source.status, "scheduled");
    }
    appendEvent(db, {
      task_id: taskId,
      type: AGENT_EVENT_TYPES.created,
      payload: { proposal_id: row.id, event_id: eventId },
    });
  });
}

/** 兼容飞书 create 的 {calendar_id,event:{event_id,...}} 与旧测试/旧形状的 data.event_id。 */
function createdEventIdOf(data: unknown): string {
  if (data === null || typeof data !== "object") return "";
  const root = data as Record<string, unknown>;
  const nested = root["event"];
  const event = nested !== null && typeof nested === "object"
    ? (nested as Record<string, unknown>)
    : {};
  return firstNonEmptyString(event["event_id"], root["event_id"]) ?? "";
}

/** 兼容 {approvalId}、{data:{approvalId}} 与旧 {approval_id}/{data:{approval_id}} 形状。 */
export function approvalIdOf(run: unknown): string | null {
  if (run === null || typeof run !== "object") return null;
  const root = run as Record<string, unknown>;
  const data = root["data"] !== null && typeof root["data"] === "object"
    ? (root["data"] as Record<string, unknown>)
    : {};
  return firstNonEmptyString(
    root["approvalId"], data["approvalId"], root["approval_id"], data["approval_id"],
  );
}

function firstNonEmptyString(...values: unknown[]): string | null {
  for (const value of values) {
    if (typeof value === "string" && value !== "") return value;
  }
  return null;
}
/**
 * 给 Dispatcher 的 handler：只处理 declared.kind === "agenda" 的任务。
 * 从提案产出确定动作，登记身份后走现有 feishu 手（审批与重放全复用）。
 * 无提案动作（confirm_time/ignore）只返回 taskState，由调度器统一收尾。
 */
export function createAgendaHandler(opts: {
  deps: CoordinatorDeps;
  feishu: FeishuHandLike;
  identity: { remember(toolCallId: string, identity: Record<string, unknown>): void };
}) {
  return async (
    context: AgendaHandlerContext,
  ): Promise<AgendaHandlerResult | null> => {
    const { task, taskId: contextTaskId, workerId, runEpoch, sessionKey } = context;
    const taskId = contextTaskId || task.id;
    const store = new AgendaStore(opts.deps.db);
    const initialDeclared = JSON.parse(task.declared_json || "{}") as Record<string, unknown>;
    const initialProposalId = typeof initialDeclared["proposal_id"] === "string" ? initialDeclared["proposal_id"] : "";
    const initialRow = initialProposalId === "" ? null : store.getProposal(initialProposalId);
    const advanceOnly = initialRow?.status === "scheduled" || initialRow?.status === "dismissed";
    const result = await runCoordinator(taskId, opts.deps);
    const base = {
      taskId,
      workerId,
      sessionKey,
      runId: null,
    };
    const finish = (
      outcome: AgendaHandlerResult["outcome"],
      state: AgendaTaskState["state"],
      detail: string,
    ): AgendaHandlerResult => ({
      ...base,
      outcome,
      state,
      detail,
      taskState: {
        state,
        reason: detail,
        ...(state === "paused" ? { blockedOn: { type: "human" as const, reason: detail } } : {}),
      },
    });
    /**
     * 阶段 D：提案已终结但同来源还有 draft 时，handler 报告 done 让调度器释放原锁，
     * 同时把任务回 queued：调度器下一轮重新领走并推进下一条。outcome=left 只用于
     * 报告语义，避免把「还有事项」误记成整任务完成。
     */
    const finishNext = (detail: string): AgendaHandlerResult => {
      const rows = new AgendaStore(opts.deps.db).listProposalsOfSource(result.proposal.sourceEventId);
      const next = rows.find((p) => p.status !== "scheduled" && p.status !== "dismissed");
      if (next !== undefined && next.status === "draft"
        && next.executionState !== "uncertain" && next.executionState !== "executing") {
        inTransaction(opts.deps.db, () => {
          const latest = getTask(opts.deps.db, taskId);
          if (latest === null) return;
          const latestDeclared = JSON.parse(latest.declared_json || "{}") as Record<string, unknown>;
          latestDeclared["kind"] = "agenda";
          latestDeclared["source_event_id"] = result.proposal.sourceEventId;
          latestDeclared["proposal_id"] = next.id;
          delete latestDeclared["retry_version"];
          delete latestDeclared["previous_proposal_id"];
          opts.deps.db.prepare("UPDATE tasks SET declared_json = ? WHERE id = ?").run(JSON.stringify(latestDeclared), taskId);
        });
        requeueTask(opts.deps.db, taskId, {
          reason: detail,
          expect: ["running"],
        });
        return {
          ...base,
          outcome: "left",
          state: "queued",
          detail,
        };
      }
      // 阶段 D：第一条未终结提案是 needs_review / uncertain / executing 时立即暂停；
      // 后面的 draft 不得插队，后续事项留到人工处理完再推进。
      if (next !== undefined) {
        return finish("paused", "paused", `${detail}；下一条事项需人工确认，不能跳过`);
      }
      return finish("done", "done", detail);
    };
    if (advanceOnly === true) {
      if (result.pauseForReview === true) {
        return finish("paused", "paused", result.proposal.reason);
      }
      return finishNext("上一条事项已终结，本轮只切换提案，下一条留到下一轮执行");
    }
    if (result.pauseForReview === true) {
      return finish("paused", "paused", result.proposal.reason);
    }
    if (result.toolCall === null) {
      const isDismiss = result.proposal.action === "ignore" || result.proposal.action === "already_scheduled";
      if (isDismiss) {
        const store = new AgendaStore(opts.deps.db);
        const row = store.getProposal(result.proposal.id);
        if (row !== null && row.status !== "dismissed") {
          store.advanceProposal(row.id, row.status, "dismissed");
        }
        const all = store.listProposalsOfSource(result.proposal.sourceEventId);
        const allTerminal = allProposalsTerminal(all);
        const anyScheduled = all.some((p) => p.status === "scheduled");
        const source = store.getSource(result.proposal.sourceEventId);
        const fallbackDismiss = row !== null
          && isExtractionFallbackMatterKey(row.matterKey)
          && source !== null && source.extractionStatus !== "complete";
        if (fallbackDismiss && source !== null) {
          // B5：人工 dismiss 兜底行只改来源业务态，清退避并把 failed 置回 pending，
          // 任务正常收尾；不 cancelTask、不写来源 dismissed、不提前预留预算。
          clearExtractionRetry(opts.deps.db, result.proposal.sourceEventId);
          if (source.extractionStatus === "failed") {
            store.setExtraction(source.id, "failed", "pending", {});
          }
          if (source.status !== "needs_review") {
            store.advanceSource(source.id, source.status, "needs_review");
          }
        } else if (allTerminal && source !== null && source.extractionStatus === "complete"
          && source.status !== "scheduled" && source.status !== "dismissed") {
          store.advanceSource(source.id, source.status, anyScheduled ? "scheduled" : "dismissed");
        }
        appendEvent(opts.deps.db, {
          task_id: taskId,
          type: AGENT_EVENT_TYPES.dismissed,
          payload: {
            proposal_id: result.proposal.id,
            source_event_id: result.proposal.sourceEventId,
            reason: result.proposal.reason,
            needs_confirmation: false,
          },
        });
      }
      if (result.continueTask) return finishNext(result.proposal.reason);
      return finish(
        isDismiss ? "done" : "paused",
        isDismiss ? "done" : "paused",
        result.proposal.reason,
      );
    }
    // 建前/审批后查重统一走恢复逻辑：窗口覆盖提案时间前后 7 天且分页拉全；
    // 查询失败、截断、命中但缺 event_id 都转人工，绝不继续 POST create。
    if (result.proposal.start !== undefined && result.proposal.end !== undefined) {
      const checkId = `agenda-check:${taskId}:${runEpoch}`;
      const proposalRow = store.getProposal(result.proposal.id);
      const checkPolicy = preCreateCheckPolicy(proposalRow?.executionState);
      const checked = await recoverCreateSideEffect(result.proposal, {
        db: opts.deps.db,
        feishu: opts.feishu,
        taskId,
        toolCallId: checkId,
        identity: opts.identity,
      });
      if (checked.status === "hit" || checked.status === "already_done") {
        return finishNext(
          `飞书已存在同提案日程（${checked.eventId || checked.status}），继续下一条事项`,
        );
      }
      if (checked.status === "failed" || (checkPolicy === "recover_or_pause" && checked.status === "not_found")) {
        return finish(
          "paused",
          "paused",
          checked.status === "failed"
            ? `建前查重失败，未创建日程，请人工确认后重试：${checked.reason}`
            : "原提案执行中/结果未知，恢复查重未命中；禁止继续 create，请人工确认",
        );
      }
      // 只有 none/approved 的正常建前查重未命中，才允许继续出审批/执行 create。
    }
    // 身份登记：每次用新的 toolCallId，取用即删；任务身份由 coordinator 决定。
    const toolCallId = `agenda:${taskId}:${runEpoch}`;
    opts.identity.remember(toolCallId, {
      sessionKey,
      taskId,
      agentId: "agenda-coordinator",
    });
    const source = new SourceEventStore(opts.deps.db).get(result.proposal.sourceEventId);
    const approval_detail = {
      question: `按提案建日程「${result.proposal.summary ?? "(无标题)"}」？`,
      detail: result.proposal.reason,
      fields: approvalFieldsOf(result.proposal, source?.body ?? "", source?.event ?? null),
    };
    markProposalWaiting(opts.deps.db, result.proposal.id, taskId);
    // create 可能在返回前就已产生副作用；调用飞书手前先写 executing。
    if (result.toolCall.action === "create") {
      markProposalExecuting(opts.deps.db, result.proposal.id, taskId, null);
    }
    const run = await opts.feishu.run({
      taskId,
      action: result.toolCall.action,
      params: result.toolCall.params,
      toolCallId,
      approval_detail,
      forceManualApproval: true,
    } as Parameters<FeishuHandLike["run"]>[0]);
    // 审批单 ID 由手壳在拿到请示卡后给出，回前先写回 proposal（不推进状态）。
    const approvalId = approvalIdOf(run);
    if (approvalId !== null) {
      store.setProposalExecution(result.proposal.id, "waiting_approval", { approvalId });
    }
    // 返回后按明确结果收敛执行状态；events 只读查询不标 executing。
    if (result.toolCall.action === "create") {
      const eventId = run.ok ? createdEventIdOf(run.data) : "";
      if (!run.ok) {
        // 明确的审批等待不改执行状态；其他失败默认 uncertain，只有明确无副作用才写 none。
        if (!isAwaitingApproval(run)) {
          markProposalRunFailure(
            opts.deps.db, result.proposal.id, taskId,
            run.text ?? run.code ?? "飞书动作明确失败", !isNoSideEffectFailure(run),
          );
        } else {
          markProposalApprovalPending(opts.deps.db, result.proposal.id, taskId);
        }
        return finish(
          isAwaitingApproval(run) ? "left" : "paused",
          isAwaitingApproval(run) ? "awaiting_approval" : "paused",
          isAwaitingApproval(run) ? (run.text ?? "飞书动作待批准") : pausedFailureDetail(run),
        );
      }
      if (eventId === "") {
        markProposalRunFailure(
          opts.deps.db, result.proposal.id, taskId,
          "飞书返回成功但没有 event_id，创建结果未知", true,
        );
        return finish("paused", "paused", "日程创建结果未知，请人工确认后重试");
      }
      const doneProposal: ScheduleProposal = {
        ...result.proposal,
        action: "already_scheduled",
        reason: "已按该提案创建日程，不再重复出审批",
      };
      markProposalScheduled(opts.deps.db, result.proposal.id, taskId, eventId);
      dismissProposalWhenDone(opts.deps.db, result.proposal.sourceEventId);
      inTransaction(opts.deps.db, () => {
        const hash = putArtifact(opts.deps.db, proposalArtifact(doneProposal)).hash;
        appendEvent(opts.deps.db, {
          task_id: taskId,
          type: AGENT_EVENT_TYPES.proposed,
          payload: {
            proposal_id: result.proposal.id,
            source_event_id: result.proposal.sourceEventId,
            hash,
            action: "already_scheduled",
          },
        });
      });
    } else if (!run.ok) {
      if (!isAwaitingApproval(run)) {
        markProposalRunFailure(
          opts.deps.db, result.proposal.id, taskId,
          run.text ?? run.code ?? "飞书动作明确失败", !isNoSideEffectFailure(run),
        );
      } else {
        markProposalApprovalPending(opts.deps.db, result.proposal.id, taskId);
      }
      return finish(
        isAwaitingApproval(run) ? "left" : "paused",
        isAwaitingApproval(run) ? "awaiting_approval" : "paused",
        isAwaitingApproval(run) ? (run.text ?? "飞书动作待批准") : pausedFailureDetail(run),
      );
    }
    return finishNext(`日程提案 ${result.proposal.id} 已执行`);
  };
}

/**
 * 阶段 D：返回是否还有未终结事项；declared 的切换由 finishNext 原子完成。
 */
function dismissProposalWhenDone(db: LedgerDb, sourceId: string): boolean {
  const rows = new AgendaStore(db).listProposalsOfSource(sourceId);
  return rows.some((p) => p.status !== "scheduled" && p.status !== "dismissed");
}
