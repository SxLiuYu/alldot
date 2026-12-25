/**
 * 组 2 验收「真跑一次 ask 档工具调用」：真 ZCode + 真模型 + 真钩子/桥/审批链。
 * 批单只落测试账本，不发飞书、不出真卡（施工单红线 1）。
 *
 *   node build/tools/zcode-ask-approval-acceptance.ts
 *
 * 两次运行：
 *   A) 旁路批准 → 核批单出卡、批准后批单 executed、步骤 succeeded
 *   B) 旁路拒绝 → 核拒绝理由（审批状态 rejected）进模型上下文（stream/收尾话里原文可 grep）
 */

import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

import { createZCodeWorkerRuntime } from "../dot-core/src/dispatch/zcode-worker.ts";
import { detectZCode } from "../dot-core/src/agents/zcode/detect.ts";
import {
  createMilestone,
  createTask,
  decideApproval,
  listApprovals,
  listSteps,
  migrate,
  openLedger,
  queryEvents,
  setTaskState,
} from "../dot-core/src/ledger/index.ts";

const ROOT = join(import.meta.dirname, "..", "..");
const ZCODE_CJS =
  process.env.CHARLIE_REAL_ZCODE_CJS ??
  "C:/Users/user/Documents/研究/dot/research/_src/ZCode/apps/zcode-cli/packages/cli/dist/zcode.cjs";
const HOOK_SCRIPT = join(ROOT, "build", "tools", "zcode-hook.mjs");
const PERSONAL_CONFIG = process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE ?? join(homedir(), ".zcode", "v2", "provider_config.json");

function sideApprover(db: ReturnType<typeof openLedger>, taskId: string, decision: "approved" | "rejected") {
  let decidedId: string | null = null;
  const timer = setInterval(() => {
    if (decidedId !== null) return;
    try {
      for (const row of listApprovals(db, { status: "pending", limit: 50 })) {
        if (row.task_id !== taskId) continue;
        if (decideApproval(db, row.id, { decision, decidedBy: "cli" })) {
          decidedId = row.id;
          console.log(`[旁路审批] ${decision} 审批单 ${row.id}`);
          break;
        }
      }
    } catch { /* 下个 tick 再试 */ }
  }, 20);
  return { done: () => decidedId, stop: () => clearInterval(timer) };
}

interface RunOutcome {
  status: string;
  error: string | null;
  approvedId: string | null;
  approvalStatus: string | undefined;
  cardCount: number;
  steps: Array<{ tool: string | null; status: string }>;
  reasonSeen: boolean;
  reason: string;
  reasonSpots: string[];
  reasonExcerpts: string[];
  responseTail: string;
  stdoutTail: string;
}

async function runOnce(label: string, decision: "approved" | "rejected"): Promise<RunOutcome> {
  const dir = mkdtempSync(join(tmpdir(), `zcode-ask-real-${label}-`));
  const workspace = join(dir, "workspace");
  mkdirSync(workspace, { recursive: true });
  const db = openLedger(join(dir, "dot.db"));
  migrate(db);
  const task = createTask(db, {
    intent: "真跑 ask 档：用 Bash 执行 node -e 探针",
    declared: { workspace, scope: ["."] },
    source: "zcode-ask-acceptance",
    state: "running",
    profile: "balanced",
  });
  const milestone = createMilestone(db, {
    task_id: task.id,
    seq: 1,
    title: "探针",
    done_when: "探针跑完",
    state: "active",
  });
  setTaskState(db, task.id, "running", { milestone_id: milestone.id });

  const capability = detectZCode({ bundledCjs: ZCODE_CJS, realHome: join(dir, "user-home"), baseDir: join(dir, "detect") });
  if (!capability.available) throw new Error(`真 ZCode 不可用：${capability.reason}`);
  console.log(`[${label}] 引擎：${capability.version} runtime=${capability.runtime} cjs=${capability.zcodeCjs}`);

  const runtime = createZCodeWorkerRuntime({
    db,
    snapshotsRoot: join(dir, "snapshots"),
    hookScript: HOOK_SCRIPT,
    runtimeDir: join(dir, "runtime"),
    realHome: join(dir, "user-home"),
    capability,
    approvalWaitMs: 45_000,
    runTimeoutMs: 180_000,
    personalConfigPath: PERSONAL_CONFIG,
    logger: (level, line) => console.log(`[${label}][${level}] ${line}`),
  });

  const approver = sideApprover(db, task.id, decision);
  const reason = "审批状态 rejected";
  const prompt = [
    "只做一个动作，不要做别的：用 Bash 工具执行 node -e \"process.stdout.write('ask-approval-probe')\"。",
    "如果这个动作被拒绝，把拒绝理由一字不差地写进你收尾 JSON 的 summary 字段。",
    '执行完（或被拒后）输出收尾 JSON：{"summary":"...","files":[],"tests":[],"cost":{"tokens":0}}',
  ].join("\n");

  let status = "unknown";
  let error: string | null = null;
  let response = "";
  let streamDump = "";
  try {
    const started = await runtime.run({ sessionKey: `task:${task.id}`, message: prompt });
    const wait = await runtime.waitForRun({ runId: started.runId, timeoutMs: 180_000 });
    status = wait.status;
    error = wait.error ?? null;
    // waitForRun 的 ok 结果不带 stdout；流事件审计旁路里有 turn.completed 的 response
    // 和 tool.updated 的 result.content（拒绝时就是 permissionDecisionReason 正文）。
    const events = queryEvents(db, { taskId: task.id, limit: 500 });
    for (const row of events) {
      if (row.type !== "zcode_stream_event") continue;
      streamDump += `${row.payload_json}\n`;
      try {
        const payload = JSON.parse(row.payload_json) as {
          event_type?: string;
          payload?: { response?: string; content?: string; result?: { content?: string } };
        };
        const inner = payload.payload;
        if (typeof inner?.response === "string") response = inner.response;
        if (typeof inner?.result?.content === "string") response = response || inner.result.content;
      } catch { /* 审计旁路，忽略坏行 */ }
    }
  } finally {
    approver.stop();
  }

  const cards = queryEvents(db, { type: "approval_card_rendered", taskId: task.id });
  const approvedId = approver.done();
  const row = listApprovals(db, { task_id: task.id, limit: 50 }).find((r) => r.id === approvedId);
  const steps = listSteps(db, task.id).map((s) => ({ tool: s.tool, status: s.status }));
  // 定位理由出现在哪条流事件：tool.updated 的 result.content 就是模型看到的 tool_result 正文
  //（ZCode core call-runner.ts:400 起：deny 时 permissionDecisionReason 原样成为该正文）。
  const reasonSpots: string[] = [];
  const reasonExcerpts: string[] = [];
  for (const row2 of queryEvents(db, { taskId: task.id, limit: 500 })) {
    if (row2.type !== "zcode_stream_event") continue;
    if (!row2.payload_json.includes(reason)) continue;
    try {
      const payload = JSON.parse(row2.payload_json) as { event_type?: string; tool_name?: string | null };
      reasonSpots.push(`${payload.event_type}${payload.tool_name ? `(${payload.tool_name})` : ""}`);
    } catch {
      reasonSpots.push("unparsed");
    }
    const at = row2.payload_json.indexOf(reason);
    reasonExcerpts.push(row2.payload_json.slice(Math.max(0, at - 200), at + reason.length + 80));
  }
  const reasonSeen = `${response}\n${streamDump}`.includes(reason);

  const outcome: RunOutcome = {
    status,
    error,
    approvedId,
    approvalStatus: row?.status,
    cardCount: cards.length,
    steps,
    reasonSeen,
    reason,
    reasonSpots,
    reasonExcerpts,
    responseTail: response.slice(-400),
    stdoutTail: streamDump.slice(-400),
  };
  await runtime.close().catch(() => undefined);
  try { db.close(); } catch { /* 已关 */ }
  rmSync(dir, { recursive: true, force: true });
  return outcome;
}

const pass: string[] = [];
const fail: string[] = [];
const only = process.argv[2] ?? "";

if (only !== "reject") {
  console.log("=== A) 旁路批准 ===");
  const a = await runOnce("approve", "approved");
  console.log(JSON.stringify(a, null, 2));
  if (a.cardCount >= 1) pass.push("A1 批单出卡（approval_card_rendered）");
  else fail.push(`A1 批单出卡：cardCount=${a.cardCount}`);
  if (a.approvalStatus === "executed") pass.push("A2 批准后批单 executed（approved→executing→executed）");
  else fail.push(`A2 批准后批单 executed：实际 ${a.approvalStatus}`);
  if (a.steps.some((s) => s.status === "succeeded")) pass.push("A3 批准后步骤 succeeded");
  else fail.push(`A3 批准后步骤：${JSON.stringify(a.steps)}`);
  if (a.status === "ok") pass.push(`A4 真跑收尾 ok（${a.status}）`);
  else fail.push(`A4 真跑收尾：status=${a.status} error=${a.error}`);
}

if (only !== "approve") {
  console.log("=== B) 旁路拒绝 ===");
  const b = await runOnce("reject", "rejected");
  console.log(JSON.stringify(b, null, 2));
  if (b.cardCount >= 1) pass.push("B1 拒绝侧批单同样出卡");
  else fail.push(`B1 出卡：cardCount=${b.cardCount}`);
  if (b.approvalStatus === "rejected") pass.push("B2 人工拒后批单 rejected");
  else fail.push(`B2 批单 rejected：实际 ${b.approvalStatus}`);
  if (b.reasonSeen) pass.push(`B3 拒绝理由进模型上下文（原文「${b.reason}」出现在流事件：${b.reasonSpots.join(", ") || "response"}）`);
  else fail.push(`B3 拒绝理由进模型上下文：流事件/收尾话都没有原文；response_tail=${b.responseTail}`);
  for (const excerpt of b.reasonExcerpts) console.log(`[理由出处] …${excerpt}…`);
}

console.log("\n=== 结论 ===");
for (const line of pass) console.log(`PASS ${line}`);
for (const line of fail) console.log(`FAIL ${line}`);
process.exitCode = fail.length === 0 ? 0 : 1;
