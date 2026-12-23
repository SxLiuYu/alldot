#!/usr/bin/env node
/**
 * 文档状态与 ADR 索引检查（新人接手认知成本第 1 步）。
 *
 * 三项：
 *   1. docs/adr/*.md：每条 ADR 必须有 `Status:` 头；带 `Superseded By:` 的必须指向存在的 ADR 编号。
 *   2. docs/adr/README.md：每条 ADR 都在索引里；索引里每个 ADR 编号都有对应文件（无悬空）。
 *   3. 报告 package.json 的 `dot.moduleDirs` 声明数量与 `build/dot-core/src/` 实际目录数量差异
 *      （只报告，不算错误，不修改 package.json；统计时排除隐藏目录如 .zcode/）。
 *
 * 用法：
 *   node build/tools/check-docs.mjs [--json]
 * 退出码：0 无错误（moduleDirs 差异只报告）/ 1 有错误 / 2 参数错误
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { checkArchitecture } from "./check-architecture.mjs";
import { checkBoundaries } from "./check-boundaries.mjs";
import { checkComplexity } from "./check-complexity.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..", "..");
const ADR_DIR = join(REPO_ROOT, "docs", "adr");
const ADR_README = join(ADR_DIR, "README.md");
const DOT_CORE_ROOT = join(REPO_ROOT, "build", "dot-core");
const DOT_CORE_PKG = join(DOT_CORE_ROOT, "package.json");
const DOT_CORE_SRC = join(DOT_CORE_ROOT, "src");

export function parseArgs(argv) {
  const o = { json: false };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--json") o.json = true;
    else if (argv[i] === "--help") {
      console.log("用法: node build/tools/check-docs.mjs [--json]");
      process.exit(0);
    } else {
      console.error(`未知参数：${argv[i]}`);
      process.exit(2);
    }
  }
  return o;
}

function adrFiles() {
  if (!existsSync(ADR_DIR)) return [];
  return readdirSync(ADR_DIR)
    .filter((f) => f.endsWith(".md") && f.toLowerCase() !== "readme.md")
    .sort();
}

function moduleDirsReport() {
  const report = { declared: 0, actual: 0, declaredList: [], actualList: [], missing: [], undeclared: [] };
  try {
    const pkg = JSON.parse(readFileSync(DOT_CORE_PKG, "utf8"));
    report.declaredList = pkg?.dot?.moduleDirs ?? pkg?.moduleDirs ?? [];
    report.declared = report.declaredList.length;
  } catch (e) {
    report.error = `读不到 ${DOT_CORE_PKG}：${e.message}`;
    return report;
  }
  try {
    report.actualList = readdirSync(DOT_CORE_SRC)
      .filter((name) => !name.startsWith(".") && statSync(join(DOT_CORE_SRC, name)).isDirectory())
      .sort();
    report.actual = report.actualList.length;
  } catch (e) {
    report.error = `读不到 ${DOT_CORE_SRC}：${e.message}`;
    return report;
  }
  report.missing = report.declaredList.filter((d) => !existsSync(join(DOT_CORE_ROOT, d)));
  const declaredSet = new Set(report.declaredList);
  report.undeclared = report.actualList
    .map((name) => `src/${name}`)
    .filter((d) => !declaredSet.has(d));
  return report;
}

export function checkDocs() {
  const errors = [];
  const warnings = [];
  const adrs = [];

  const files = adrFiles();
  if (files.length === 0) errors.push("docs/adr 下没有任何 ADR 文件");

  const numbers = new Map();
  for (const file of files) {
    const m = file.match(/^(\d{4})(?:-|\.md$)/);
    if (!m) {
      errors.push(`ADR 文件名缺少 4 位编号：${file}`);
      continue;
    }
    numbers.set(m[1], file);
  }

  let readmeText = "";
  if (!existsSync(ADR_README)) {
    errors.push("缺少 docs/adr/README.md");
  } else {
    readmeText = readFileSync(ADR_README, "utf8");
    const indexed = new Set([...readmeText.matchAll(/ADR-(\d{4})/g)].map((m) => m[1]));
    for (const [num, file] of numbers) {
      if (!indexed.has(num)) errors.push(`README 索引缺少 ADR-${num}（${file}）`);
    }
    for (const num of indexed) {
      if (!numbers.has(num)) errors.push(`README 索引里的 ADR-${num} 没有对应文件`);
    }
  }

  for (const [num, file] of numbers) {
    const text = readFileSync(join(ADR_DIR, file), "utf8");
    const statusM = text.match(/^Status:\s*(.+)$/m);
    if (!statusM || statusM[1].trim() === "") {
      errors.push(`ADR-${num}（${file}）缺少 Status: 头`);
    }
    const supM = text.match(/^Superseded By:\s*(.+)$/m);
    if (supM) {
      const refs = [...supM[1].matchAll(/ADR-(\d{4})/g)].map((m) => m[1]);
      if (refs.length === 0) errors.push(`ADR-${num}（${file}）的 Superseded By 里没有 ADR 编号`);
      for (const ref of refs) {
        if (!numbers.has(ref)) errors.push(`ADR-${num}（${file}）的 Superseded By 指向不存在的 ADR-${ref}`);
      }
    } else if (statusM && /superseded/i.test(statusM[1])) {
      errors.push(`ADR-${num}（${file}）状态为 Superseded 但缺少 Superseded By: ADR-xxxx`);
    }
    adrs.push({ num, file, status: statusM ? statusM[1].trim() : null });
  }

  const mod = moduleDirsReport();
  if (mod.error) warnings.push(mod.error);
  else if (mod.declared !== mod.actual || mod.missing.length > 0 || mod.undeclared.length > 0) {
    warnings.push(
      `package.json moduleDirs 声明 ${mod.declared} 个，src/ 实际目录 ${mod.actual} 个；` +
        `声明路径不存在 ${mod.missing.length} 个${mod.missing.length ? `（${mod.missing.join(", ")}）` : ""}；` +
        `src/ 未声明 ${mod.undeclared.length} 个（只报告，不改 package.json）`,
    );
  }

  const arch = checkArchitecture();
  for (const e of arch.errors) errors.push(`架构图：${e}`);
  for (const w of arch.warnings) warnings.push(`架构图：${w}`);

  const boundaries = checkBoundaries();
  for (const e of boundaries.errors) errors.push(e);
  for (const w of boundaries.warnings) warnings.push(`边界：${w}`);

  const complexity = checkComplexity();
  for (const e of complexity.errors) errors.push(e);
  for (const w of complexity.warnings) warnings.push(`复杂度：${w}`);

  return {
    ok: errors.length === 0,
    adrs,
    errors,
    warnings,
    moduleDirs: mod,
    architecture: arch,
    boundaries,
    complexity,
  };
}

export function main() {
  const opts = parseArgs(process.argv.slice(2));
  const r = checkDocs();
  if (opts.json) {
    console.log(JSON.stringify(r, null, 2));
  } else {
    for (const a of r.adrs) console.log(`ADR   ${a.num}  ${a.status ?? "缺 Status"}  ${a.file}`);
    for (const w of r.warnings) console.log(`REPORT ${w}`);
    for (const e of r.errors) console.log(`ERROR  ${e}`);
    const boundaryTotal = Object.values(r.boundaries?.totals ?? {}).reduce((a, b) => a + b, 0);
    console.log(
      r.ok
        ? `检查通过：${r.adrs.length} 条 ADR，索引完整；架构图覆盖 ${r.architecture.covered}/${r.architecture.actual.length} 个模块；` +
            `边界存量 ${boundaryTotal} 条已冻结；复杂度 ${r.complexity?.functionCount ?? 0} 个函数已基线化`
        : `检查失败：${r.errors.length} 个错误`,
    );
  }
  process.exitCode = r.ok ? 0 : 1;
}

if (process.argv[1]?.endsWith("check-docs.mjs")) main();
