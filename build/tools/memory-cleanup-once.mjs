// 一次性记忆清洗（2026-12-08，Muse 对照测试后按判断修）。
//
// 背景：真记忆库 219 条里 55 条 user，其中 40 条是 `[禁止] + task:*` 的单次任务约束、
// 13 条是 `llm:task_*` 的单任务做法——都不是长期偏好。另外「先写后补 vs 一次性写出整篇」
// 这对矛盾没有 superseded 标记。
//
// 本脚本做两件事（默认 dry-run，加 --apply 才写盘，写前自动备份）：
//   1. 把单次任务约束（[禁止]+task:*/llm:task_*）从 user 降级为 task，保留原文与 scope；
//   2. 跑 consolidateMemories 的主动矛盾扫描，把矛盾对里较早的那条标 superseded。
//
// 只碰 ~/.allbot/dot/memory.jsonl（或 --file 指定的文件），不碰账本、不碰其它配置。
// 跑法：
//   node --experimental-strip-types build/tools/memory-cleanup-once.mjs            # 只看
//   node --experimental-strip-types build/tools/memory-cleanup-once.mjs --apply    # 落盘
import { readFileSync, writeFileSync, copyFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { consolidateMemories } from "../dot-core/src/memory/llm-extract.ts";

const argv = process.argv.slice(2);
const apply = argv.includes("--apply");
const fileArg = argv.indexOf("--file");
const path = fileArg >= 0
  ? argv[fileArg + 1]
  : join(homedir(), ".allbot", "dot", "memory.jsonl");

if (!existsSync(path)) {
  console.error(`找不到记忆文件：${path}`);
  process.exit(2);
}

const rows = readFileSync(path, "utf8")
  .split("\n")
  .map((line) => line.trim())
  .filter((line) => line !== "")
  .map((line) => JSON.parse(line));

const isOneOff = (e) =>
  e.kind === "user" &&
  (e.content.startsWith("[禁止]") || /^task:/.test(e.source) || /^llm:task_/.test(e.source));

const downgraded = rows.filter(isOneOff);
const downgradedBanned = downgraded.filter((e) => e.content.startsWith("[禁止]")).length;

// 先整理（矛盾扫描只对 user/context 生效，那对真矛盾现在还是 user），再降级
const before = rows.length;
const consolidated = consolidateMemories(rows);
const finalEntries = consolidated.entries.map((e) => (isOneOff(e) ? { ...e, kind: "task" } : e));

console.log(`记忆文件：${path}`);
console.log(`总条数：${before}`);
console.log(`将 user→task 降级：${downgraded.length} 条（其中 [禁止] 开头 ${downgradedBanned} 条）`);
console.log(`整理：合并完全重复 ${consolidated.merged} 条，标 superseded ${consolidated.supersededCount} 条`);
const newlySuperseded = consolidated.entries.filter((e) => e.status === "superseded");
if (newlySuperseded.length > 0) {
  console.log("被标 superseded 的条目：");
  for (const e of newlySuperseded) console.log(`  - ${e.id}  ${e.content.slice(0, 60)}`);
  const chains = consolidated.entries.filter((e) => e.supersedes);
  for (const e of chains) console.log(`  ← ${e.id} 取代 ${e.supersedes}`);
}
const byKind = {};
for (const e of finalEntries) byKind[e.kind] = (byKind[e.kind] ?? 0) + 1;
console.log(`整理后 kind 分布：${JSON.stringify(byKind)}，总条数 ${finalEntries.length}`);

if (!apply) {
  console.log("\n[dry-run] 没有写盘。加 --apply 才真正落盘（写前会备份）。");
  process.exit(0);
}

const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const backup = `${path}.bak-cleanup-${stamp}`;
copyFileSync(path, backup);
writeFileSync(
  path,
  finalEntries.map((e) => JSON.stringify(e)).join("\n") + "\n",
  "utf8",
);
console.log(`\n已写盘。备份：${backup}`);
