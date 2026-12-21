/**
 * src/bridge/approval-notice.ts —— 请示卡正文的渲染与拆装。
 *
 * 审批卡只从桥 v2 出口发送；这里只有纯文本处理，不认识任何下游通道。
 */

import type { ApprovalRow } from "../ledger/index.ts";

export interface ApprovalNotice {
  approvalId: string;
  taskId: string | null;
  title: string;
  question: string;
  options: string[];
  /** 发给用户的指令消息（含审批 id 与逐字问题/选项）。 */
  text: string;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function parseDetail(detailJson: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(detailJson) as unknown;
    return asRecord(parsed) ?? {};
  } catch {
    return {};
  }
}

/** 从 approvals 行渲染请示卡正文。question/options 保持账本原文。 */
export function buildApprovalNotice(row: Pick<ApprovalRow, "id" | "task_id" | "title" | "detail_json" | "tier">): ApprovalNotice {
  const detail = parseDetail(row.detail_json);
  const question =
    typeof detail.question === "string" && detail.question.trim() !== ""
      ? detail.question
      : row.title;
  const rawOptions = Array.isArray(detail.options)
    ? detail.options.filter((o): o is string => typeof o === "string" && o.trim() !== "")
    : [];
  const options = rawOptions.length > 0 ? rawOptions : ["同意", "拒绝"];
  const numbered = options.map((o, i) => `${i + 1}) ${o}`).join("  ");
  const text = [
    `[dot 审批] 批单 ${row.id}（第 ${row.tier} 档）：${row.title}`,
    `问题：${question}`,
    `选项：${numbered}`,
    `请用 ask_user 原样提问，选项文字不要改。用户答复后调 brain_answer(approval_id="${row.id}", answer=<用户原话>)。`,
  ].join("\n");
  return { approvalId: row.id, taskId: row.task_id, title: row.title, question, options, text };
}

/** 请示卡里给人看的正文（表头 + 问题 + 选项）与机器指令的分界。 */
export const APPROVAL_INSTRUCTION_PREFIX = "请用 ask_user";

/**
 * 把请示卡正文拆成「给人看的部分」与「给总管看的指令」。
 * 说人话改写只碰前者，后者（含 brain_answer 调用格式）逐字不动。
 */
export function splitApprovalText(text: string): { display: string; instruction: string | null } {
  const marker = `\n${APPROVAL_INSTRUCTION_PREFIX}`;
  const at = text.indexOf(marker);
  if (at < 0) return { display: text, instruction: null };
  return { display: text.slice(0, at), instruction: text.slice(at + 1) };
}

/** splitApprovalText 的逆操作；instruction 为 null 时原样返回 display。 */
export function joinApprovalText(display: string, instruction: string | null): string {
  return instruction === null ? display : `${display}\n${instruction}`;
}
