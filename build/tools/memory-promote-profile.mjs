#!/usr/bin/env node
// build/tools/memory-promote-profile.mjs —— 把历史记忆里的人物档案升级成 profile。
//
// 用法：
//   node build/tools/memory-promote-profile.mjs            # 只看会改哪些（dry-run）
//   node build/tools/memory-promote-profile.mjs --apply    # 真改，先备份 memory.jsonl
//   node build/tools/memory-promote-profile.mjs --path <file>
//
// 只认明确的自我介绍 / 长期所在地工作 / 长期设备习惯；来源是单次任务的
// （task:*、llm:task_*）不动。幂等：重复跑不会反复改。

import { copyFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { MemoryStore } from "../dot-core/src/memory/index.ts";

const args = process.argv.slice(2);
const apply = args.includes("--apply");
const pathIdx = args.indexOf("--path");
const path = pathIdx >= 0 ? args[pathIdx + 1] : join(homedir(), ".allbot", "dot", "memory.jsonl");
if (typeof path !== "string" || path.trim() === "") {
  console.error("--path 后面要跟 memory.jsonl 的路径");
  process.exit(2);
}

const store = new MemoryStore(path);
const hits = store.promoteProfileCandidates({ dryRun: true });
if (hits.length === 0) {
  console.log("没有可升级成人物档案的条目。");
  process.exit(0);
}

if (!apply) {
  console.log(`会升级 ${hits.length} 条（dry-run，没有改文件）：`);
  for (const entry of hits.slice(0, 20)) console.log(`- ${entry.content.slice(0, 80)}`);
  if (hits.length > 20) console.log(`…还有 ${hits.length - 20} 条`);
  console.log("确认要改就加 --apply（会先备份）。");
  process.exit(0);
}

const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const backup = `${path}.bak-${stamp}`;
if (existsSync(path)) copyFileSync(path, backup);
const done = store.promoteProfileCandidates();
console.log(`已升级 ${done.length} 条；备份：${backup}`);
