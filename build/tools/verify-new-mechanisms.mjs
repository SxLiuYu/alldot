#!/usr/bin/env node
/**
 * verify-new-mechanisms.mjs —— 用隔离夹具验证第一期两个新机制：progress_check 与 worker_conclusion。
 *
 * 两种模型口径：
 *   默认            ：scripted() 假模型，确定性回归，不联网；
 *   --real-model    ：真模型端到端（createPoolModelComplete 走模型池 HTTP），
 *                     仍用临时账本 + USERPROFILE 隔离，绝不写生产账本/记忆。
 *
 * 第 3 轮复核把「跑一条真任务」整项补做：原来只有 scripted 假模型，标题写「真机验证」
 * 名不副实。现在 `--real-model` 是真正的真模型路径；带 --http-port 的集成测试用本地
 * OpenAI 兼容假服务端钉住这条路径，不需要真 key。
 *
 * 必须先设 USERPROFILE 到临时目录再 import 任何 dot 模块，
 * 沿用 local-worker.test.ts:48-63 的隔离模式。
 *
 * 跑法：
 *   node --experimental-strip-types build/tools/verify-new-mechanisms.mjs
 *   node --experimental-strip-types build/tools/verify-new-mechanisms.mjs --real-model
 *   # 集成测试用的假模型池（仅测试）：
 *   node --experimental-strip-types build/tools/verify-new-mechanisms.mjs --real-model --http-port 12345 --model fake
 */

import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";

// ── 1. USERPROFILE 隔离 ──────────────────────────────────────────────────
const MEMORY_HOME = mkdtempSync(join(tmpdir(), "dot-verify-memory-"));
const ORIGINAL_USERPROFILE = process.env.USERPROFILE;
process.env.USERPROFILE = MEMORY_HOME;

const REAL_MEMORY_FILE = join(ORIGINAL_USERPROFILE ?? process.env.HOME ?? "C:\\Users\\user",
  ".allbot", "dot", "memory.jsonl");

function realMemoryText() {
  if (!existsSync(REAL_MEMORY_FILE)) return "";
  try { return readFileSync(REAL_MEMORY_FILE, "utf8"); } catch { return ""; }
}

// 泄漏判定改用内容标记而不是行数对比：run-tests.mjs 把 USERPROFILE 指到整个测试
// 共享的临时 HOME，node --test 并行跑的其他测试文件也会往同一份 memory.jsonl 写，
// 行数天然会动（实测 6→8 造成假失败）。本任务特有的标记出现在真 memory.jsonl
// 里，才说明本脚本把记忆写出了隔离区。
const LEAK_MARKERS = ["real-model.txt", "说明.txt", "做个 6 步的活"];

function realMemoryLeaks() {
  const text = realMemoryText();
  return LEAK_MARKERS.filter((m) => text.includes(m));
}

console.log(`[隔离] USERPROFILE=${MEMORY_HOME}`);
console.log(`[隔离] 真 memory.jsonl = ${REAL_MEMORY_FILE}`);

// 动态 import dot 模块（此时 USERPROFILE 已钉住）
const { migrate } = await import("../dot-core/src/ledger/index.ts");
const { createTask, makeTempDb } = await import("../dot-core/src/ledger/test-helpers.ts");
const { defaultConfig } = await import("../dot-core/src/config.ts");
const {
  createLocalWorkerRuntime,
  createPoolModelComplete,
} = await import("../dot-core/src/dispatch/local-worker.ts");

// ── 2. 夹具 ─────────────────────────────────────────────────────────────
function scripted(turns) {
  let i = 0;
  return {
    complete: async () => {
      const turn = turns[i];
      i += 1;
      return turn ?? { text: "做完了", toolCalls: [] };
    },
  };
}

const ALLOW_JUDGE = () => ({
  tier: 1,
  reason: "测试放行",
  rule: "test.allow",
  handling: "allow",
  sideEffect: "replayable",
  judgeNeeded: false,
});

function setup() {
  const t = makeTempDb();
  migrate(t.db);
  const practiceRoot = mkdtempSync(join(tmpdir(), "dot-verify-practice-"));
  const config = defaultConfig();
  config.practice.root = practiceRoot;
  return { db: t, config, practiceRoot, cleanup: () => { rmSync(practiceRoot, { recursive: true, force: true }); t.cleanup(); } };
}

/** 从命令行参数解析真模型口径。--http-port 与 --model 只给集成测试用。 */
function parseArgs(argv) {
  const useRealModel = argv.includes("--real-model");
  const portIndex = argv.indexOf("--http-port");
  const modelIndex = argv.indexOf("--model");
  return {
    useRealModel,
    httpPort: portIndex >= 0 ? Number(argv[portIndex + 1]) : null,
    model: modelIndex >= 0 ? argv[modelIndex + 1] : undefined,
  };
}

/**
 * 真模型 complete：走 OpenAI 兼容 chat/completions。
 * --http-port 给了就用本地假服务端（集成测试），否则读 ~/.allbot/allbot.json 的 local 供应商
 * （只读 key，账本/记忆仍落临时 home）。
 */
function realModelComplete(args) {
  const endpoint = () => {
    if (args.httpPort !== null) {
      return { baseUrl: `http://127.0.0.1:${args.httpPort}/v1`, apiKey: "test-key" };
    }
    const realAllbot = join(ORIGINAL_USERPROFILE ?? process.env.HOME ?? "C:\\Users\\user", ".allbot", "allbot.json");
    const raw = JSON.parse(readFileSync(realAllbot, "utf8"));
    const local = raw?.models?.providers?.local ?? {};
    const baseUrl = (local.baseUrl ?? "http://127.0.0.1:3065/v1").replace(/\/$/, "");
    const apiKey = local.apiKey ?? "";
    if (!apiKey || apiKey === "local") throw new Error("模型池 key 未配置：请先跑 apply-allbot-config.mjs --api-key");
    return { baseUrl, apiKey };
  };
  return createPoolModelComplete(defaultConfig(), args.model ?? undefined, endpoint);
}

// ── 3. 任务 A：跑一条任务 → 至少 1 条 worker_conclusion ──────────────────
function runTaskA(complete) {
  const f1 = setup();
  const taskA = createTask(f1.db.db, { intent: "写一个说明文件", state: "queued" });
  const turnsA = [
    { text: "我先写文件。", toolCalls: [{ id: "c1", name: "practice", arguments: JSON.stringify({ action: "write", path: "说明.txt", content: "你好" }) }] },
    { text: "写好了：说明.txt", toolCalls: [] },
  ];
  // 真模型口径下 complete 由调用方给定；默认用 scripted。
  const effectiveComplete = complete ?? scripted(turnsA).complete;
  const rtA = createLocalWorkerRuntime({ db: f1.db.db, config: f1.config, complete: effectiveComplete, handDeps: { judge: ALLOW_JUDGE }, maxSteps: 5 });
  return { f1, taskA, rtA, turnCount: turnsA.length };
}

// ── 4. 任务 B：超过 5 步 → progress_check 至少 1 条 ─────────────────────
// 这条测的是「步数过 5 就审查」的机制，必须确定性地走满 6 步，所以固定用 scripted；
// 真模型口径只作用于任务 A（第五组验收 1 的「跑一条真任务」由 A 满足）。
function runTaskB() {
  const f2 = setup();
  const taskB = createTask(f2.db.db, { intent: "先建目录再写文件", state: "queued" });
  const steps = ["mkdir a", "write a/1.txt", "write a/2.txt", "mkdir b", "write b/1.txt", "汇总成 index.md", "做完了"];
  const turnsB = steps.map((text, i) => ({
    text,
    toolCalls: i < steps.length - 1
      ? [{ id: `c${i + 1}`, name: "practice", arguments: JSON.stringify({ action: "write", path: `out/${i}.txt`, content: `step ${i}` }) }]
      : [],
  }));
  const rtB = createLocalWorkerRuntime({ db: f2.db.db, config: f2.config, complete: scripted(turnsB).complete, handDeps: { judge: ALLOW_JUDGE }, maxSteps: 20 });
  return { f2, taskB, rtB, turnCount: steps.length };
}

/**
 * 跑完整验证，返回结果对象。导出给测试注入 complete；CLI 直接调用。
 */
export async function runVerification({ complete = null, onLog = console.log } = {}) {
  const a = runTaskA(complete);
  const { runId: runA } = await a.rtA.run({ sessionKey: `task:${a.taskA}`, message: "写一个说明文件" });
  const resultA = await a.rtA.waitForRun({ runId: runA, timeoutMs: 30_000 });
  onLog(`\n[任务 A] worker_conclusion 任务结果：${resultA.status} error=${resultA.error ?? ""}`);

  const conclusions = a.f1.db.db.prepare("SELECT payload_json FROM events WHERE task_id = ? AND type = 'worker_conclusion' ORDER BY seq DESC")
    .all(a.taskA);
  const wcCount = conclusions.length;
  onLog(`[任务 A] worker_conclusion 事件数 = ${wcCount}`);
  if (wcCount >= 1) onLog(`[任务 A] payload = ${conclusions[0].payload_json}`);

  const b = runTaskB();
  const { runId: runB } = await b.rtB.run({ sessionKey: `task:${b.taskB}`, message: "做个 6 步的活" });
  const resultB = await b.rtB.waitForRun({ runId: runB, timeoutMs: 30_000 });
  onLog(`\n[任务 B] progress_check 任务结果：${resultB.status} error=${resultB.error ?? ""}`);

  const progressRows = b.f2.db.db.prepare("SELECT payload_json FROM events WHERE task_id = ? AND type = 'progress_check' ORDER BY seq")
    .all(b.taskB);
  const pcCount = progressRows.length;
  onLog(`[任务 B] progress_check 事件数 = ${pcCount}（步 5/10/15…各一次）`);
  if (pcCount >= 1) onLog(`[任务 B] 第一条 payload = ${progressRows[0].payload_json}`);

  a.f1.cleanup();
  b.f2.cleanup();

  const leaks = realMemoryLeaks();
  onLog(`\n[隔离] 真 memory.jsonl 无本任务泄漏：${leaks.length === 0 ? "通过" : `失败（命中标记：${leaks.join("、")}）`}`);
  const passed = wcCount >= 1 && pcCount >= 1 && leaks.length === 0;
  return { passed, wcCount, pcCount, leaks };
}

// ── 5. CLI 入口 ─────────────────────────────────────────────────────────
const invokedDirectly = (() => {
  try { return process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href; }
  catch { return true; }
})();

if (invokedDirectly) {
  const args = parseArgs(process.argv.slice(2));
  const complete = args.useRealModel ? realModelComplete(args) : null;
  console.log(`[模型] ${args.useRealModel ? `真模型池${args.httpPort !== null ? `（假 HTTP 服务端 port=${args.httpPort}）` : ""}` : "scripted 假模型（默认）"}`);
  const result = await runVerification({ complete });
  console.log(`\n${result.passed ? "✅ 全部通过" : "❌ 有失败"}`);
  console.log(`  worker_conclusion ≥ 1：${result.wcCount >= 1 ? `通过 (${result.wcCount})` : `失败 (${result.wcCount})`}`);
  console.log(`  progress_check ≥ 1：${result.pcCount >= 1 ? `通过 (${result.pcCount})` : `失败 (${result.pcCount})`}`);
  console.log(`  真 memory.jsonl 无本任务泄漏：${result.leaks.length === 0 ? "通过" : `失败（命中标记：${result.leaks.join("、")}）`}`);

  if (ORIGINAL_USERPROFILE === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = ORIGINAL_USERPROFILE;
  try { rmSync(MEMORY_HOME, { recursive: true, force: true }); } catch { /* 清不掉就算了 */ }
  process.exitCode = result.passed ? 0 : 1;
}
