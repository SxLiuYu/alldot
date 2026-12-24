#!/usr/bin/env node
/**
 * build/tools/jarvis-pending.mjs —— 「需要你」的当前清单（只读账本）。
 *
 * 给 Charlie / 定时任务 / 人 一条命令看现在卡在谁那里：
 * - 等你点头的审批（pending，按等待时长排序，带到期时间）
 * - 等人处理的根任务（awaiting_approval / paused，带原因）
 * - 正在跑 / 排队的根任务
 *
 * 用法：node build/tools/jarvis-pending.mjs [--db <路径>] [--json] [--limit 10]
 * 只读打开账本；不给 --db 用 ~/.allbot/dot/ledger/dot.db。
 */
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const DEFAULT_DB = join(homedir(), ".allbot", "dot", "ledger", "dot.db");

function parseArgv(argv) {
  const out = { db: DEFAULT_DB, json: false, limit: 10 };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--db") out.db = argv[++i] ?? out.db;
    else if (arg.startsWith("--db=")) out.db = arg.slice(5);
    else if (arg === "--json") out.json = true;
    else if (arg === "--limit") out.limit = Math.max(1, Number.parseInt(argv[++i] ?? "10", 10) || 10);
    else if (arg.startsWith("--limit=")) out.limit = Math.max(1, Number.parseInt(arg.slice(8), 10) || 10);
    else {
      console.error(`未知参数：${arg}`);
      process.exit(2);
    }
  }
  return out;
}

function ageHours(iso, now) {
  const ms = now.getTime() - Date.parse(String(iso ?? ""));
  return Number.isFinite(ms) && ms >= 0 ? Math.round((ms / 3600_000) * 10) / 10 : null;
}

function shortId(id) {
  const s = String(id ?? "");
  return s.startsWith("task_") ? s.slice(5, 13) : s.startsWith("apv_") ? s.slice(4, 12) : s.slice(0, 8);
}

function compact(text, n = 60) {
  return String(text ?? "").replace(/\s+/g, " ").trim().slice(0, n);
}

export function buildPending(db, { now = new Date(), limit = 10 } = {}) {
  const approvals = db
    .prepare(
      "SELECT id, task_id, tier, title, status, created_at, pending_until FROM approvals WHERE status = 'pending' ORDER BY created_at ASC LIMIT ?",
    )
    .all(limit)
    .map((a) => ({
      id: String(a.id),
      short_id: shortId(a.id),
      task_id: a.task_id == null ? null : String(a.task_id),
      tier: Number(a.tier),
      title: compact(a.title, 80),
      created_at: String(a.created_at),
      pending_until: String(a.pending_until),
      waiting_hours: ageHours(a.created_at, now),
    }));
  const waiting = db
    .prepare(
      "SELECT id, state, intent, state_reason, blocked_on_json, updated_at FROM tasks WHERE parent_id IS NULL AND state IN ('awaiting_approval','paused') ORDER BY updated_at ASC LIMIT ?",
    )
    .all(limit)
    .map((t) => ({
      id: String(t.id),
      short_id: shortId(t.id),
      state: String(t.state),
      intent: compact(t.intent, 80),
      reason: compact(t.state_reason ?? "", 120),
      updated_at: String(t.updated_at),
      waiting_hours: ageHours(t.updated_at, now),
    }));
  const active = db
    .prepare(
      "SELECT id, state, intent, updated_at FROM tasks WHERE parent_id IS NULL AND state IN ('running','queued') ORDER BY CASE state WHEN 'running' THEN 0 ELSE 1 END, updated_at ASC LIMIT ?",
    )
    .all(limit)
    .map((t) => ({
      id: String(t.id),
      short_id: shortId(t.id),
      state: String(t.state),
      intent: compact(t.intent, 80),
      updated_at: String(t.updated_at),
      running_hours: ageHours(t.updated_at, now),
    }));
  return {
    generated_at: now.toISOString(),
    approvals,
    waiting_tasks: waiting,
    active_tasks: active,
    counts: {
      approvals: approvals.length,
      waiting_tasks: waiting.length,
      active_tasks: active.length,
    },
  };
}

export function formatPendingMarkdown(r) {
  const lines = [`# 需要你（${r.generated_at.slice(0, 16).replace("T", " ")}）`, ""];
  if (r.counts.approvals === 0 && r.counts.waiting_tasks === 0 && r.counts.active_tasks === 0) {
    lines.push("现在没有要你点头的事，也没有在跑的任务。");
    return lines.join("\n");
  }
  if (r.approvals.length > 0) {
    lines.push(`## 等你点头（${r.counts.approvals}）`);
    for (const a of r.approvals) {
      const wait = a.waiting_hours === null ? "" : `，已等 ${a.waiting_hours}h`;
      lines.push(`- #${a.short_id} [第${a.tier}档] ${a.title}（到期 ${a.pending_until.slice(0, 16).replace("T", " ")}${wait}）`);
    }
    lines.push("");
  }
  if (r.waiting_tasks.length > 0) {
    lines.push(`## 卡住等人（${r.counts.waiting_tasks}）`);
    for (const t of r.waiting_tasks) {
      const wait = t.waiting_hours === null ? "" : `，已等 ${t.waiting_hours}h`;
      lines.push(`- #${t.short_id} ${t.state} ${t.intent}${t.reason === "" ? "" : `（${t.reason}）`}${wait}`);
    }
    lines.push("");
  }
  if (r.active_tasks.length > 0) {
    lines.push(`## 正在办（${r.counts.active_tasks}）`);
    for (const t of r.active_tasks) lines.push(`- #${t.short_id} ${t.state} ${t.intent}`);
    lines.push("");
  }
  return lines.join("\n").trimEnd();
}

export function main(argv = process.argv.slice(2), io = console) {
  const opts = parseArgv(argv);
  if (!existsSync(opts.db)) {
    io.error(`账本不存在：${opts.db}`);
    return 1;
  }
  const db = new DatabaseSync(opts.db, { readOnly: true });
  try {
    const report = buildPending(db, { limit: opts.limit });
    if (opts.json) io.log(JSON.stringify(report, null, 2));
    else io.log(formatPendingMarkdown(report));
    return 0;
  } finally {
    try {
      db.close();
    } catch {
      // 关不上不影响输出
    }
  }
}

if (process.argv[1] && import.meta.url === new URL(`file:///${process.argv[1].replace(/\\/g, "/")}`).href) {
  process.exit(main());
}
