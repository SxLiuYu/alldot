#!/usr/bin/env node
/**
 * 架构图完整性检查（新人接手认知成本第 2 步 2a）。
 *
 * 两项：
 *   1. build/dot-core/src/ 顶层目录（排除隐藏目录，当前 29 个）必须都出现在
 *      docs/ARCHITECTURE.md 的 mermaid 节点里；节点首行格式 `src/<模块目录>`。
 *   2. docs/ARCHITECTURE.md 的节点引用了不存在的模块目录 → 报错。
 * 另外每个节点必须至少 4 行（目录 / 职责 / 入口 / `→` 链接），缺行报错。
 *
 * 用法：
 *   node build/tools/check-architecture.mjs [--json]
 * 退出码：0 无错误 / 1 有错误 / 2 参数错误
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..", "..");
const SRC_DIR = join(REPO_ROOT, "build", "dot-core", "src");
const ARCH_DOC = join(REPO_ROOT, "docs", "ARCHITECTURE.md");

const LINE_SPLIT = /<br\s*\/?>/i;

export function actualModules() {
  if (!existsSync(SRC_DIR)) return [];
  return readdirSync(SRC_DIR)
    .filter((name) => !name.startsWith(".") && statSync(join(SRC_DIR, name)).isDirectory())
    .sort();
}

export function parseArchitectureNodes(markdown) {
  const fence = markdown.match(/```mermaid\r?\n([\s\S]*?)```/);
  const block = fence ? fence[1] : "";
  const nodes = [];
  for (const rawLine of block.split(/\r?\n/)) {
    const m = rawLine.match(/^\s*([A-Za-z0-9_]+)\["([^"]*)"\]/);
    if (!m) continue;
    const lines = m[2].split(LINE_SPLIT).map((s) => s.trim());
    const first = lines[0] ?? "";
    const mod = first.match(/^src\/([a-z0-9-]+)$/);
    nodes.push({ id: m[1], module: mod ? mod[1] : null, lines, label: m[2] });
  }
  return nodes;
}

export function checkArchitecture() {
  const errors = [];
  const actual = actualModules();
  if (!existsSync(ARCH_DOC)) {
    return { ok: false, actual, covered: 0, nodes: [], errors: ["缺少 docs/ARCHITECTURE.md"], warnings: [] };
  }
  const text = readFileSync(ARCH_DOC, "utf8");
  if (!/```mermaid/.test(text)) errors.push("docs/ARCHITECTURE.md 里没有 mermaid 代码块");

  const nodes = parseArchitectureNodes(text);
  if (nodes.length === 0) errors.push("docs/ARCHITECTURE.md 的 mermaid 图里没有解析到任何节点");

  const seen = new Map();
  for (const n of nodes) {
    if (!n.module) {
      errors.push(`节点 ${n.id} 首行不是 src/<模块目录>：${n.lines[0] ?? ""}`);
      continue;
    }
    if (seen.has(n.module)) errors.push(`模块 src/${n.module} 在图里出现了多次（节点 ${seen.get(n.module).id} / ${n.id}）`);
    seen.set(n.module, n);
    if (n.lines.length < 4) errors.push(`节点 src/${n.module} 少于 4 行（目录 / 职责 / 入口 / → 链接）`);
    else if (!n.lines[3].startsWith("→")) errors.push(`节点 src/${n.module} 第 4 行缺少 → 链接`);
  }

  for (const mod of actual) {
    if (!seen.has(mod)) errors.push(`build/dot-core/src/${mod} 没有出现在 docs/ARCHITECTURE.md 的节点里`);
  }
  const actualSet = new Set(actual);
  for (const mod of seen.keys()) {
    if (!actualSet.has(mod)) errors.push(`docs/ARCHITECTURE.md 引用了不存在的模块 src/${mod}`);
  }

  return {
    ok: errors.length === 0,
    actual,
    covered: actual.filter((mod) => seen.has(mod)).length,
    nodes: [...seen.keys()].sort(),
    errors,
    warnings: [],
  };
}

export function main() {
  const argv = process.argv.slice(2);
  const json = argv.includes("--json");
  if (argv.includes("--help")) {
    console.log("用法: node build/tools/check-architecture.mjs [--json]");
    process.exit(0);
  }
  const unknown = argv.filter((a) => a !== "--json");
  if (unknown.length > 0) {
    console.error(`未知参数：${unknown[0]}`);
    process.exit(2);
  }
  const r = checkArchitecture();
  if (json) {
    console.log(JSON.stringify(r, null, 2));
  } else {
    for (const mod of r.actual) {
      console.log(`MODULE src/${mod}  ${r.nodes.includes(mod) ? "已在架构图" : "缺节点"}`);
    }
    for (const e of r.errors) console.log(`ERROR  ${e}`);
    console.log(
      r.ok
        ? `检查通过：架构图覆盖 ${r.covered}/${r.actual.length} 个模块`
        : `检查失败：${r.errors.length} 个错误（覆盖 ${r.covered}/${r.actual.length} 个模块）`,
    );
  }
  process.exitCode = r.ok ? 0 : 1;
}

if (process.argv[1]?.endsWith("check-architecture.mjs")) main();
