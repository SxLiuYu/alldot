#!/usr/bin/env node
/** 一期离线验收门禁：S1–S27，JSON 契约 { ok, passed, skipped, failed, checks }。 */

import {
  CHECK_DEFINITIONS,
  cleanupAcceptanceRoot,
  initializeAcceptanceRoot,
  runPhase1Checks,
} from "./phase1/checks.mjs";

function parseArgs(argv) {
  const options = { json: false, only: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--json") options.json = true;
    else if (arg === "--only") options.only.push(...String(argv[++i] ?? "").split(",").filter(Boolean));
    else if (arg.startsWith("--only=")) options.only.push(...arg.slice(7).split(",").filter(Boolean));
    else if (arg === "--help" || arg === "-h") {
      console.log("用法：node build/tools/accept-phase1.mjs [--json] [--only S1,S2]");
      process.exit(0);
    } else {
      console.error(`未知参数：${arg}`);
      process.exit(2);
    }
  }
  return options;
}

const options = parseArgs(process.argv.slice(2));
initializeAcceptanceRoot();
const started = Date.now();
let report;
try {
  report = await runPhase1Checks(options);
} catch (error) {
  report = {
    ok: false,
    passed: 0,
    skipped: 0,
    failed: 1,
    checks: [{ id: "RUNNER", name: "验收运行器", ok: false, status: "FAIL", evidence: error instanceof Error ? error.stack ?? error.message : String(error) }],
  };
} finally {
  cleanupAcceptanceRoot();
}

if (options.json) {
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
} else {
  const selected = options.only.length > 0 ? options.only : CHECK_DEFINITIONS.map(([id]) => id);
  console.log(`Charlie 一期离线验收：passed=${report.passed} skipped=${report.skipped} failed=${report.failed} total=${selected.length}，耗时 ${((Date.now() - started) / 1000).toFixed(1)}s`);
  for (const check of report.checks) {
    console.log(`${check.status} ${check.id} ${check.name}`);
    console.log(`     ${check.evidence}`);
    if (check.skipped) console.log(`     SKIP 复跑条件：${check.skipped}`);
    if (check.platformNote) console.log(`     PLATFORM NOTE：${check.platformNote}`);
  }
  if (!report.ok) console.log("结论：FAIL（退出码 1）");
  else console.log("结论：PASS");
}

process.exitCode = report.ok ? 0 : 1;
