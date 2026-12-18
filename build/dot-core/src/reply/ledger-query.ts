/**
 * src/reply/ledger-query.ts —— 给只回答通道挂的「查账本」只读工具。
 *
 * 只读大脑账本：tasks 列最近任务、task 看某个任务的进度卡。
 * 不建任务、不改状态、不出审批卡、不写任何行——写操作照旧走工人任务 + 审批。
 * 数据源与工人/桥读的是同一本账本（LedgerDb）；run 永不抛，失败折成「账本查询失败：…」。
 */

import type { LedgerDb } from "../ledger/index.ts";
import { listTasks, readTaskView, renderProgressCard } from "../ledger/index.ts";
import type { ReplyToolRunner } from "./index.ts";

export const LEDGER_QUERY_TOOL_NAME = "query_ledger";

export const LEDGER_QUERY_ACTIONS = ["tasks", "task"] as const;

const LEDGER_QUERY_TOOL_DEF = {
  type: "function",
  function: {
    name: LEDGER_QUERY_TOOL_NAME,
    description:
      "查大脑账本里的任务清单和进度（只读，不建任务不改状态）。" +
      "动作：tasks=最近任务列表（可带 limit 1..30，默认 10）；" +
      "task=某个任务的进度（要 short 短号或 task_id，短号是 # 后面那一段）。",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: [...LEDGER_QUERY_ACTIONS], description: "tasks/task" },
        limit: { type: "number", description: "tasks 返回条数，默认 10，最多 30" },
        short: { type: "string", description: "task 必填：任务短号（# 后面的 8 位）或任务号前缀" },
        task_id: { type: "string", description: "task 用：完整任务号（与 short 二选一）" },
      },
      required: ["action"],
    },
  },
};

export interface LedgerQueryToolOptions {
  db: LedgerDb;
}

function shortOf(id: string): string {
  return id.startsWith("task_") ? id.slice(5, 13) : id.slice(0, 8);
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function positiveLimit(value: unknown, fallback: number, max: number): number {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) && n > 0 ? Math.max(1, Math.min(max, Math.floor(n))) : fallback;
}

export function createLedgerQueryToolRunner(opts: LedgerQueryToolOptions): ReplyToolRunner {
  const db = opts.db;

  function tasks(raw: Record<string, unknown>): string {
    const limit = positiveLimit(raw["limit"], 10, 30);
    const rows = listTasks(db, { parent_id: null, limit, orderBy: "updated_at" });
    if (rows.length === 0) return "账本里还没有任务。";
    const lines = rows.map((t) => {
      const intent = String(t.intent ?? "").replace(/\s+/g, " ").trim().slice(0, 60);
      const at = String(t.updated_at ?? "").slice(0, 16).replace("T", " ");
      return `· #${shortOf(String(t.id))} ${String(t.state)} ${intent}${at === "" ? "" : `（${at}）`}`;
    });
    return `最近 ${rows.length} 个任务：\n${lines.join("\n")}`;
  }

  function task(raw: Record<string, unknown>): string {
    const asked = String(raw["task_id"] ?? raw["short"] ?? "").replace(/^#/, "").trim().toLowerCase();
    if (asked === "") return "账本查询失败：task 要 short 短号或 task_id。";
    const rows = db
      .prepare("SELECT id FROM tasks WHERE id = ? OR id LIKE ? ORDER BY updated_at DESC LIMIT 5")
      .all(asked, asked.startsWith("task_") ? `${asked}%` : `task_${asked}%`) as unknown as Array<{ id: string }>;
    if (rows.length === 0) return `账本查询失败：没找到任务 #${shortOf(asked)}。`;
    if (rows.length > 1) {
      const list = rows.map((r) => `#${shortOf(r.id)}`).join("、");
      return `账本查询失败：#${shortOf(asked)} 撞号（${list}），说具体点再查。`;
    }
    try {
      const view = readTaskView(db, rows[0]!.id);
      return `#${shortOf(rows[0]!.id)} ${view.stateLabel}\n${renderProgressCard(view)}`;
    } catch (err) {
      if ((err as { code?: string })?.code === "task_not_found") return `账本查询失败：没找到任务 #${shortOf(asked)}。`;
      throw err;
    }
  }

  return {
    tools: [LEDGER_QUERY_TOOL_DEF],
    async run(name: string, argumentsJson: string): Promise<string> {
      if (name !== LEDGER_QUERY_TOOL_NAME) return `没有这个工具：${name}`;
      let raw: Record<string, unknown>;
      try {
        const parsed: unknown = JSON.parse(argumentsJson === "" ? "{}" : argumentsJson);
        raw = asRecord(parsed);
      } catch {
        return "账本查询失败：参数不是合法 JSON。";
      }
      const action = typeof raw["action"] === "string" ? raw["action"].trim().toLowerCase() : "";
      if (!(LEDGER_QUERY_ACTIONS as readonly string[]).includes(action)) {
        return "账本查询失败：query_ledger 只读，动作只能是 tasks/task；改账本走工人任务与审批。";
      }
      try {
        return action === "tasks" ? tasks(raw) : task(raw);
      } catch (err) {
        return `账本查询失败：${err instanceof Error ? err.message : String(err)}`;
      }
    },
  };
}
