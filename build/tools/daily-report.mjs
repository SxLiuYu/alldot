#!/usr/bin/env node
/**
 * build/tools/daily-report.mjs —— 账本日报：真实使用阶段（dogfooding）的数据面。
 *
 * 从账本（node:sqlite 只读）汇总最近 N 天：
 * - 任务：每日新建 / done / failed / awaiting_approval，成功率
 * （done/failed 按 updated_at 归属日期，created 按 created_at；--complete-days 时
 * 统计完整的自然日窗口，例如 --days 1 --complete-days 为昨天 00:00 到今天 00:00）
 * - 花费：spend_ledger 的 token 合计（按日）
 * - 新能力观测：context_compacted / context_microcompacted / 后台子代理 /
 *   injection_suspected 的计数（0 也列出来，证明「没发生」也是被观测的）；
 *   其他事件类型不丢，归入 other_events
 * - 失败原因 Top：state_reason 聚合，只看 failed（按 updated_at 归属日期）
 *
 * 用法：node build/tools/daily-report.mjs [--days 7] [--complete-days] [--db <路径>] [--json] [--save] [--push-feishu [地址]]
 * 只读打开账本；--save 把日报存到 ~/.allbot/dot/reports/<日期>.md（定时任务用）；
 * --push-feishu 把日报推到飞书群机器人（webhook 地址优先用参数，
 * 没给就读 dot-core 配置里的 notify.feishu_webhook），发送格式与桥的推送完全一致。
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { PROGRESS_STALL_LIMIT } from "../dot-core/src/progress/index.ts";

const DEFAULT_DB = join(homedir(), ".allbot", "dot", "ledger", "dot.db");

function parseArgv(argv, env = process.env, homeDir = homedir()) {
  const out = { days: 7, completeDays: false, db: DEFAULT_DB, json: false, save: false, pushFeishu: env.FEISHU_WEBHOOK ?? "" };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--days") out.days = Math.max(1, Number.parseInt(argv[++i] ?? "7", 10) || 7);
    else if (arg.startsWith("--days=")) out.days = Math.max(1, Number.parseInt(arg.slice(7), 10) || 7);
    else if (arg === "--complete-days") out.completeDays = true;
    else if (arg === "--db") out.db = argv[++i] ?? out.db;
    else if (arg.startsWith("--db=")) out.db = arg.slice(5);
    else if (arg === "--json") out.json = true;
    else if (arg === "--save") out.save = true;
    else if (arg === "--push-feishu") out.pushFeishu = argv[++i] ?? "";
    else if (arg.startsWith("--push-feishu=")) out.pushFeishu = arg.slice(15);
    else {
      console.error(`未知参数：${arg}`);
      process.exit(2);
    }
  }
  if (out.pushFeishu === "") out.pushFeishu = readDotConfigFeishuWebhook(homeDir);
  return out;
}

function readDotConfigFeishuWebhook(homeDir = homedir()) {
  const path = join(homeDir, ".allbot", "dot", "config.json");
  try {
    if (!existsSync(path)) return "";
    const config = JSON.parse(readFileSync(path, "utf8"));
    const webhook = config?.notify?.feishu_webhook;
    return typeof webhook === "string" ? webhook.trim() : "";
  } catch {
    return "";
  }
}

function dayBounds(days, now = new Date(), { completeDays = false } = {}) {
  const bounds = [];
  // 完整天模式：以今天 00:00 为锚点，再往前推 1 天，--days 1 即昨天 00:00→今天 00:00。
  // 默认模式保持原样：以 now 为锚点往前推 N-1 天，最后一天覆盖到「明天 00:00」。
  const anchor = completeDays
    ? new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1)
    : now;
  for (let offset = days - 1; offset >= 0; offset -= 1) {
    const day = new Date(anchor);
    day.setDate(day.getDate() - offset);
    const start = new Date(day.getFullYear(), day.getMonth(), day.getDate());
    const end = new Date(start);
    end.setDate(end.getDate() + 1);
    const date = `${start.getFullYear()}-${String(start.getMonth() + 1).padStart(2, "0")}-${String(start.getDate()).padStart(2, "0")}`;
    bounds.push({
      key: `${String(start.getMonth() + 1).padStart(2, "0")}-${String(start.getDate()).padStart(2, "0")}`,
      date,
      // 账本里的时间戳是 UTC ISO 字符串（nowIso = toISOString），按字符串排序即时间序。
      // 本地自然日的边界要先算成本地 00:00，再转回 UTC，才能正确覆盖完整一天。
      start: start.toISOString(),
      end: end.toISOString(),
    });
  }
  return bounds;
}

export function buildDailyReport(dbPath, { days = 7, now = new Date(), completeDays = false } = {}) {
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
    const bounds = dayBounds(days, now, { completeDays });
    const perDay = [];
    const KNOWN_EVENT_TYPES = [
      "context_compacted",
      "context_microcompacted",
      "local_subagent_started",
      "local_subagent_completed",
      "injection_suspected",
      "progress_check",
    ];
    const eventTotals = { context_compacted: 0, context_microcompacted: 0, local_subagent_started: 0, local_subagent_completed: 0, injection_suspected: 0, progress_check: 0, other_events: 0 };
    const otherEventCounts = new Map();
    const failures = new Map();
    let totalTokens = 0;
    let totalDone = 0;
    let totalFailed = 0;
    let totalRunning = 0;
    let totalQueued = 0;
    let progressStalled = 0;
    let progressStopped = 0;

    for (const bound of bounds) {
      // created 归 created_at；done/failed（以及卡住的 running/queued）归 updated_at。
      const createdRows = db
        .prepare("SELECT state, COUNT(*) AS n FROM tasks WHERE created_at >= ? AND created_at < ? GROUP BY state")
        .all(bound.start, bound.end);
      const byCreatedState = {};
      for (const row of createdRows) byCreatedState[row.state] = Number(row.n);
      const created = Object.values(byCreatedState).reduce((sum, n) => sum + n, 0);
      const settledRows = db
        .prepare("SELECT state, COUNT(*) AS n FROM tasks WHERE updated_at >= ? AND updated_at < ? GROUP BY state")
        .all(bound.start, bound.end);
      const byUpdatedState = {};
      for (const row of settledRows) byUpdatedState[row.state] = Number(row.n);
      const done = byUpdatedState.done ?? 0;
      const failed = byUpdatedState.failed ?? 0;
      const running = byUpdatedState.running ?? 0;
      const queued = byUpdatedState.queued ?? 0;
      const tokens = db
        .prepare("SELECT COALESCE(SUM(input_tokens),0) AS tin, COALESCE(SUM(output_tokens),0) AS tout FROM spend_ledger WHERE created_at >= ? AND created_at < ?")
        .get(bound.start, bound.end);
      const events = db
        .prepare("SELECT type, COUNT(*) AS n FROM events WHERE ts >= ? AND ts < ? GROUP BY type")
        .all(bound.start, bound.end);
      const eventCounts = {};
      for (const row of events) {
        const n = Number(row.n);
        if (KNOWN_EVENT_TYPES.includes(row.type)) {
          eventTotals[row.type] += n;
          eventCounts[row.type] = n;
        } else {
          // 未知事件不静默丢弃：计入 other_events，仍在事件总量里保留，并记录明细 Top。
          eventTotals.other_events += n;
          eventCounts.other_events = (eventCounts.other_events ?? 0) + n;
          otherEventCounts.set(row.type, (otherEventCounts.get(row.type) ?? 0) + n);
        }
      }
      // 推进审查的 stalled / stopped 计数：stalled 按 verdict 取值，stopped 按 stall_count。
      // 生产写入方（progress/index.ts）payload 的 verdict 只会是 advancing/stalled/no_data，
      // 「停下」是 checkAtStep 的返回字段（stall_count >= PROGRESS_STALL_LIMIT），不进 payload。
      // 不用 COUNT 类型，因为 progress_check 已经进 eventTotals.progress_check（类型计数）。
      const progressVerdictCounts = db
        .prepare("SELECT json_extract(payload_json,'$.verdict') AS v, COUNT(*) AS n FROM events WHERE type = 'progress_check' AND ts >= ? AND ts < ? GROUP BY json_extract(payload_json,'$.verdict')")
        .all(bound.start, bound.end);
      for (const row of progressVerdictCounts) {
        if (String(row.v ?? "") === "stalled") progressStalled += Number(row.n);
      }
      // 门槛用生产常量 PROGRESS_STALL_LIMIT（progress/index.ts），SQL 参数绑定，改阈值只改一处。
      const progressStoppedRow = db
        .prepare("SELECT COUNT(*) AS n FROM events WHERE type = 'progress_check' AND ts >= ? AND ts < ? AND CAST(json_extract(payload_json,'$.stall_count') AS INTEGER) >= ?")
        .get(bound.start, bound.end, PROGRESS_STALL_LIMIT);
      progressStopped += Number(progressStoppedRow?.n ?? 0);
      totalDone += done;
      totalFailed += failed;
      totalRunning += running;
      totalQueued += queued;
      totalTokens += Number(tokens.tin) + Number(tokens.tout);
      perDay.push({
        day: bound.key,
        created,
        done,
        failed,
        running,
        queued,
        awaiting: byCreatedState.awaiting_approval ?? 0,
        tokens: Number(tokens.tin) + Number(tokens.tout),
        ...eventCounts,
      });
      const failedRows = db
        .prepare("SELECT intent, state_reason FROM tasks WHERE state = 'failed' AND updated_at >= ? AND updated_at < ?")
        .all(bound.start, bound.end);
      for (const row of failedRows) {
        const reason = String(row.state_reason ?? row.intent ?? "未写原因").slice(0, 120);
        failures.set(reason, (failures.get(reason) ?? 0) + 1);
      }
    }

    const settled = totalDone + totalFailed;
    const successRate = settled === 0 ? null : Math.round((totalDone / settled) * 100);
    const topFailures = [...failures.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5);
    const otherEventTop = [...otherEventCounts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 5)
      .map(([type, count]) => ({ type, count }));
    const data = {
      db: dbPath,
      days,
      completeDays,
      reportDate: bounds.at(-1)?.date ?? null,
      perDay,
      totals: { done: totalDone, failed: totalFailed, running: totalRunning, queued: totalQueued, tokens: totalTokens, successRate, settled },
      eventTotals,
      progress: { checks: eventTotals.progress_check, stalled: progressStalled, stopped: progressStopped },
      otherEventTop,
      topFailures: topFailures.map(([reason, count]) => ({ reason, count })),
    };

    const md = [];
    md.push(`# alldot 日报（最近 ${days} 天${completeDays ? "，完整自然日" : ""}）`);
    md.push("");
    md.push("| 日期 | 新建 | done | failed | 运行中 | 排队 | 等人 | tokens | 压缩 | 后台子代理 |");
    md.push("|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|");
    for (const day of perDay) {
      const subagents = day.local_subagent_started ?? 0;
      const compactions = (day.context_compacted ?? 0) + (day.context_microcompacted ?? 0);
      md.push(`| ${day.day} | ${day.created} | ${day.done} | ${day.failed} | ${day.running} | ${day.queued} | ${day.awaiting} | ${day.tokens} | ${compactions} | ${subagents} |`);
    }
    if (totalRunning > 0 || totalQueued > 0) {
      const parts = [];
      if (totalRunning > 0) parts.push(`${totalRunning} 个任务卡在运行`);
      if (totalQueued > 0) parts.push(`${totalQueued} 个任务卡在排队`);
      md.push("");
      md.push(`有 ${parts.join("、")}。`);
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
    const otherTopText = otherEventTop.map(({ type, count }) => `${type} ${count}`).join("、");
    md.push(
      `其他事件 ${eventTotals.other_events} 次` +
        (otherTopText ? `（${otherTopText}）` : "") +
        "。",
    );
    md.push(
      `推进审查 ${eventTotals.progress_check} 次（stalled ${progressStalled} 次、停下 ${progressStopped} 次）。`,
    );
    if (topFailures.length > 0) {
      md.push("");
      md.push("失败原因 Top：");
      for (const [reason, count] of topFailures) md.push(`- ${count} 次：${reason}`);
    }
    return { ok: true, error: "", markdown: md.join("\n"), days, data };
  } finally {
    db?.close();
  }
}

/**
 * 推到飞书群机器人。webhook 载荷与成功判据和 dot-core/bridge/push.ts 的
 * createFeishuWebhookSender 完全一致：{msg_type:"text",content:{text}}，
 * 返回体里 code/StatusCode 为 0 才算成功。日报一天一次，用子进程发，避免
 * 让本工具常驻事件循环。
 */
export function pushViaFeishu(markdown, webhook, fetchImpl = null) {
  if (webhook === undefined || webhook === null || webhook.trim() === "") {
    return { ok: false, detail: "没配飞书 webhook：--push-feishu <地址> 或在 ~/.allbot/dot/config.json 的 notify.feishu_webhook 里填" };
  }
  const doFetch = fetchImpl ?? fetch;
  const request = doFetch(webhook.trim(), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ msg_type: "text", content: { text: markdown } }),
  });
  if (typeof request?.then !== "function") {
    // 注入的假 fetch 返回了普通对象（测试用）
    return finishFeishu(request, webhook);
  }
  return request.then(
    (response) => finishFeishu(response, webhook),
    (error) => ({ ok: false, detail: `发不出去：${error.message}` }),
  );
}

async function finishFeishu(response, webhook) {
  try {
    const body = await response.text().catch(() => "");
    const ok = response.ok === true && /"(?:code|StatusCode)"\s*:\s*0\b/.test(body);
    return { ok, detail: ok ? "已发" : `HTTP ${response.status}：${body.slice(0, 160)}`, webhook };
  } catch (error) {
    return { ok: false, detail: `发不出去：${error.message}`, webhook };
  }
}

/** 可读信息一律走 stderr；stdout 在 --json 模式下只留一条 JSON。 */
function printNotice(consoleObj, message, json) {
  if (json) consoleObj.error(message);
  else consoleObj.log(message);
}

function emitReport(consoleObj, report, json) {
  if (json) consoleObj.log(JSON.stringify(report.data, null, 2));
  else consoleObj.log(report.markdown);
}

/**
 * CLI 入口。依赖可注入，便于测试退出码（不碰真实账本、不联网）。
 * 任何失败（账本缺失/打不开、--save 写失败、请求了推送但推送失败）
 * 都设置 process.exitCode = 1，同时在 stdout/stderr 留下可读原因。
 */
export async function main(argv = process.argv.slice(2), deps = {}) {
  const {
    env = process.env,
    processObj = process,
    consoleObj = console,
    homeDir = homedir(),
    fetchImpl = null,
    existsSyncImpl = existsSync,
    mkdirSyncImpl = mkdirSync,
    writeFileSyncImpl = writeFileSync,
    buildReportImpl = buildDailyReport,
  } = deps;
  const args = parseArgv(argv, env, homeDir);
  const errors = [];
  let report = null;

  if (!existsSyncImpl(args.db)) {
    errors.push(`账本不存在：${args.db}（首次使用还没有账本时，日报没有数据可汇总）`);
  } else {
    report = buildReportImpl(args.db, { days: args.days, completeDays: args.completeDays });
    if (!report.ok) errors.push(report.error || "账本打不开");
  }
  // 先把错误原因写到 stderr（可读），stdout 的 JSON 留到所有步骤结束后统一输出。
  for (const message of errors) consoleObj.error(message);

  if (errors.length === 0 && args.save) {
    // 定时任务用：日报按天落盘，另存一份 daily-latest 方便脚本取最新。
    // 目录在 ~/.allbot/dot/reports/（账本旁边，不进仓库）。
    try {
      const dir = join(homeDir, ".allbot", "dot", "reports");
      mkdirSyncImpl(dir, { recursive: true });
      // 文件名跟报告内容走：完整天模式报的是昨天，就存昨天；fallback 用本地今天（不用 UTC）。
      const now = new Date();
      const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
      const reportDate = report.data?.reportDate ?? today;
      const file = join(dir, `${reportDate}.md`);
      writeFileSyncImpl(file, report.markdown + "\n", "utf8");
      writeFileSyncImpl(join(dir, "daily-latest.md"), report.markdown + "\n", "utf8");
      printNotice(consoleObj, `已保存：${file}`, args.json);
    } catch (error) {
      const message = `保存日报失败：${error.message}`;
      errors.push(message);
      consoleObj.error(message);
    }
  }

  if (errors.length === 0 && args.pushFeishu !== "") {
    const pushed = await pushViaFeishu(report.markdown, args.pushFeishu, fetchImpl);
    if (pushed.ok) printNotice(consoleObj, "飞书推送：已发", args.json);
    else {
      const message = `飞书推送失败：${pushed.detail}`;
      errors.push(message);
      consoleObj.error(message);
    }
  }

  // stdout 全程只写一次：--json 是单个 JSON（失败时是 {ok:false,error}），
  // 非 --json 是 markdown；“已保存/已发”这类可读提示走 stderr。
  if (errors.length === 0 && report) emitReport(consoleObj, report, args.json);
  else if (errors.length > 0 && args.json) {
    consoleObj.log(JSON.stringify({ ok: false, error: errors.join("；") }, null, 2));
  }

  const exitCode = errors.length === 0 ? 0 : 1;
  processObj.exitCode = exitCode;
  return { exitCode, errors, report };
}

const isDirectRun = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isDirectRun) void main();
