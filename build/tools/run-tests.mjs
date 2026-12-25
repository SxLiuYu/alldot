#!/usr/bin/env node
// 固定测试入口。所有模块的测试都走这一条命令，别各自造轮子。
//
//   node build/tools/run-tests.mjs              跑全部测试
//   node build/tools/run-tests.mjs --only ledger 只跑路径里带 ledger 的测试
//   node build/tools/run-tests.mjs --tsc        只跑类型检查
//   node build/tools/run-tests.mjs --list       只列出会被跑的测试文件
//
// 退出码透传：0 全过 / 1 有失败 / 2 前置条件缺失。
// 实测依据（2026-11-24 本机 Node 24.13.0）：
//   - node 能直接跑 .ts（类型擦除默认开），但 `node --test <目录>` 不认目录：
//     目录参数被当成模块路径，报 MODULE_NOT_FOUND。加
//     --experimental-strip-types / --experimental-transform-types /
//     --experimental-test-module-mocks 都不改变这一点。
//   - `node --test` 无参数时才自动发现当前目录树下的 .test.ts；从项目根跑会把
//     allbot-src 的测试也扫进来（缺 vitest 等依赖，退出码 7），所以这里自己扫
//     指定目录再把文件逐个列出来。
//   - tsc 用 C:/allbot-public/node_modules/typescript/bin/tsc（Version 6.0.2）。
//   - 没有 "type":"module" 的目录里跑 ESM 会出 MODULE_TYPELESS_PACKAGE_JSON 警告；
//     测试/插件目录自带 package.json 写 {"type":"module"} 即可消除。

import { spawnSync } from "node:child_process";
import { checkDocs } from "./check-docs.mjs";
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative } from "node:path";
import { tmpdir } from "node:os";

const ROOT = process.cwd();
// tsc/@types 优先用 TSC/TYPE_ROOTS 或仓库根 node_modules；都没有时从脚本位置向上找，
// 兼容没有自己 node_modules 的 git worktree。不写死本机绝对路径。
// 以前有一串本机全局路径兜底，对外发布时都是死路径，已去掉。
const requireFromScript = createRequire(import.meta.url);
function resolveFromScript(id) {
  try {
    return requireFromScript.resolve(id);
  } catch {
    return null;
  }
}
const SCAN_DIRS = ["build/dot-core", "build/dot-bridge", "build/tools", "build/_canary"];
const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "out"]);

/**
 * 测试文件的并发上限（默认 8；`DOT_TEST_CONCURRENCY=0` 表示用 Node 默认）。
 *
 * 为什么不用 Node 默认：多核机器上 Node 按 availableParallelism()-1 并发跑测试文件
 * （本机 64 核 → 一次起 63 个 node 子进程）。并发一高，一批**墙钟断言**的用例就会
 * 偶发压线，挂点都是起子进程/等端口的用例（process-adapter 的 3 秒、entry 的 15 秒
 * listening、zcode 探针的 8 秒、kill -9 的检查点、push 启动登记的 0ms/10ms 竞速），
 * 与功能无关。实测同一份代码：并发 63 时多次全量各挂 1~5 条且挂点每次不同；
 * 并发 8 时 1835 条全绿，耗时与默认并发相同（约 140s，长用例本来就串行占大头）。
 */
function resolveTestConcurrency(raw) {
  if (raw === "0") return null; // 显式要 Node 默认（排障用）
  const parsed = Number(raw);
  if (Number.isFinite(parsed) && parsed > 0) return Math.floor(parsed);
  return 8;
}

function parseArgv(argv) {
  const out = { only: "", tsc: false, list: false, summaryOnly: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--only") {
      out.only = String(argv[i + 1] ?? "");
      i += 1;
    } else if (a.startsWith("--only=")) {
      out.only = a.slice("--only=".length);
    } else if (a === "--tsc") {
      out.tsc = true;
    } else if (a === "--list") {
      out.list = true;
    } else if (a === "--summary-only") {
      out.summaryOnly = true;
    } else {
      console.error(`未知参数：${a}`);
      process.exit(2);
    }
  }
  return out;
}

function findTsc() {
  if (process.env.TSC && existsSync(process.env.TSC)) return process.env.TSC;
  const local = join(ROOT, "node_modules", "typescript", "bin", "tsc");
  if (existsSync(local)) return local;
  return resolveFromScript("typescript/bin/tsc");
}

function findTypeRoots() {
  if (process.env.TYPE_ROOTS) return process.env.TYPE_ROOTS;
  const local = join(ROOT, "node_modules", "@types");
  if (existsSync(join(local, "node", "package.json"))) return local;
  const fromScript = resolveFromScript("@types/node/package.json");
  return fromScript ? dirname(dirname(fromScript)) : null;
}

function walk(dir, acc) {
  if (!existsSync(dir)) return acc;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return acc;
  }
  for (const e of entries) {
    const p = join(dir, e.name);
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name)) walk(p, acc);
    } else if (/\.(test|spec)\.(ts|mts|mjs|js)$/.test(e.name)) {
      acc.push(relative(ROOT, p));
    }
  }
  return acc;
}

function findTsconfigs() {
  const found = [];
  const visit = (dir) => {
    if (!existsSync(dir)) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    if (entries.some((e) => e.isFile() && e.name === "tsconfig.json")) found.push(join(dir, "tsconfig.json"));
    for (const e of entries) {
      if (e.isDirectory() && !SKIP_DIRS.has(e.name) && e.name !== "test") visit(join(dir, e.name));
    }
  };
  for (const d of SCAN_DIRS) visit(d);
  return found;
}

function main() {
  const args = parseArgv(process.argv.slice(2));

  if (args.tsc) {
    const configs = findTsconfigs();
    if (configs.length === 0) {
      console.log("没有找到 tsconfig.json，跳过类型检查");
      process.exit(0);
    }
    const tsc = findTsc();
    if (!tsc) {
      console.error("找不到 tsc；设置 TSC=/path/to/typescript/bin/tsc 后重试");
      process.exit(2);
    }
    const typeRoots = findTypeRoots();
    let code = 0;
    for (const cfg of configs) {
      console.log(`\n[tsc] ${cfg}`);
      const tscArgs = [tsc, "--noEmit", "-p", cfg];
      if (typeRoots) tscArgs.push("--typeRoots", typeRoots);
      const r = spawnSync(process.execPath, tscArgs, { stdio: "inherit", cwd: ROOT });
      if (r.status !== 0) code = r.status ?? 1;
    }
    process.exit(code);
  }

  const all = SCAN_DIRS.flatMap((d) => walk(d, [])).sort();
  const files = args.only ? all.filter((f) => f.split("/").includes(args.only) || f.includes(args.only)) : all;

  if (args.list) {
    console.log(files.join("\n") || "（没有测试文件）");
    process.exit(0);
  }

  if (files.length === 0) {
    console.log(args.only ? `没有匹配 --only ${args.only} 的测试文件` : "还没有测试文件");
    process.exit(0);
  }

  console.log(`跑 ${files.length} 个测试文件${args.only ? `（--only ${args.only}）` : ""}`);
  const testTmpRoot = mkdtempSync(join(tmpdir(), "charlie-run-tests-"));
  // 并发上限见 resolveTestConcurrency 的注释：默认 8，避免 63 路并发把墙钟断言压线。
  const concurrency = resolveTestConcurrency(process.env.DOT_TEST_CONCURRENCY);
  const testArgs = [
    "--test",
    "--test-reporter=tap",
    ...(concurrency === null ? [] : [`--test-concurrency=${concurrency}`]),
    ...files,
  ];
  const r = spawnSync(process.execPath, testArgs, {
    cwd: ROOT,
    env: {
      ...process.env,
      TMPDIR: testTmpRoot,
      TEMP: testTmpRoot,
      TMP: testTmpRoot,
      HOME: testTmpRoot,
      USERPROFILE: testTmpRoot,
    },
    encoding: "utf8",
    maxBuffer: 128 * 1024 * 1024,
  });
  let tempRootCleaned = false;
  try {
    rmSync(testTmpRoot, { recursive: true, force: true });
    tempRootCleaned = !existsSync(testTmpRoot);
  } catch {
    tempRootCleaned = false;
  }
  if (r.error) {
    console.error(`启动 node --test 失败：${r.error.message}`);
    process.exit(2);
  }
  const stdout = r.stdout ?? "";
  const stderr = r.stderr ?? "";
  if (!args.summaryOnly || r.status !== 0) process.stdout.write(stdout);
  if (stderr) process.stderr.write(stderr);
  const count = (key) => {
    const match = stdout.match(new RegExp(`^# ${key} (\\d+)`, "m"));
    return match ? Number(match[1]) : null;
  };
  const skipped = [];
  for (const line of stdout.split(/\r?\n/)) {
    if (!/^ok \d+ - .*#\s*(SKIP|TODO)/i.test(line)) continue;
    const name = line.replace(/^ok \d+ - /, "").replace(/\s*#\s*(SKIP|TODO).*$/i, "");
    const reasonMatch = line.match(/#\s*(?:SKIP|TODO)\s*(.*)$/i);
    skipped.push({ name, reason: reasonMatch?.[1]?.trim() || "未提供理由" });
  }
  const summary = {
    ok: r.status === 0,
    exitCode: r.status ?? 1,
    tests: count("tests"),
    pass: count("pass"),
    fail: count("fail"),
    skipped: count("skipped") ?? skipped.length,
    skippedDetails: skipped,
    tempRootCleaned,
    homeIsolated: true,
  };
  console.log(`RUN_TESTS_SUMMARY ${JSON.stringify(summary)}`);
  // 完整跑（非 --only）后接文档/守卫门禁：基线缺失或新增违规会让整条命令非 0。
  let code = r.status ?? 1;
  if (!args.only) {
    try {
      const docs = checkDocs();
      console.log(`DOCS_CHECK ${JSON.stringify({ ok: docs.ok, errors: docs.errors.length, warnings: docs.warnings.length })}`);
      if (!docs.ok && code === 0) code = 1;
    } catch (err) {
      console.error(`DOCS_CHECK 异常：${err instanceof Error ? err.message : String(err)}`);
      if (code === 0) code = 1;
    }
  }
  // 大段 TAP 经管道输出时，process.exit 会截断尚未 flush 的 stdout。
  process.exitCode = code;
}

main();
