#!/usr/bin/env node
/**
 * 从 CHANGELOG.md 提取某个版本的段落，作为 release notes。
 * 用法：node build/tools/release-notes.mjs v0.3.0 > notes.md
 *
 * 目的：release notes 和 CHANGELOG 永远一致，不用手写第二份。
 * 找不到该版本时输出一段兜底说明（不静默失败）。
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const tag = process.argv[2] ?? "";
const version = tag.replace(/^v/, "");
const changelog = readFileSync(join(ROOT, "CHANGELOG.md"), "utf8");

const lines = changelog.split(/\r?\n/);
const start = lines.findIndex((l) => /^## \[/.test(l) && l.includes(`[${version}]`));
if (start < 0) {
  console.log(`alldot ${tag}\n\n完整变更见仓库 CHANGELOG.md。`);
  process.exit(0);
}
const end = lines.findIndex((l, i) => i > start && /^## \[/.test(l));
const section = lines.slice(start, end < 0 ? undefined : end).join("\n").trim();

console.log(`alldot ${tag}\n`);
console.log(section);
console.log("\n---\n\n资产：完整分发包（含便携 Node 24）、界面 exe、安装器。源码安装见 README。");
