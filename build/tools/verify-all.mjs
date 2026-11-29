#!/usr/bin/env node
/**
 * build/tools/verify-all.mjs —— 一键全量验收：把日常要跑的三条命令固化成一条。
 *
 * 顺序与判据：
 * 1. node build/tools/run-tests.mjs --summary-only   → RUN_TESTS_SUMMARY 的 fail=0
 * 2. node build/tools/run-tests.mjs --tsc            → 退出码 0（tsc 路径按 run-tests
 *   的 findTsc/findTypeRoots 自动找，本机无需设 env）
 * 3. node build/tools/accept-phase1.mjs --json       → ok=true（含真机项 S13/S23，
 *   内嵌引擎在 build/runtime/zcode/ 时自动探测）
 *
 * 输出人读摘要，任一步失败退出码 1。这个脚本只编排、不判定——判定全在上面
 * 三个工具自己身上。
 */

import { spawnSync } from "node:child_process";
import { dirname as pathDirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(pathDirname(fileURLToPath(import.meta.url)), "..", "..");

function run(command, args, { timeoutMs = 900_000 } = {}) {
  const result = spawnSync(command, args, { cwd: ROOT, encoding: "utf8", timeout: timeoutMs, windowsHide: true, maxBuffer: 128 * 1024 * 1024 });
  return {
    ok: result.status === 0 && result.error === undefined,
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    error: result.error?.message ?? null,
  };
}

function parseTestSummary(stdout) {
  const line = stdout.split(/\r?\n/).find((x) => x.startsWith("RUN_TESTS_SUMMARY "));
  return line === undefined ? null : JSON.parse(line.slice("RUN_TESTS_SUMMARY ".length));
}

function main() {
  const results = [];
  let failed = false;

  console.log("== [1/3] run-tests（全量测试，HOME 隔离）==");
  const tests = run(process.execPath, ["build/tools/run-tests.mjs", "--summary-only"]);
  const summary = tests.ok ? parseTestSummary(tests.stdout) : null;
  const testsOk = tests.ok && summary !== null && summary.fail === 0;
  results.push({ step: "run-tests", ok: testsOk, detail: summary ? `${summary.pass}/${summary.tests} pass，fail=${summary.fail}` : `exit=${tests.status}${tests.error ? ` ${tests.error}` : ""}` });
  console.log(results.at(-1).detail);
  if (!testsOk) {
    console.log(`--- stdout tail ---` + String.fromCharCode(10) + tests.stdout.slice(-4000));
    console.log(`--- stderr tail ---` + String.fromCharCode(10) + tests.stderr.slice(-2000));
    failed = true;
  }

  console.log("== [2/3] 类型检查 --tsc ==");
  if (!failed) {
    const tsc = run(process.execPath, ["build/tools/run-tests.mjs", "--tsc"], { timeoutMs: 600_000 });
    results.push({ step: "tsc", ok: tsc.ok, detail: tsc.ok ? "0 error" : `exit=${tsc.status}\n${(tsc.stdout + tsc.stderr).slice(-3000)}` });
    console.log(results.at(-1).detail);
    if (!tsc.ok) failed = true;
  }

  console.log("== [3/3] 离线验收门禁（含真机项 S13/S23）==");
  if (!failed) {
    const accept = run(process.execPath, ["build/tools/accept-phase1.mjs", "--json"], { timeoutMs: 900_000 });
    let acceptDetail = `exit=${accept.status}`;
    let acceptOk = accept.ok;
    try {
      const json = JSON.parse(accept.stdout);
      acceptDetail = `${json.passed} PASS / ${json.skipped} SKIP / ${json.failed} FAIL`;
      acceptOk = json.ok === true;
    } catch { /* JSON 解析失败按未通过处理，下面 ok=false 已覆盖 */ }
    results.push({ step: "accept-phase1", ok: acceptOk && accept.ok, detail: acceptDetail });
    console.log(results.at(-1).detail);
    if (!acceptOk || !accept.ok) {
      console.log(accept.stdout.slice(-3000));
      failed = true;
    }
  }

  console.log("");
  for (const result of results) console.log(`${result.ok ? "PASS" : "FAIL"}  ${result.step}：${result.detail.split("\n")[0]}`);
  console.log(failed ? "verify-all：FAIL" : "verify-all：PASS");
  process.exit(failed ? 1 : 0);
}

main();
