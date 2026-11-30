#!/usr/bin/env node
/**
 * recheck-contract.mjs —— CLI 包装：给「活干完但结算判错」的任务重验契约并转 done。
 * 覆盖 paused（禁词误伤）与 failed（步数耗尽 / 模型中断但交付已达标）。
 * 核心逻辑在 dot-core/src/maintenance/recheck-contract.ts（可单测）。
 *
 * 用法（Node 24，带 --experimental-strip-types 才能 import .ts）：
 *   node --experimental-strip-types build/tools/recheck-contract.mjs --dry
 *   node --experimental-strip-types build/tools/recheck-contract.mjs
 *   node --experimental-strip-types build/tools/recheck-contract.mjs task_xxx task_yyy
 */
import { DatabaseSync } from "node:sqlite";
import { homedir } from "node:os";
import { join } from "node:path";

const dbPath = process.env.ALLDOT_LEDGER ?? join(homedir(), ".allbot", "dot", "ledger", "dot.db");
const args = process.argv.slice(2);
const dry = args.includes("--dry");
const ids = args.filter((a) => !a.startsWith("--"));

const { recheckOne, listRecheckable } = await import(
  "../dot-core/src/maintenance/recheck-contract.ts"
);

const db = new DatabaseSync(dbPath);
try {
  const targets = ids.length > 0 ? ids : listRecheckable(db);
  let changed = 0;
  for (const id of targets) {
    const r = recheckOne(db, id, dry);
    console.log(`${r.action.padEnd(7)} ${id}：${r.detail}`);
    if (r.action === "done") changed += 1;
  }
  console.log(`\n${dry ? "[dry] " : ""}可处理 ${changed} 个任务。`);
} finally {
  db.close();
}
