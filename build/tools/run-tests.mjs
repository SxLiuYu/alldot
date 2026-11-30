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
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { tmpdir } from "node:os";

const ROOT = process.cwd();
const GLOBAL_TSC = "C:/allbot-public/node_modules/typescript/bin/tsc";
const EXTRA_TSC_CANDIDATES = [
  "D:/AI项目/aidang/node_modules/typescript/bin/tsc",
  "D:/AI项目/openclaw-clients/electron_desktop/node_modules/typescript/bin/tsc",
  "/usr/local/code-server-4.104.0/node_modules/typescript/bin/tsc",
  "/opt/runtime/nodejs/node_modules/typescript/bin/tsc",
];
const SCAN_DIRS = ["build/dot-core", "build/dot-bridge", "build/tools", "build/_canary"];
const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "out"]);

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
  for (const candidate of [GLOBAL_TSC, ...EXTRA_TSC_CANDIDATES]) if (existsSync(candidate)) return candidate;
  return null;
}

function findTypeRoots() {
  if (process.env.TYPE_ROOTS) return process.env.TYPE_ROOTS;
  // 本地 node_modules/@types 优先——CI 全新 clone 后就靠它。
  // 本机那几个全局候选是历史遗留，留作兜底。
  const local = join(ROOT, "node_modules", "@types");
  if (existsSync(join(local, "node", "package.json"))) return local;
  const candidates = [
    "D:/AI项目/laopodada/laopodada-main/node_modules/@types",
    "/opt/runtime/nodejs/node_modules/@types",
    "/usr/local/code-server-4.104.0/node_modules/@types",
  ];
  for (const candidate of candidates) if (existsSync(join(candidate, "node", "package.json"))) return candidate;
  return null;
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
  const testTmpRoot = mkdtempSync(join(tmpdir(), "alldot-run-tests-"));
  const r = spawnSync(process.execPath, ["--test", "--test-reporter=tap", ...files], {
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
  // 大段 TAP 经管道输出时，process.exit 会截断尚未 flush 的 stdout。
  process.exitCode = r.status ?? 1;
}

main();
