/**
 * src/bridge/approval-forward.ts —— 飞书审批卡转发网关的判定与响应映射。
 *
 * 桥只在注入 decideForward 时才转发；普通卡仍走本地 answerApproval。
 * 这里不碰真实网络（工厂默认是真 fetch，测试可注入假函数），也不打印 token。
 */

import { readFileSync } from "node:fs";

import { approvalSummaryText } from "./approvals.ts";
import { GatewayTokenCache } from "./token.ts";
import type { DotPaths } from "./paths.ts";
import { recordDecision, type ApprovalRow, type DecidedBy, type LedgerDb } from "../ledger/index.ts";

export type ApprovalDecision = "approved" | "rejected";

export interface DecideForwardInput {
  id: string;
  decision: ApprovalDecision;
  decidedBy: DecidedBy;
}

export interface DecideForwardResponse {
  status: number;
  body: Record<string, unknown>;
}

export type DecideForward = (input: DecideForwardInput) => Promise<DecideForwardResponse>;

export type ForwardKind = "self_patch" | "self_proposal" | "agenda_create" | null;

function detailObject(row: ApprovalRow): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(row.detail_json ?? "{}");
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // detail_json 坏了时用 subject_key 兜底。
  }
  return {};
}

function nonEmptyString(value: unknown): string {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : "";
}

/** 判定一张卡是否转发网关。自我优化提案/补丁卡 + agenda 建日程卡；其余一律 null。 */
export function classifyForwardApproval(db: LedgerDb, row: ApprovalRow): ForwardKind {
  const detail = detailObject(row);
  const subjectKey = String(row.subject_key ?? "");
  const hasProposal = nonEmptyString(detail["proposal_id"]) !== "" ||
    subjectKey.startsWith("self_proposal:") || subjectKey.startsWith("self_patch:");
  if (hasProposal) {
    return nonEmptyString(detail["patch_id"]) !== "" ? "self_patch" : "self_proposal";
  }

  // 判法照网关 handleDecide 的 isAgendaCreate：优先读 step 的 args artifact，再看 detail。
  let isAgendaCreate = false;
  try {
    const rawArgs = row.step_id === null
      ? null
      : db.prepare("SELECT args_ref FROM steps WHERE id = ?").get(row.step_id) as { args_ref?: string } | undefined;
    const argsRef = nonEmptyString(rawArgs?.args_ref);
    const artifact = argsRef === ""
      ? null
      : db.prepare("SELECT content FROM artifacts WHERE hash = ?").get(argsRef) as { content?: string } | undefined;
    const decoded = nonEmptyString(artifact?.content) === ""
      ? null
      : (() => { try { return JSON.parse(String(artifact?.content)) as unknown; } catch { return null; } })();
    const args = decoded !== null && typeof decoded === "object" && !Array.isArray(decoded)
      ? decoded as Record<string, unknown>
      : {};
    isAgendaCreate = args["action"] === "create" || detail["action"] === "feishu.create";
  } catch {
    isAgendaCreate = false;
  }
  if (!isAgendaCreate || row.task_id === null || row.task_id === "") return null;
  try {
    const task = db.prepare("SELECT declared_json FROM tasks WHERE id = ?").get(row.task_id) as { declared_json?: string } | undefined;
    const declared: unknown = nonEmptyString(task?.declared_json) === ""
      ? null
      : (() => { try { return JSON.parse(String(task?.declared_json)) as unknown; } catch { return null; } })();
    if (declared !== null && typeof declared === "object" && !Array.isArray(declared) &&
        (declared as Record<string, unknown>)["kind"] === "agenda") {
      return "agenda_create";
    }
  } catch {
    // 读不到任务声明就不是 agenda 卡。
  }
  return null;
}

export interface ForwardResult {
  status: number;
  body: Record<string, unknown>;
  /** 网关已落账时补一条 decisions；本地回退和 4xx/5xx 都不补。 */
  record?: { answer: "agree" | "reject"; decidedBy: DecidedBy };
}

function recordOf(decision: ApprovalDecision, decidedBy: DecidedBy): ForwardResult["record"] {
  return { answer: decision === "approved" ? "agree" : "reject", decidedBy };
}

/** 网关响应 → 桥响应，不透传。decided 优先于 ok/changed。 */
export function mapForwardResponse(input: {
  response: DecideForwardResponse;
  approval: ApprovalRow;
  decision: ApprovalDecision;
  decidedBy: DecidedBy;
}): ForwardResult {
  const { response, approval, decision, decidedBy } = input;
  const body = response.body ?? {};
  const title = String(approval.title ?? "");
  const decided = body["decided"];
  if (decided !== null && typeof decided === "object" && !Array.isArray(decided)) {
    const rec = decided as Record<string, unknown>;
    // 第一张卡（提案 → 补丁）还没到「上机」这一步，别套 deploy_* 的帽子和字段：
    // 2026-12-15 之前第一张卡的回调恒回 null，这条分支只有上机卡走过。
    const isProposalCard = String(approval.subject_key ?? "").startsWith("self_proposal:");
    if (rec["ok"] === false) {
      const reason = String(rec["reason"] ?? "网关没给原因");
      return {
        status: 200,
        body: {
          ok: false,
          error: isProposalCard ? "patch_failed" : "deploy_failed",
          message: reason,
          title,
        },
        record: recordOf(decision, decidedBy),
      };
    }
    if (rec["ok"] === true) {
      return {
        status: 200,
        body: isProposalCard
          ? { ok: true, decision: "agree", title, patch_ready: true }
          : { ok: true, decision: "agree", title, deployed: true },
        record: recordOf(decision, decidedBy),
      };
    }
  }
  if (response.status >= 400 && response.status < 500) {
    return {
      status: response.status,
      body: {
        ok: false,
        error: String(body["error"] ?? "gateway_rejected"),
        message: String(body["message"] ?? `HTTP ${response.status}`),
        title,
      },
    };
  }
  if (response.status >= 500) {
    return {
      status: response.status,
      body: { ok: false, error: "gateway_error", message: String(body["message"] ?? "网关没回成"), title },
    };
  }
  if (body["ok"] === false && body["error"] === "already_decided") {
    return {
      status: 200,
      body: { ok: false, error: "already_decided", message: "已经处理过了", title },
    };
  }
  if (body["changed"] === false || body["ok"] === false) {
    return {
      status: 200,
      body: { ok: false, error: "already_decided", message: "已经处理过了", title },
    };
  }
  const status = String(body["approval"] && typeof body["approval"] === "object"
    ? (body["approval"] as Record<string, unknown>)["status"] ?? approval.status
    : approval.status);
  return {
    status: 200,
    body: {
      ok: true,
      decision: status === "rejected" ? "reject" : "agree",
      title: String((body["approval"] && typeof body["approval"] === "object"
        ? (body["approval"] as Record<string, unknown>)["title"] : undefined) ?? approval.title ?? ""),
    },
    record: recordOf(decision, decidedBy),
  };
}

/** 传输异常后先读账本：已落账就按账本结论回，绝不说「没生效」。 */
export function responseFromApprovalRow(
  row: ApprovalRow,
  message?: string,
  decidedBy: DecidedBy = "dsbot",
): ForwardResult {
  const title = String(row.title ?? "");
  switch (row.status) {
    case "approved":
    case "executing":
    case "executed":
      return { status: 200, body: { ok: true, decision: "agree", title }, record: { answer: "agree", decidedBy } };
    case "rejected":
      return { status: 200, body: { ok: true, decision: "reject", title }, record: { answer: "reject", decidedBy } };
    case "expired":
      return { status: 200, body: { ok: true, decision: "expired", title }, record: { answer: "reject", decidedBy } };
    default: {
      // 状态给用户看要成人话：已撤销（任务取消时撤的）不能原样甩出去。
      // 用查表而不是字面量比较：这里的 row.status 类型比账本的实际取值窄。
      const labels: Record<string, string> = { revoked: "已撤销", executed: "已执行过", failed: "没执行成" };
      const label = labels[String(row.status)] ?? `已经是 ${String(row.status)}`;
      return {
        status: 200,
        body: {
          ok: false,
          error: "already_decided",
          message: message ?? `批单 ${row.id} ${label}，没有重复记账`,
          title,
        },
      };
    }
  }
}

/** 转发成功后补一条 decisions；固定 id + 插前查，重复点不重复插。 */
export function recordForwardDecision(
  db: LedgerDb,
  approval: ApprovalRow,
  answer: "agree" | "reject",
  decidedBy: DecidedBy,
): void {
  try {
    const id = `dec_${approval.id}`;
    const hit = db.prepare("SELECT 1 FROM decisions WHERE id = ?").get(id);
    if (hit !== undefined) return;
    recordDecision(db, {
      id,
      task_id: String(approval.task_id ?? ""),
      question: approvalSummaryText(approval),
      answer,
      decided_by: decidedBy,
    });
  } catch {
    // 审批已经落账，追溯行写失败不回滚。
  }
}

/** 生产入口用：按 forwardToGateway 的口径带网关 token + 桥 token。 */
export function createGatewayApprovalDecideForward(opts: {
  paths: DotPaths;
  fetchImpl?: typeof fetch;
  gatewayToken?: string | null;
  bridgeToken?: string | null;
  timeoutMs?: number;
}): DecideForward {
  const gateway = (process.env.DOT_GATEWAY_URL ?? "http://127.0.0.1:18789").replace(/\/$/, "");
  const cache = opts.gatewayToken === undefined ? new GatewayTokenCache(opts.paths.configPath) : null;
  const bridgeTokenFromFile = (): string | null => {
    if (opts.bridgeToken !== undefined) return opts.bridgeToken;
    try {
      return readFileSync(opts.paths.tokenPath, "utf8").trim() || null;
    } catch {
      return null;
    }
  };
  const fetchImpl = opts.fetchImpl ?? fetch;
  return async (input) => {
    const gatewayToken = opts.gatewayToken === undefined ? cache?.get().token ?? null : opts.gatewayToken;
    const bridgeToken = bridgeTokenFromFile();
    if (gatewayToken === null || gatewayToken === "") throw new Error("网关 token 读不到");
    if (bridgeToken === null || bridgeToken === "") throw new Error("桥 token 读不到");
    const res = await fetchImpl(
      `${gateway}/dot/bridge/v1/approvals/${encodeURIComponent(input.id)}/decide`,
      {
        method: "POST",
        signal: AbortSignal.timeout(opts.timeoutMs ?? 45 * 60 * 1000),
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${gatewayToken}`,
          "x-dot-bridge-token": bridgeToken,
        },
        body: JSON.stringify({
          decision: input.decision,
          decided_by: input.decidedBy,
          note: `飞书审批转发（${input.decidedBy}）`,
        }),
      },
    );
    const text = await res.text();
    let body: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(text);
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        body = parsed as Record<string, unknown>;
      }
    } catch {
      // 非 JSON 按空 body 处理，映射层给通用错误。
    }
    return { status: res.status, body };
  };
}
