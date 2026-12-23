/**
 * src/proactive/inspection-confirm.ts —— 巡检结果里「要动 / 要确认」事项 → 可点确认卡。
 *
 * 用户 2026-12-18：这些需要我确认的，应该发确认卡片。巡检结果（任务结论正文）里
 * 带「要动」「要确认」标记的行不再只是一段文字：这里把它们解析成事项，复用既有
 * 审批卡机制（kind='intent' 的审批单，批准后由派发器 sweepApprovedIntents 建任务）。
 *
 * 入口只渲染 card 与回传点击；文案与动作绑定全部在这里（title / detail.question /
 * detail.action / detail.item_kind / detail.source_task_id / detail.intent）。
 */

import {
  createApproval,
  getTask,
  sha256Hex,
  type ApprovalRow,
  type CreateApprovalInput,
  type LedgerDb,
} from "../ledger/index.ts";
import { declaredWorkspaceOfTask } from "../task-declared.ts";

export type InspectionConfirmKind = "要动" | "要确认";
export type InspectionConfirmAction = "inspect_act" | "inspect_confirm";

export interface InspectionConfirmItem {
  kind: InspectionConfirmKind;
  /** 去掉标记后的事项正文（一行）。 */
  text: string;
  /** 审批通过后绑定的动作名：要动=inspect_act，要确认=inspect_confirm。 */
  action: InspectionConfirmAction;
}

const MARKER_RE = /(?:^|[｜|：:【\[（(\s])(要动|要确认)(?=$|[】\]）)]|[｜|：:，,。；;\s])/;

function brief(text: string, max: number): string {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length <= max ? one : `${one.slice(0, max)}…`;
}

const TRIM_EDGE_RE = /^[\s【】\[\]（）()|｜：:，,。；;\-—•·]+|[\s【】\[\]（）()|｜：:，,。；;\-—•·]+$/g;

function cleanItemText(line: string, start: number, end: number): string {
  const before = line.slice(0, start);
  const after = line.slice(end);
  const joined = `${before}${after}`;
  return joined
    .replace(TRIM_EDGE_RE, "")
    .replace(/^(?:\d+[.、)]|[-*•])\s*/, "")
    .replace(TRIM_EDGE_RE, "")
    .trim();
}

/** 从巡检结果正文里提取「要动 / 要确认」事项；去重，保持原顺序。 */
export function extractInspectionConfirmItems(resultText: string): InspectionConfirmItem[] {
  const out: InspectionConfirmItem[] = [];
  const seen = new Set<string>();
  for (const rawLine of String(resultText ?? "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === "") continue;
    const m = MARKER_RE.exec(line);
    if (m === null) continue;
    const kind = m[1] as InspectionConfirmKind;
    const rel = m[0].indexOf(m[1]!);
    const start = m.index + rel;
    const end = start + m[1]!.length;
    const text = cleanItemText(line, start, end);
    if (text === "") continue;
    const key = `${kind}\u0000${text}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ kind, text, action: kind === "要动" ? "inspect_act" : "inspect_confirm" });
  }
  return out;
}

export interface InspectionConfirmInput {
  /** 产生这份巡检结果的任务 id（用于去重与追溯）。 */
  sourceTaskId: string;
  /** 巡检结果正文（任务结论）。 */
  resultText: string;
  /** 批准后建任务用的工作区（缺省不写，由派发器默认工作区兜底）。 */
  workspace?: string | null;
  now?: Date;
}

/** 生成审批卡建单输入（纯函数，不写库；方便单测文案与动作绑定）。 */
export function inspectionConfirmDrafts(input: InspectionConfirmInput): CreateApprovalInput[] {
  const items = extractInspectionConfirmItems(input.resultText);
  const workspace = typeof input.workspace === "string" && input.workspace.trim() !== "" ? input.workspace.trim() : null;
  return items.map((item): CreateApprovalInput => {
    const title = `巡检${item.kind}：${brief(item.text, 60)}`;
    const question =
      item.kind === "要动"
        ? `巡检发现要动这件事：${item.text}。同意我就去办，拒绝就先不动。`
        : `巡检发现要确认这件事：${item.text}。确认后我再接着办。`;
    const intent =
      item.kind === "要动"
        ? `处理巡检发现的要动手事项：${item.text}`
        : `按巡检确认结果处理事项：${item.text}`;
    const digest = sha256Hex(`${input.sourceTaskId}\u0000${item.kind}\u0000${item.text}`).slice(0, 20);
    return {
      task_id: null,
      kind: "intent",
      tier: 4,
      title,
      subject_key: `inspect_confirm:${input.sourceTaskId}:${digest}`,
      detail: {
        question,
        action: item.action,
        item_kind: item.kind,
        item_text: item.text,
        source_task_id: input.sourceTaskId,
        intent,
        ...(workspace === null ? {} : { workspace }),
      },
      ...(input.now === undefined ? {} : { now: input.now }),
    };
  });
}

export interface CreateInspectionConfirmResult {
  items: InspectionConfirmItem[];
  approvals: ApprovalRow[];
  /** 本轮新建的卡数。 */
  created: number;
  /** 同一来源同一事项已有活动卡而复用的数量。 */
  reused: number;
}

/** 把巡检结果里的「要动 / 要确认」事项落成审批卡（同来源同事项幂等复用）。 */
export function createInspectionConfirmCards(
  db: LedgerDb,
  input: InspectionConfirmInput,
): CreateInspectionConfirmResult {
  const items = extractInspectionConfirmItems(input.resultText);
  const drafts = inspectionConfirmDrafts(input);
  const approvals: ApprovalRow[] = [];
  let created = 0;
  let reused = 0;
  for (const draft of drafts) {
    const result = createApproval(db, draft);
    approvals.push(result.approval);
    if (result.reused) reused += 1;
    else created += 1;
  }
  return { items, approvals, created, reused };
}

export interface InspectionConfirmWireDeps {
  db: LedgerDb;
  logger?: (level: "info" | "warn" | "error", message: string) => void;
  /** 结论选段由调用方注入（proactive 不直连 bridge；生产传 bridge/push.ts 的 lastConclusion）。 */
  lastConclusion(db: LedgerDb, taskId: string): string;
}

/**
 * 结算后接线（生产调用点在 index.ts 的 afterSettle 钩子）：只在任务 done 且
 * 结论正文含「要动 / 要确认」标记时落确认卡；重复结算靠 subject_key 复用已有卡。
 * 永不抛：接线失败只记 warn 日志，不影响任务结算结果。
 */
export function wireInspectionConfirmAfterSettle(
  deps: InspectionConfirmWireDeps,
  input: { taskId: string; outcome: string },
): CreateInspectionConfirmResult | null {
  if (input.outcome !== "done") return null;
  try {
    const { lastConclusion } = deps;
    const conclusion = lastConclusion(deps.db, input.taskId);
    if (conclusion.trim() === "") return null;
    if (extractInspectionConfirmItems(conclusion).length === 0) return null;
    const task = getTask(deps.db, input.taskId);
    const workspace = task === null ? null : declaredWorkspaceOfTask(task);
    const result = createInspectionConfirmCards(deps.db, {
      sourceTaskId: input.taskId,
      resultText: conclusion,
      ...(workspace === null ? {} : { workspace }),
      now: new Date(),
    });
    if (result.created > 0) {
      deps.logger?.(
        "info",
        `任务 ${input.taskId} 巡检确认卡：新建 ${result.created} 张（复用 ${result.reused}）`,
      );
    } else if (result.reused > 0) {
      deps.logger?.("info", `任务 ${input.taskId} 巡检确认卡：复用已有 ${result.reused} 张`);
    }
    return result;
  } catch (err) {
    deps.logger?.("warn", `任务 ${input.taskId} 巡检确认卡没落成：${(err as Error).message}`);
    return null;
  }
}
