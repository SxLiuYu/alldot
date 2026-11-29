#!/usr/bin/env node
/**
 * build/tools/daily-report.mjs —— 账本日报：真实使用阶段（dogfooding）的数据面。
 *
 * 从账本（node:sqlite 只读）汇总最近 N 天：
 * - 任务：每日新建 / done / failed / awaiting_approval，成功率
 * - 步骤与花费：spend_ledger 的 token 合计（按日）
 * - 新能力观测：context_compacted / context_microcompacted / 后台子代理 /
 *   injection_suspected 的计数（0 也列出来，证明「没发生」也是被观测的）
 * - 失败原因 Top：state_reason 聚合，只看 failed
 *
 * 用法：node build/tools/daily-report.mjs [--days 7] [--db <路径>] [--json]
 * 只读打开账本；不写任何文件。
 */

import { readFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

const DEFAULT_DB = join(homedir(), ".allbot", "dot", "ledger", "dot.db");

function parseArgv(argv) {
  const out = { days: 7, db: DEFAULT_DB, json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--days") out.days = Math.max(1, Number.parseInt(argv[++i] ?? "7", 10) || 7);
    else if (arg.startsWith("--days=")) out.days = Math.max(1, Number.parseInt(arg.slice(7), 10) || 7);
    else if (arg === "--db") out.db = argv[++i] ?? out.db;
    else if (arg.startsWith("--db=")) out.db = arg.slice(5);
    else if (arg === "--json") out.json = true;
    else {
      console.error(`未知参数：${arg}`);
      process.exit(2);
    }
  }
  return out;
}

function dayBounds(days, now = new Date()) {
  const bounds = [];
  for (let offset = days - 1; offset >= 0; offset -= 1) {
    const day = new Date(now);
    day.setDate(day.getDate() - offset);
    const start = new Date(day.getFullYear(), day.getMonth(), day.getDate());
    const end = new Date(start);
    end.setDate(end.getDate() + 1);
    bounds.push({
      key: `${String(start.getMonth() + 1).padStart(2, "0")}-${String(start.getDate()).padStart(2, "0")}`,
      start: start.toISOString(),
      end: end.toISOString(),
    });
  }
  return bounds;
}

export function buildDailyReport(dbPath, { days = 7, now = new Date() } = {}) {
  if (!existsSync(dbPath)) {
    return { ok: false, error: `账本不存在：${dbPath}`, markdown: `账本不存在：${dbPath}`, days, data: null };
  }
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
  } catch (error) {
    return { ok: false, error: `账本打不开：${error.message}`, markdown: `账本打不开：${error.message}`, days, data: null };
  }

  try {
    const bounds = dayBounds(days, now);
    const perDay = [];
    const eventTotals = {
      context_compacted: 0,
      context_microcompacted: 0,
      local_subagent_started: 0,
      local_subagent_completed: 0,
      injection_suspected: 0,
    };
    const failures = new Map();
    let totalTokens = 0;
    let totalDone = 0;
    let totalFailed = 0;

    for (const bound of bounds) {
      const tasks = db
        .prepare("SELECT state, COUNT(*) AS n FROM tasks WHERE created_at >= ? AND created_at < ? GROUP BY state")
        .all(bound.start, bound.end);
      const byState = {};
      for (const row of tasks) byState[row.state] = Number(row.n);
      const done = byState.done ?? 0;
      const failed = byState.failed ?? 0;
      const created = Object.values(byState).reduce((sum, n) => sum + n, 0);
      const tokens = db
        .prepare("SELECT COALESCE(SUM(input_tokens),0) AS tin, COALESCE(SUM(output_tokens),0) AS tout FROM spend_ledger WHERE created_at >= ? AND created_at < ?")
        .get(bound.start, bound.end);
      const events = db
        .prepare("SELECT type, COUNT(*) AS n FROM events WHERE ts >= ? AND ts < ? GROUP BY type")
        .all(bound.start, bound.end);
      const eventCounts = {};
      for (const row of events) {
        if (row.type in eventTotals) {
          eventTotals[row.type] += Number(row.n);
          eventCounts[row.type] = Number(row.n);
        }
      }
      totalDone += done;
      totalFailed += failed;
      totalTokens += Number(tokens.tin) + Number(tokens.tout);
      perDay.push({
        day: bound.key,
        created,
        done,
        failed,
        awaiting: byState.awaiting_approval ?? 0,
        tokens: Number(tokens.tin) + Number(tokens.tout),
        ...eventCounts,
      });
      const failedRows = db
        .prepare("SELECT intent, state_reason FROM tasks WHERE state = 'failed' AND created_at >= ? AND created_at < ?")
        .all(bound.start, bound.end);
      for (const row of failedRows) {
        const reason = String(row.state_reason ?? row.intent ?? "未写原因").slice(0, 120);
        failures.set(reason, (failures.get(reason) ?? 0) + 1);
      }
    }

    const settled = totalDone + totalFailed;
    const successRate = settled === 0 ? null : Math.round((totalDone / settled) * 100);
    const topFailures = [...failures.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5);
    const data = {
      db: dbPath,
      days,
      perDay,
      totals: { done: totalDone, failed: totalFailed, tokens: totalTokens, successRate, settled },
      eventTotals,
      topFailures: topFailures.map(([reason, count]) => ({ reason, count })),
    };

    const md = [];
    md.push(`# alldot 日报（最近 ${days} 天）`);
    md.push("");
    md.push("| 日期 | 新建 | done | failed | 等人 | tokens | 压缩 | 后台子代理 |");
    md.push("|---|---:|---:|---:|---:|---:|---:|---:|");
    for (const day of perDay) {
      const subagents = (day.local_subagent_started ?? 0);
      const compactions = (day.context_compacted ?? 0) + (day.context_microcompacted ?? 0);
      md.push(`| ${day.day} | ${day.created} | ${day.done} | ${day.failed} | ${day.awaiting} | ${day.tokens} | ${compactions} | ${subagents} |`);
    }
    md.push("");
    md.push(
      `合计：done ${totalDone} / failed ${totalFailed}` +
        (successRate === null ? "（这期间没有已完结任务）" : `，成功率 ${successRate}%`) +
        `；token 合计 ${totalTokens}。`,
    );
    md.push("");
    md.push(
      `新能力观测：上下文压缩 ${eventTotals.context_compacted} 次、microcompact ${eventTotals.context_microcompacted} 次、` +
        `后台子代理派出 ${eventTotals.local_subagent_started} 个（完成 ${eventTotals.local_subagent_completed}）、` +
        `注入话术命中 ${eventTotals.injection_suspected} 次。`,
    );
    if (topFailures.length > 0) {
      md.push("");
      md.push("失败原因 Top：");
      for (const [reason, count] of topFailures) md.push(`- ${count} 次：${reason}`);
    }
    return { ok: true, markdown: md.join("\n"), days, data };
  } finally {
    db?.close();
  }
}

function main() {
  const args = parseArgv(process.argv.slice(2));
  if (!existsSync(args.db)) {
    console.error(`账本不存在：${args.db}（首次使用还没有账本时，日报没有数据可汇总）`);
    process.exit(0);
  }
  const report = buildDailyReport(args.db, { days: args.days });
  if (!report.ok) {
    console.error(report.error);
    process.exit(1);
  }
  if (args.json) console.log(JSON.stringify(report.data, null, 2));
  else console.log(report.markdown);
}

const isDirectRun = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isDirectRun) main();
