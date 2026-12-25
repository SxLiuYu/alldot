#!/usr/bin/env node
/**
 * recheck-contract.mjs —— CLI 包装：给「活干完但结算判错」的任务重验契约并转 done。
 * 覆盖 paused（禁词误伤）与 failed（步数耗尽 / 模型中断但交付已达标）。
 * 核心逻辑在 dot-core/src/maintenance/recheck-contract.ts（可单测）。
 *
 * 用法（Node 24，带 --experimental-strip-types 才能 import .ts）：
 *   node --experimental-strip-types build/tools/recheck-contract.mjs --help
 *   node --experimental-strip-types build/tools/recheck-contract.mjs --dry
 *   node --experimental-strip-types build/tools/recheck-contract.mjs
 *   node --experimental-strip-types build/tools/recheck-contract.mjs task_xxx task_yyy
 */
import { DatabaseSync } from "node:sqlite";
import { homedir } from "node:os";
import { join } from "node:path";

const { parseRecheckArgs, recheckOne, listRecheckable } = await import(
  "../dot-core/src/maintenance/recheck-contract.ts"
);
const { declaredWorkspaceOf } = await import("../dot-core/src/hands/files.ts");
const { checkContract, parseContract } = await import("../dot-core/src/plan/contract.ts");
const deps = { declaredWorkspaceOf, checkContract, parseContract };

const parsed = parseRecheckArgs(process.argv.slice(2));
if (parsed.help) {
  console.log("用法：node --experimental-strip-types build/tools/recheck-contract.mjs [--dry] [--help] [task_id ...]");
  console.log("  --dry   只看会翻哪些任务，不写库");
  console.log("  --help  显示本帮助");
  console.log("  不传 task_id 时重验所有可翻案任务（paused 契约误伤 / failed 但交付已达标）");
  process.exit(0);
}
if (parsed.error !== null) {
  console.error(parsed.error);
  process.exit(2);
}
const { dry, ids } = parsed;

const dbPath = process.env.CHARLIE_LEDGER ?? join(homedir(), ".allbot", "dot", "ledger", "dot.db");
const db = new DatabaseSync(dbPath);
try {
  const targets = ids.length > 0 ? ids : listRecheckable(db);
  let changed = 0;
  for (const id of targets) {
    const r = recheckOne(db, id, deps, dry);
    console.log(`${r.action.padEnd(7)} ${id}：${r.detail}`);
    if (r.action === "done") changed += 1;
  }
  console.log(`\n${dry ? "[dry] " : ""}可处理 ${changed} 个任务。`);
} finally {
  db.close();
}
