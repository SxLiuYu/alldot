#!/usr/bin/env node
/** 三条固定命令的双跑一致性、残留与全局配置哈希复核。 */

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { configHashesEqual, hashConfigRoots } from "../dot-core/src/agents/zcode/isolation.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..", "..");
const args = process.argv.slice(2);
function option(name, fallback) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : fallback;
}
const runs = Math.max(1, Number(option("--runs", 2)));
const outputDir = resolve(option("--output-dir", join(ROOT, "docs", "evidence", "cold-start")));
mkdirSync(outputDir, { recursive: true });

const globalRoots = [".zcode", ".dsh", ".allbot"].map((name) => join(homedir(), name));
const globalBefore = hashConfigRoots(globalRoots);
const commands = [
  ["run-tests", ["build/tools/run-tests.mjs"]],
  ["accept-human", ["build/tools/accept-phase1.mjs"]],
  ["accept-json", ["build/tools/accept-phase1.mjs", "--json"]],
];
const runResults = [];

function parseTestSummary(stdout) {
  const line = stdout.split(/\r?\n/).filter((x) => x.startsWith("RUN_TESTS_SUMMARY ")).pop();
  return line ? JSON.parse(line.slice("RUN_TESTS_SUMMARY ".length)) : null;
}

for (let runNumber = 1; runNumber <= runs; runNumber += 1) {
  const runTmp = mkdtempSync(join(tmpdir(), `charlie-cold-start-run${runNumber}-`));
  const runOut = join(outputDir, `run${runNumber}`);
  mkdirSync(runOut, { recursive: true });
  const records = [];
  for (const [name, commandArgs] of commands) {
    const started = Date.now();
    const result = spawnSync(process.execPath, commandArgs, {
      cwd: ROOT,
      env: { ...process.env, TMPDIR: runTmp, TEMP: runTmp, TMP: runTmp },
      encoding: "utf8",
      maxBuffer: 128 * 1024 * 1024,
      timeout: 15 * 60_000,
    });
    const durationMs = Date.now() - started;
    const stdout = result.stdout ?? "";
    const stderr = result.stderr ?? "";
    writeFileSync(join(runOut, `${name}.stdout.txt`), stdout);
    writeFileSync(join(runOut, `${name}.stderr.txt`), stderr);
    const record = {
      name,
      command: `node ${commandArgs.join(" ")}`,
      exitCode: result.status,
      signal: result.signal,
      durationMs,
      error: result.error?.message ?? null,
      testSummary: name === "run-tests" ? parseTestSummary(stdout) : null,
      json: name === "accept-json" ? (() => { try { return JSON.parse(stdout); } catch { return null; } })() : null,
    };
    records.push(record);
    console.log(`run${runNumber} ${name}: exit=${result.status} ${durationMs}ms`);
  }
  const leftovers = existsSync(runTmp) ? readdirSync(runTmp) : [];
  runResults.push({ runNumber, records, leftoversBeforeCleanup: leftovers });
  rmSync(runTmp, { recursive: true, force: true });
}

const signature = (run) => ({
  tests: run.records.find((r) => r.name === "run-tests")?.testSummary,
  human: (() => {
    const text = readFileSync(join(outputDir, `run${run.runNumber}`, "accept-human.stdout.txt"), "utf8");
    const line = text.split(/\r?\n/).find((x) => x.startsWith("Charlie 一期离线验收：")) ?? "";
    return line.replace(/，耗时 [0-9.]+s/, "");
  })(),
  checks: run.records.find((r) => r.name === "accept-json")?.json?.checks?.map((c) => ({ id: c.id, status: c.status })) ?? null,
});
const firstSignature = signature(runResults[0]);
const consistent = runResults.every((run) => JSON.stringify(signature(run)) === JSON.stringify(firstSignature));
const allCommandsZero = runResults.every((run) => run.records.every((record) => record.exitCode === 0));
const testSummariesPresent = runResults.every((run) => run.records.find((r) => r.name === "run-tests")?.testSummary?.ok === true);
const expectedIds = Array.from({ length: 27 }, (_, index) => `S${index + 1}`);
const checksComplete = runResults.every((run) => {
  const report = run.records.find((r) => r.name === "accept-json")?.json;
  return report?.ok === true && report.checks?.length === 27 && expectedIds.every((id) => report.checks.some((check) => check.id === id));
});
const noLeftovers = runResults.every((run) => run.leftoversBeforeCleanup.length === 0);
const globalAfter = hashConfigRoots(globalRoots);
const globalConfigUnchanged = configHashesEqual(globalBefore, globalAfter);
const summary = {
  ok: consistent && allCommandsZero && testSummariesPresent && checksComplete && noLeftovers && globalConfigUnchanged,
  runs,
  consistent,
  allCommandsZero,
  testSummariesPresent,
  checksComplete,
  noLeftovers,
  globalConfigUnchanged,
  globalRoots,
  signatures: runResults.map(signature),
  runResults,
};
writeFileSync(join(outputDir, "cold-start-summary.json"), `${JSON.stringify(summary, null, 2)}\n`);
console.log(JSON.stringify({ ok: summary.ok, runs, consistent, allCommandsZero, testSummariesPresent, checksComplete, noLeftovers, globalConfigUnchanged }));
if (!summary.ok) process.exitCode = 1;
