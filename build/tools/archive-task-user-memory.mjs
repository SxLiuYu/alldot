#!/usr/bin/env node
// 一次性归档：把历史里「来源是某次任务」的 user 记忆标成 deprecated（保留不删、先备份）。
//
// 背景（2026-12-16 评估）：memory.jsonl 里 17 条 user 记忆全部 source=task:…，
// 内容是以前任务跑出来的 [禁止]/[习惯]/[请求] 流水，不是用户亲口说的长期偏好；
// 直答的 isLongTermPreference 本来就过滤它们，但条目本身一直占着列表与构成计数。
// 本脚本只改状态为 deprecated，不删除任何内容；写前先把原文件备份成 .bak-archive-<时间>。
//
// 用法：
//   node build/tools/archive-task-user-memory.mjs [--file <memory.jsonl>] [--dry-run]
// 不给 --file 时默认 ~/.allbot/dot/memory.jsonl。只应在用户确认后对真文件执行。

import { copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export function isTaskSourcedUser(entry) {
  if (entry === null || typeof entry !== "object") return false;
  if (entry.kind !== "user") return false;
  const src = typeof entry.source === "string" ? entry.source : "";
  return src.startsWith("task:") || src.startsWith("llm:task_");
}

/** 纯函数：返回归档后的条目与改动 id；不改入参。 */
export function planTaskUserArchive(entries) {
  const ids = [];
  const out = entries.map((entry) => {
    if (!isTaskSourcedUser(entry)) return entry;
    const status = entry.status ?? "active";
    if (status !== "active") return entry;
    ids.push(entry.id);
    return { ...entry, status: "deprecated" };
  });
  return { entries: out, archivedIds: ids };
}

export function archiveTaskUserMemory({ filePath, dryRun = false, now = new Date() }) {
  if (!existsSync(filePath)) throw new Error(`找不到记忆文件：${filePath}`);
  const raw = readFileSync(filePath, "utf8");
  const lines = raw.split(/\r?\n/);
  const entries = [];
  const skipped = [];
  for (const line of lines) {
    if (line.trim() === "") continue;
    try {
      entries.push(JSON.parse(line));
    } catch {
      skipped.push(line);
    }
  }
  const plan = planTaskUserArchive(entries);
  if (dryRun || plan.archivedIds.length === 0) {
    return { filePath, archived: plan.archivedIds.length, archivedIds: plan.archivedIds, backupPath: null, skipped: skipped.length };
  }
  const stamp = now.toISOString().replace(/[:.]/g, "-");
  const backupPath = `${filePath}.bak-archive-${stamp}`;
  copyFileSync(filePath, backupPath);
  const body = [...plan.entries.map((e) => JSON.stringify(e)), ...skipped].join("\n") + "\n";
  writeFileSync(filePath, body, "utf8");
  return { filePath, archived: plan.archivedIds.length, archivedIds: plan.archivedIds, backupPath, skipped: skipped.length };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const args = process.argv.slice(2);
  const dryRun = args.includes("--dry-run");
  const i = args.indexOf("--file");
  const filePath = i >= 0 && args[i + 1] ? args[i + 1] : join(homedir(), ".allbot", "dot", "memory.jsonl");
  const r = archiveTaskUserMemory({ filePath, dryRun });
  console.log(
    `${dryRun ? "（预演）" : ""}${r.archived > 0 ? `归档 ${r.archived} 条 task 来源 user 记忆` : "没有需要归档的条目"}` +
      (r.backupPath ? `；备份在 ${r.backupPath}` : "") +
      (r.skipped > 0 ? `；有 ${r.skipped} 行不是 JSON（原样保留）` : ""),
  );
}
