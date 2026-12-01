/**
 * src/agenda/coordinator.ts —— 主动值班协调器（第 1 期阶段 B）。
 *
 * 职责：从来源事件提取事项、规划提案、把提案写进 artifacts，
 * 然后把一个**已经确定的 feishu.create 动作**交给现有执行链。
 * 不自己实现审批，不直接调飞书 API，不让模型重新决定时间。
 *
 * 审批回来后的续跑：GovernedExecutor 会重放同一个 feishu.create 动作，
 * 提案不会重新提取；本模块只提供 resume 入口给需要主动调度的调用方。
 */

import {
  appendEvent,
  getArtifact,
  getTask,
  listApprovals,
  putArtifact,
  queryEvents,
  setTaskState,
  type LedgerDb,
} from "../ledger/index.ts";
import { SourceEventStore } from "../proactive/source-event-store.ts";
import { extractMatter } from "./matter-extractor.ts";import { plan, type PlannerConfig, type PlannerDeps, type ScheduleProposal } from "./planner.ts";
import { listBusy, type FeishuHandLike } from "./feishu-calendar.ts";
import { findExistingEvent } from "./dedupe.ts";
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
}

export interface CoordinatorDeps {
  db: LedgerDb;
  config: PlannerConfig;
  complete: ModelComplete;
  feishu?: FeishuHandLike;
  now?: () => number;
}

export interface RunResult {
  ok: boolean;
  proposal: ScheduleProposal;
  /** 给工人执行的确定动作；action!=create 时为 null。 */
  toolCall: { action: "create"; params: Record<string, unknown> } | null;
  reason?: string;
}

function proposalArtifact(proposal: ScheduleProposal): string {
  return JSON.stringify(proposal);
}

/**
 * 审批卡要给人看的六项：来源、事项、时间、冲突、原文依据、操作。
 * 做成纯函数，handler 和单测都能直接验。
 */
export function approvalFieldsOf(proposal: ScheduleProposal, sourceBody: string): Array<{ label: string; value: string }> {
  const evidence = proposal.description?.split("\n").find((l) => l.startsWith("原文依据："))?.slice("原文依据：".length) ?? "";
  const time = proposal.start !== undefined && proposal.end !== undefined
    ? `${proposal.start} → ${proposal.end}`
    : "待确认";
  const conflict = proposal.reason.includes("冲突")
    ? proposal.reason
    : proposal.alternatives !== undefined && proposal.alternatives.length > 0
      ? `有备选：${proposal.alternatives.map((a) => a.start).join("、")}`
      : "无";
  const excerpt = sourceBody.replace(/\s+/g, " ").slice(0, 200);
  return [
    { label: "来源", value: proposal.sourceEventId },
    { label: "事项", value: proposal.summary ?? "(无标题)" },
    { label: "时间", value: time },
    { label: "冲突", value: conflict },
    { label: "原文依据", value: evidence || excerpt },
    { label: "操作", value: "同意后建飞书日程；拒绝则不建" },
  ];
}

function findProposal(db: LedgerDb, id: string): ScheduleProposal | null {
  const hit = queryEvents(db, { type: AGENT_EVENT_TYPES.proposed, limit: 10_000 })
    .map((e) => {
      try {
        return JSON.parse(e.payload_json) as Record<string, unknown>;
      } catch {
        return null;
      }
    })
    .filter((p) => p !== null && p["proposal_id"] === id)
    .pop() ?? null;
  if (hit === null || hit === undefined) return null;
  const hash = typeof hit["hash"] === "string" ? hit["hash"] : "";
  const artifact = hash === "" ? null : getArtifact(db, hash);
  if (artifact === null || !artifact.found) return null;
  try {
    return JSON.parse(artifact.content) as ScheduleProposal;
  } catch {
    return null;
  }
}

/**
 * 跑一轮协调。幂等：同一来源已有提案就直接复用，不重新提取。
 */
export async function runCoordinator(taskId: string, deps: CoordinatorDeps): Promise<RunResult> {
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

  // 审批已否决/过期/撤销：来源标 dismissed，不再出提案。
  const approvals = listApprovals(deps.db, { task_id: taskId });
  if (approvals.some((a) => a.status === "rejected" || a.status === "expired" || a.status === "revoked")) {
    appendEvent(deps.db, {
      task_id: taskId,
      type: AGENT_EVENT_TYPES.dismissed,
      payload: { source_event_id: sourceId, reason: "approval_denied" },
    });
    return {
      ok: true,
      proposal: {
        id: `spp_${sourceId}_dismissed`,
        sourceEventId: sourceId,
        matterId: "none",
        action: "ignore",
        reason: "审批已否决或过期，来源标记 dismissed",
      },
      toolCall: null,
      reason: "approval_denied",
    };
  }

  const previous = declared.proposal_id === undefined
    ? null
    : findProposal(deps.db, declared.proposal_id);
  if (previous !== null) {
    return {
      ok: true,
      proposal: previous,
      toolCall: previous.action === "create" && previous.start !== undefined && previous.end !== undefined
        ? {
            action: "create",
            params: {
              calendar_id: previous.calendarId,
              summary: previous.summary ?? "(无标题)",
              description: previous.description ?? "",
              start: Math.floor(Date.parse(previous.start) / 1000),
              end: Math.floor(Date.parse(previous.end) / 1000),
            },
          }
        : null,
      reason: previous.reason,
    };
  }

  const store = new SourceEventStore(deps.db);
  const source = store.get(sourceId);
  if (source === null) throw new Error(`来源事件 ${sourceId} 不存在或正文已回收`);

  const extracted = await extractMatter(source.body, {
    complete: deps.complete,
    occurredAt: source.event.occurredAt,
    timezone: deps.config.timezone,
  });
  if (!extracted.ok || extracted.matters.length === 0) {
    const fallback: ScheduleProposal = {
      id: `spp_${sourceId}_none`,
      sourceEventId: sourceId,
      matterId: "none",
      action: "confirm_time",
      reason: extracted.ok ? "没有可建日程的事项" : `提取失败：${extracted.reason ?? "unknown"}`,
    };
    return finish(taskId, fallback, deps, { matter: null, injectionHits: extracted.injectionHits });
  }

  const matter = extracted.matters[0]!;
  const plannerDeps: PlannerDeps = { config: deps.config, now: deps.now };
  if (deps.feishu !== undefined) {
    plannerDeps.listBusy = (calendarId, start, end) =>
      listBusy(start, end, { hand: deps.feishu!, taskId, calendarId });
  }
  const proposal = await plan(
    { sourceEventId: sourceId, matterId: "m1", matter },
    plannerDeps,
  );
  return finish(taskId, proposal, deps, { matter, injectionHits: extracted.injectionHits });
}

async function finish(
  taskId: string,
  proposal: ScheduleProposal,
  deps: CoordinatorDeps,
  extra: { matter: unknown | null; injectionHits: string[] } = { matter: null, injectionHits: [] },
): Promise<RunResult> {
  const hash = putArtifact(deps.db, proposalArtifact(proposal)).hash;
  appendEvent(deps.db, {
    task_id: taskId,
    type: AGENT_EVENT_TYPES.proposed,
    payload: {
      proposal_id: proposal.id,
      source_event_id: proposal.sourceEventId,
      hash,
      action: proposal.action,
      injection_hits: extra.injectionHits,
    },
  });
  // 只把提案写进 declared 的三个短字段；完整提案按 hash 存 artifacts。
  // setTaskState 不更新 declared，所以这里用 SQL 条件更新，保持 epoch 不变。
  deps.db.prepare(
    "UPDATE tasks SET declared_json = ? WHERE id = ?",
  ).run(JSON.stringify({ kind: "agenda", source_event_id: proposal.sourceEventId, proposal_id: proposal.id }), taskId);

  if (proposal.action === "create" && proposal.start !== undefined && proposal.end !== undefined) {
    return {
      ok: true,
      proposal,
      toolCall: {
        action: "create",
        params: {
          calendar_id: proposal.calendarId,
          summary: proposal.summary ?? "(无标题)",
          description: proposal.description ?? "",
          start: Math.floor(Date.parse(proposal.start) / 1000),
          end: Math.floor(Date.parse(proposal.end) / 1000),
        },
      },
    };
  }
  return { ok: true, proposal, toolCall: null, reason: proposal.reason };
}

/**
 * 给 Dispatcher 的 handler：只处理 declared.kind === "agenda" 的任务。
 * 从提案产出确定动作，登记身份后走现有 feishu 手（审批与重放全复用）。
 * 无提案动作（confirm_time/ignore）直接把任务留在原地并写事件。
 */
export function createAgendaHandler(opts: {
  deps: CoordinatorDeps;
  feishu: FeishuHandLike;
  identity: { remember(toolCallId: string, identity: Record<string, unknown>): void };
}) {
  return async (task: { id: string; run_epoch?: number }): Promise<import("../dispatch/types.ts").WorkerRunReport | null> => {
    const result = await runCoordinator(task.id, opts.deps);
    const sessionKey = `task:${task.id}`;
    const base = {
      taskId: task.id,
      workerId: `agenda-${task.id}`,
      sessionKey,
      runId: null,
    };
    if (result.toolCall === null) {
      const isDismiss = result.proposal.action === "ignore" || result.proposal.action === "already_scheduled";
      appendEvent(opts.deps.db, {
        task_id: task.id,
        type: isDismiss ? AGENT_EVENT_TYPES.dismissed : AGENT_EVENT_TYPES.proposed,
        payload: {
          proposal_id: result.proposal.id,
          source_event_id: result.proposal.sourceEventId,
          reason: result.proposal.reason,
          needs_confirmation: result.proposal.action === "confirm_time",
        },
      });
      return {
        ...base,
        outcome: "left",
        state: isDismiss ? "done" : "awaiting_approval",
        detail: result.proposal.reason,
      };
    }
    // 建前查重：同一来源若日历里已有标记事件，直接当作已建，不再出审批。
    // events 是只读 1 档，但也要身份；用独立的 toolCallId 登记，避免与 create 冲突。
    if (result.proposal.start !== undefined && result.proposal.end !== undefined) {
      const checkId = `agenda-check:${task.id}:${task.run_epoch ?? 0}`;
      opts.identity.remember(checkId, { sessionKey, taskId: task.id, agentId: "agenda-coordinator" });
      try {
        const existing = await opts.feishu.run({
          taskId: task.id,
          action: "events",
          params: {
            calendar_id: result.proposal.calendarId,
            time_min: Math.floor(Date.parse(result.proposal.start) / 1000),
            time_max: Math.floor(Date.parse(result.proposal.end) / 1000) + 86400,
          },
          toolCallId: checkId,
        } as Parameters<FeishuHandLike["run"]>[0]);
        if (existing.ok) {
          const data = existing.data !== null && typeof existing.data === "object"
            ? (existing.data as Record<string, unknown>)
            : {};
          const items = Array.isArray(data["items"]) ? data["items"] : [];
          if (findExistingEvent(items as Array<Record<string, unknown>>, result.proposal.sourceEventId) !== null) {
            return { ...base, outcome: "done", state: "done", detail: "同一来源已建过日程，跳过" };
          }
        }
      } catch {
        // 查重失败不阻塞，仍走正常审批；真正建重由飞书侧/人工兜底。
      }
    }
    // 身份登记：每次用新的 toolCallId，取用即删；任务身份由 coordinator 决定。
    const toolCallId = `agenda:${task.id}:${task.run_epoch ?? 0}`;
    opts.identity.remember(toolCallId, {
      sessionKey,
      taskId: task.id,
      agentId: "agenda-coordinator",
    });
    const source = new SourceEventStore(opts.deps.db).get(result.proposal.sourceEventId);
    const approval_detail = {
      question: `按提案建日程「${result.proposal.summary ?? "(无标题)"}」？`,
      detail: result.proposal.reason,
      fields: approvalFieldsOf(result.proposal, source?.body ?? ""),
    };
    const run = await opts.feishu.run({
      taskId: task.id,
      action: result.toolCall.action,
      params: result.toolCall.params,
      toolCallId,
      approval_detail,
    } as Parameters<FeishuHandLike["run"]>[0]);
    if (!run.ok) {
      return { ...base, outcome: "left", state: "awaiting_approval", detail: run.text ?? "飞书动作待批准" };
    }
    // 建成功后把提案标记成 already_scheduled：同一来源再触发不再出审批。
    const doneProposal: ScheduleProposal = {
      ...result.proposal,
      action: "already_scheduled",
      reason: "已按该提案创建日程，不再重复出审批",
    };
    putArtifact(opts.deps.db, proposalArtifact(doneProposal));
    appendEvent(opts.deps.db, {
      task_id: task.id,
      type: AGENT_EVENT_TYPES.created,
      payload: { proposal_id: result.proposal.id, detail: run.data ?? null },
    });
    appendEvent(opts.deps.db, {
      task_id: task.id,
      type: AGENT_EVENT_TYPES.proposed,
      payload: {
        proposal_id: result.proposal.id,
        source_event_id: result.proposal.sourceEventId,
        hash: putArtifact(opts.deps.db, proposalArtifact(doneProposal)).hash,
        action: "already_scheduled",
      },
    });
    return { ...base, outcome: "done", state: "done", detail: `日程提案 ${result.proposal.id} 已执行` };
  };
}
