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
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));

/** 从 changelog 文本里提取版本段；找不到返回 null。纯函数，便于测试。 */
export function extractVersionSection(changelog, version) {
  const lines = changelog.split(/\r?\n/);
  const start = lines.findIndex((l) => /^## \[/.test(l) && l.includes(`[${version}]`));
  if (start < 0) return null;
  const end = lines.findIndex((l, i) => i > start && /^## \[/.test(l));
  return lines.slice(start, end < 0 ? undefined : end).join("\n").trim();
}

/** 拼出完整 release notes。 */
export function buildReleaseNotes(changelog, tag) {
  const version = tag.replace(/^v/, "");
  const section = extractVersionSection(changelog, version);
  if (section === null) return `Charlie ${tag}\n\n完整变更见仓库 CHANGELOG.md。`;
  return `Charlie ${tag}\n\n${section}\n\n---\n\n资产：完整分发包（含便携 Node 24）、界面 exe、安装器。源码安装见 README。`;
}

function main() {
  const tag = process.argv[2] ?? "";
  const changelog = readFileSync(join(ROOT, "CHANGELOG.md"), "utf8");
  console.log(buildReleaseNotes(changelog, tag));
}

const invokedDirectly = (() => {
  try {
    return process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
  } catch {
    return true;
  }
})();
if (invokedDirectly) main();
