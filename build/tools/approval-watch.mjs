#!/usr/bin/env node
// build/tools/approval-watch.mjs —— 只读巡检：现在有哪些审批卡着、等了多久。
//
// 背景：真机上出现过任务卡在审批、最后只能手动取消的情况。账本里有审批记录，
// 但之前没有一条命令能快速看清「当前有哪些 pending、等了多久、关联任务什么状态」。
// 本工具只读，不批准、不拒绝、不改任何状态。
//
// 用法：
//   node build/tools/approval-watch.mjs                    看全部 pending 审批
//   node build/tools/approval-watch.mjs --overdue           只看已过 pending_until 的
//   node build/tools/approval-watch.mjs --json              机器可读输出
//   node build/tools/approval-watch.mjs --db <path>         指定账本
//
// 退出码：0 正常（即使有 pending 也返回 0，巡检本身不是失败）；2 账本打不开。
// 用 --fail-if-pending 可让「有 pending」返回 1，供 CI/定时巡检当告警用。

import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const LEDGER_INDEX = new URL("../dot-core/src/ledger/index.ts", import.meta.url).href;
const DEFAULT_DB = join(
  process.env.USERPROFILE ?? process.env.HOME ?? ".",
  ".allbot", "dot", "ledger", "dot.db",
);

function usage(msg) {
  if (msg) process.stderr.write(`${msg}\n`);
  process.stderr.write(
    [
      "用法：node build/tools/approval-watch.mjs [--overdue] [--json] [--db <path>] [--fail-if-pending]",
      "",
    ].join("\n"),
  );
  process.exit(2);
}

function parse(argv) {
  const out = { overdue: false, json: false, db: DEFAULT_DB, failIfPending: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--overdue") out.overdue = true;
    else if (a === "--json") out.json = true;
    else if (a === "--fail-if-pending") out.failIfPending = true;
    else if (a === "--db") {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith("--")) usage("--db 缺值");
      out.db = v;
      i += 1;
    } else usage(`未知参数：${a}`);
  }
  return out;
}

/** 等待时长，人话格式。 */
export function humanAge(ms) {
  if (!Number.isFinite(ms) || ms < 0) return "未知";
  const min = Math.floor(ms / 60_000);
  if (min < 1) return "不到 1 分钟";
  if (min < 60) return `${min} 分钟`;
  const hours = Math.floor(min / 60);
  if (hours < 24) return `${hours} 小时 ${min % 60} 分`;
  return `${Math.floor(hours / 24)} 天 ${hours % 24} 小时`;
}

export async function collectPending(L, db, now = Date.now()) {
  const rows = L.listApprovals(db, { status: "pending", limit: 500 });
  return rows.map((a) => {
    const task = L.getTask(db, a.task_id);
    const created = new Date(a.created_at).getTime();
    const until = new Date(a.pending_until).getTime();
    return {
      id: a.id,
      taskId: a.task_id,
      taskState: task?.state ?? "(任务不存在)",
      taskReason: (task?.state_reason ?? "").slice(0, 80),
      kind: a.kind,
      tier: a.tier,
      title: a.title,
      waitedMs: Number.isFinite(created) ? now - created : NaN,
      age: humanAge(Number.isFinite(created) ? now - created : NaN),
      pendingUntil: a.pending_until,
      overdue: Number.isFinite(until) && now > until,
    };
  }).sort((x, y) => (Number.isFinite(y.waitedMs) ? y.waitedMs : 0) - (Number.isFinite(x.waitedMs) ? x.waitedMs : 0));
}

async function main() {
  const opts = parse(process.argv.slice(2));

  let L;
  try {
    L = await import(LEDGER_INDEX);
  } catch (err) {
    process.stderr.write(`账本模块加载失败：${err.message}\n`);
    process.exit(2);
  }

  let db;
  try {
    db = L.openLedger(opts.db, { readOnly: true, createDir: false });
  } catch (err) {
    process.stderr.write(`账本打不开：${opts.db}（${err.message}）\n`);
    process.exit(2);
  }

  try {
    const pending = await collectPending(L, db);
    const shown = opts.overdue ? pending.filter((p) => p.overdue) : pending;
    if (opts.json) {
      process.stdout.write(`${JSON.stringify({ total: pending.length, shown: shown.length, items: shown })}\n`);
    } else if (shown.length === 0) {
      process.stdout.write(`没有${opts.overdue ? "过期" : ""}待处理的审批。\n`);
    } else {
      process.stdout.write(`待处理审批 ${shown.length} 条${opts.overdue ? "（已过期）" : ""}：\n`);
      for (const p of shown) {
        process.stdout.write(
          `  ${p.id}  ${p.tier} 档  ${p.kind}  等了 ${p.age}${p.overdue ? "  [已过 pending_until]" : ""}\n` +
          `    任务 ${p.taskId}（${p.taskState}）  ${p.title}\n`,
        );
      }
    }
    if (opts.failIfPending && shown.length > 0) process.exit(1);
  } finally {
    try { db.close?.(); } catch { /* 只读库关闭失败无所谓 */ }
  }
}

const invokedDirectly = process.argv[1] !== undefined && import.meta.url === new URL(`file://${process.argv[1].replace(/\\/g, "/")}`).href;
if (invokedDirectly) await main();
