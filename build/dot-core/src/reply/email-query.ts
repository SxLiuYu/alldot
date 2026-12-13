/**
 * src/reply/email-query.ts —— 给只回答通道挂的「查邮箱」只读工具。
 *
 * 复用 hands/email.ts 的 createEmailRunner（helper 子进程，凭据只在子进程里读
 * ~/.allbot/dot/email.json，不进参数、不进账本）。动作只有 EMAIL_READONLY_ACTIONS
 * 的三件：accounts / list / read；send 不在工具定义里，叫了也拒（发邮件走工人任务 + 审批）。
 *
 * run 永不抛：helper 失败 / 超时 / 参数不对一律折成「邮箱查询失败：…」回喂。
 * helper 超时按 20 秒算（比手的 30 秒短：直答通道不能干等），失败不重试（重试只会更长）。
 */

import { statSync } from "node:fs";

import type { ReplyToolRunner, SourceFetch } from "./index.ts";
import {
  createEmailRunner,
  EMAIL_CREDENTIALS_PATH,
  filterEmailParams,
  normalizeEmailAction,
  validateEmailRequest,
  type EmailAction,
  type HelperOutcome,
} from "../hands/email.ts";

export const EMAIL_QUERY_TOOL_NAME = "query_email";

/** 只回答通道允许的动作：EMAIL_READONLY_ACTIONS 原样（accounts/list/read），不含 send。 */
export const EMAIL_QUERY_ACTIONS = ["accounts", "list", "read"] as const;

const EMAIL_QUERY_TOOL_DEF = {
  type: "function",
  function: {
    name: EMAIL_QUERY_TOOL_NAME,
    description:
      "查邮箱（只读）：accounts=已配置的账号、list=收件列表（可只列未读/按日期）、read=按 uid 读正文（先 list 拿 uid）。",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: [...EMAIL_QUERY_ACTIONS], description: "accounts/list/read" },
        account: { type: "string", description: "账号键或公司/个人这类叫法；不写用默认账号" },
        folder: { type: "string", description: "文件夹，默认 INBOX" },
        limit: { type: "number", description: "list 条数，默认 10" },
        unread_only: { type: "boolean", description: "只要未读" },
        since: { type: "string", description: "起始日期 YYYY-MM-DD（含当天）" },
        before: { type: "string", description: "截止日期 YYYY-MM-DD（不含当天）" },
        uid: { type: "string", description: "read 必填：list 里那条的 uid" },
        peek: { type: "boolean", description: "只读正文不标已读" },
      },
      required: ["action"],
    },
  },
};

export interface EmailQueryToolOptions {
  /** 凭据文件（默认 ~/.allbot/dot/email.json）；文件不在就不挂。 */
  configPath?: string;
  /** helper 超时，默认 20 秒。 */
  timeoutMs?: number;
  /** 测试用：替掉 helper 子进程。 */
  runHelper?: (args: string[]) => Promise<HelperOutcome>;
}

function fileExists(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function accountLabel(out: HelperOutcome): string {
  const label = typeof out["account_label"] === "string" ? out["account_label"].trim() : "";
  if (label !== "") return label;
  const account = typeof out["account"] === "string" ? out["account"].trim() : "";
  return account !== "" ? account : "默认账号";
}

function formatOutcome(action: EmailAction, out: HelperOutcome): string {
  if (action === "accounts") {
    const rows = Array.isArray(out["accounts"]) ? out["accounts"] : [];
    if (rows.length === 0) return "没有配置邮箱账号。";
    const lines = rows.map((item) => {
      const row = item !== null && typeof item === "object" ? (item as Record<string, unknown>) : {};
      const address = String(row["address"] ?? "");
      return `· ${String(row["id"] ?? "?")}｜${String(row["label"] ?? "?")}${address !== "" ? `｜${address}` : ""}${row["default"] === true ? "｜默认" : ""}`;
    });
    return `已配置 ${rows.length} 个邮箱账号：\n${lines.join("\n")}`;
  }
  if (action === "list") {
    const messages = Array.isArray(out["messages"]) ? out["messages"] : [];
    const folder = String(out["folder"] ?? "INBOX");
    if (messages.length === 0) return `${accountLabel(out)} 的 ${folder} 里没有邮件。`;
    const lines = messages.map((m) => {
      const row = m !== null && typeof m === "object" ? (m as Record<string, unknown>) : {};
      const from = Array.isArray(row["from"]) ? (row["from"] as unknown[]).join("、") : String(row["from"] ?? "?");
      return `· uid ${String(row["uid"] ?? "?")}｜${String(row["subject"] ?? "(无主题)")}｜${from}｜${String(row["date"] ?? "?")}｜${row["seen"] === true ? "已读" : "未读"}`;
    });
    return `${accountLabel(out)} 的 ${folder} 有 ${messages.length} 封：\n${lines.join("\n")}`;
  }
  const body = typeof out["body"] === "string" ? out["body"] : "";
  const from = Array.isArray(out["from"]) ? (out["from"] as unknown[]).join("、") : String(out["from"] ?? "?");
  return (
    `${accountLabel(out)}｜uid ${String(out["uid"] ?? "?")}｜${String(out["subject"] ?? "")}\n` +
    `发件人：${from}\n---\n${body === "" ? "(正文为空)" : body.slice(0, 1500)}\n---` +
    (out["truncated"] === true || body.length > 1500 ? "\n（正文太长，已截短）" : "")
  );
}

/** 一条收件列表的结构化结果（D12 待办收集用；只判主题/发件人/日期，不读正文）。 */
export interface EmailMessageRow {
  uid: string;
  subject: string;
  from: string[];
  date: string;
  seen: boolean;
  accountLabel: string;
  folder: string;
}

export interface EmailListOptions {
  configPath?: string;
  timeoutMs?: number;
  runHelper?: (args: string[]) => Promise<HelperOutcome>;
  /** 起始日期 YYYY-MM-DD（含当天）。 */
  since?: string;
  /** 条数，默认与上限都是 50（helper 的 MAX_LIST_LIMIT）。 */
  limit?: number;
  account?: string;
  folder?: string;
}

/**
 * 结构化取邮箱列表（D12）：与 query_email 同一个 runner、同一份凭据、同一个 20s 超时，
 * 只是不拼成人看的文本。凭据文件不在 → not_configured（与工具「文件不在就不挂」同口径）；
 * helper 失败/参数不对 → failed。调用方（待办收集器）负责超时与结构判定。
 */
export async function listEmailMessages(opts: EmailListOptions = {}): Promise<SourceFetch<EmailMessageRow>> {
  const configPath = opts.configPath ?? EMAIL_CREDENTIALS_PATH;
  if (!fileExists(configPath)) {
    return { ok: false, status: "not_configured", detail: `邮箱凭据文件不在（${configPath}）` };
  }
  const runner = createEmailRunner({
    configPath,
    ...(opts.timeoutMs === undefined ? { timeoutMs: 20_000 } : { timeoutMs: opts.timeoutMs }),
    retryBackoffMs: 0,
    ...(opts.runHelper === undefined ? {} : { runHelper: opts.runHelper }),
  });
  const params = filterEmailParams("list", {
    ...(opts.since === undefined ? {} : { since: opts.since }),
    limit: opts.limit ?? 50,
    ...(opts.account === undefined ? {} : { account: opts.account }),
    ...(opts.folder === undefined ? {} : { folder: opts.folder }),
  });
  const bad = validateEmailRequest("list", params);
  if (bad !== null) return { ok: false, status: "failed", detail: bad.text };
  try {
    const out = await runner("list", params);
    if (out.ok !== true) {
      const detail = typeof out.message === "string" && out.message !== "" ? out.message : String(out.error ?? "原因不明");
      return { ok: false, status: "failed", detail };
    }
    const rows = Array.isArray(out["messages"]) ? out["messages"] : [];
    const label = accountLabel(out);
    const folder = String(out["folder"] ?? params.folder ?? "INBOX");
    const items: EmailMessageRow[] = [];
    for (const item of rows) {
      const row = item !== null && typeof item === "object" ? (item as Record<string, unknown>) : {};
      const uid = String(row["uid"] ?? "").trim();
      if (uid === "") continue;
      const from = Array.isArray(row["from"])
        ? (row["from"] as unknown[]).map((v) => String(v)).filter((v) => v !== "")
        : String(row["from"] ?? "") === ""
          ? []
          : [String(row["from"])];
      items.push({
        uid,
        subject: String(row["subject"] ?? ""),
        from,
        date: String(row["date"] ?? ""),
        seen: row["seen"] === true,
        accountLabel: label,
        folder,
      });
    }
    return { ok: true, items };
  } catch (err) {
    return { ok: false, status: "failed", detail: err instanceof Error ? err.message : String(err) };
  }
}

/** 依赖（凭据文件在）不满足返回 undefined：接线按「谁齐挂谁」聚合。 */
export function createEmailQueryToolRunner(opts: EmailQueryToolOptions = {}): ReplyToolRunner | undefined {
  const configPath = opts.configPath ?? EMAIL_CREDENTIALS_PATH;
  if (!fileExists(configPath)) return undefined;
  const runner = createEmailRunner({
    configPath,
    ...(opts.timeoutMs === undefined ? { timeoutMs: 20_000 } : { timeoutMs: opts.timeoutMs }),
    // 直答不等重试：失败折文本，让模型照实说取不到。
    retryBackoffMs: 0,
    ...(opts.runHelper === undefined ? {} : { runHelper: opts.runHelper }),
  });

  return {
    tools: [EMAIL_QUERY_TOOL_DEF],
    async run(name: string, argumentsJson: string): Promise<string> {
      if (name !== EMAIL_QUERY_TOOL_NAME) return `没有这个工具：${name}`;
      let raw: Record<string, unknown>;
      try {
        const parsed: unknown = JSON.parse(argumentsJson === "" ? "{}" : argumentsJson);
        raw = parsed !== null && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
      } catch {
        return "邮箱查询失败：参数不是合法 JSON。";
      }
      const normalized = normalizeEmailAction(raw["action"]);
      if (normalized === null || !(EMAIL_QUERY_ACTIONS as readonly string[]).includes(normalized)) {
        return "邮箱查询失败：query_email 只读，动作只能是 accounts/list/read；发邮件走工人任务。";
      }
      const action = normalized as EmailAction;
      const params = filterEmailParams(action, raw);
      const bad = validateEmailRequest(action, params);
      if (bad !== null) return `邮箱查询失败：${bad.text}`;
      try {
        const out = await runner(action, params);
        if (out.ok !== true) {
          const detail = typeof out.message === "string" && out.message !== "" ? out.message : String(out.error ?? "原因不明");
          return `邮箱查询失败：${detail}`;
        }
        return formatOutcome(action, out);
      } catch (err) {
        return `邮箱查询失败：${err instanceof Error ? err.message : String(err)}`;
      }
    },
  };
}
