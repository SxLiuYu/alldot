/**
 * src/hands/phone-task.test.ts —— 手机任务手的验收（言出 MCP 用假 transport）。
 *
 * 钉住：
 * 1. 动作别名、参数裁剪与限幅（goal 4000 / answer 2000 / steer 4000 / wait 1..8 / list 1..50）；
 * 2. 三个只读动作：1 档 allow、无审批、MCP 工具名与参数正确、摘要带状态、artifact 不含 token；
 * 3. 四个写动作：先出卡、批准前不碰 MCP；批准后执行；下一次再出卡（不吃自动同意与同类免卡）；
 * 4. 拒绝后不执行，再调仍然出卡；
 * 5. waiting_on_phone 摘要要提示在手机上本人操作；
 * 6. 缺 token / 开关关闭：prepare 失败，不碰 MCP、不落步骤、不出卡；
 * 7. 手机侧错误码原样保留。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { decideApproval, getArtifact, listApprovals, listSteps, migrate } from "../ledger/index.ts";
import { createTask, makeTempDb } from "../ledger/test-helpers.ts";
import { defaultConfig } from "../config.ts";
import type { TierVerdict } from "../gate/types.ts";
import type { McpHttpResponse, McpTransport } from "../mcp/client.ts";
import type { HandDeps } from "./hand.ts";
import { DOT_HAND_TOOL_NAMES } from "./hand.ts";
import { IDENTITY_TRACKED_TOOLS } from "./index.ts";
import {
  adjustPhoneTaskVerdict,
  createPhoneTaskHand,
  filterPhoneTaskParams,
  formatPhoneTaskSummary,
  isPhoneTaskReadOnly,
  normalizePhoneTaskAction,
  validatePhoneTaskRequest,
  PHONE_TASK_TOOL_MAP,
} from "./phone-task.ts";

const TOKEN = "unit-test-token-not-real-42";
const CONVERSATION = "mcp-11111111-2222-3333-4444-555555555555";

interface Fixture {
  deps: HandDeps;
  tokenFile: string;
  cleanup: () => void;
}

function makeFixture(token: string | null = TOKEN): Fixture {
  const tmp = makeTempDb();
  migrate(tmp.db);
  const tokenFile = join(tmp.dir, "phone-mcp-token");
  if (token !== null) writeFileSync(tokenFile, `  ${token}\n`, "utf8");
  const config = defaultConfig();
  config.phone.enabled = true;
  config.phone.token_file = tokenFile;
  return { deps: { db: tmp.db, config }, tokenFile, cleanup: () => tmp.cleanup() };
}

interface Call {
  name: string;
  args: Record<string, unknown>;
  authorization: string;
}

function rpc(id: unknown, result: unknown): McpHttpResponse {
  return {
    status: 200,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id, result }),
  };
}

type Reply = unknown | { __errorText: string };

function jsonResult(obj: unknown): unknown {
  return { content: [{ type: "text", text: JSON.stringify(obj) }] };
}

function makePhoneTransport(
  handler: (name: string, args: Record<string, unknown>) => Reply | Promise<Reply>,
): { transport: McpTransport; calls: Call[] } {
  const calls: Call[] = [];
  const transport: McpTransport = {
    async post(body: string, headers: Record<string, string>): Promise<McpHttpResponse> {
      const message = JSON.parse(body) as Record<string, unknown>;
      const method = String(message["method"] ?? "");
      if (method === "initialize") return rpc(message["id"], { protocolVersion: "2025-06-18" });
      if (method === "notifications/initialized") return { status: 202, headers: {}, body: "" };
      if (method === "tools/call") {
        const params = message["params"] as { name: string; arguments?: Record<string, unknown> };
        const args = params.arguments ?? {};
        calls.push({
          name: params.name,
          args,
          authorization: headers["authorization"] ?? headers["Authorization"] ?? "",
        });
        const reply = await handler(params.name, args);
        if (reply !== null && typeof reply === "object" && "__errorText" in (reply as Record<string, unknown>)) {
          const text = String((reply as { __errorText: unknown }).__errorText ?? "");
          return rpc(message["id"], { isError: true, content: [{ type: "text", text }] });
        }
        return rpc(message["id"], reply);
      }
      return { status: 404, headers: {}, body: "" };
    },
  };
  return { transport, calls };
}

const PAYLOADS: Record<string, Record<string, unknown>> = {
  mika_list_tasks: {
    tasks: [
      {
        task_id: "mcp-task-1",
        status: "running",
        goal: "打开设置",
        conversation: CONVERSATION,
        started_at_ms: 1_700_000_000_000,
      },
    ],
  },
  mika_task_status: {
    task_id: "mcp-task-1",
    status: "waiting_for_answer",
    question: "要打开哪个设置？",
    options: ["显示", "声音"],
    goal: "打开设置",
    conversation: CONVERSATION,
    started_at_ms: 1_700_000_000_000,
    answerable: true,
  },
  mika_wait_task: {
    task_id: "mcp-task-1",
    status: "done",
    answer: "设置已经打开",
    conversation: CONVERSATION,
    changed: true,
  },
  mika_run_task: {
    task_id: "mcp-task-9",
    status: "starting",
    goal: "打开设置",
    conversation: CONVERSATION,
  },
  mika_answer: { task_id: "mcp-task-1", accepted: true },
  mika_steer_task: { task_id: "mcp-task-1", message_id: "msg-7", accepted: true },
  mika_cancel_task: { task_id: "mcp-task-1", cancelled: true, status: "cancelled" },
};

test("动作别名：中英文都认，不认识回 null", () => {
  assert.equal(normalizePhoneTaskAction("TASKS"), "list");
  assert.equal(normalizePhoneTaskAction("任务列表"), "list");
  assert.equal(normalizePhoneTaskAction("下发"), "run");
  assert.equal(normalizePhoneTaskAction("回答"), "answer");
  assert.equal(normalizePhoneTaskAction("补充"), "steer");
  assert.equal(normalizePhoneTaskAction("取消"), "cancel");
  assert.equal(normalizePhoneTaskAction("等待"), "wait");
  assert.equal(normalizePhoneTaskAction("重启手机"), null);
  assert.equal(normalizePhoneTaskAction(undefined), null);
});

test("参数裁剪：按手机侧上限截断与限幅，多余键不递", () => {
  const longGoal = "开".repeat(4_500);
  assert.equal(String(filterPhoneTaskParams("run", { goal: longGoal })["goal"]).length, 4_000);
  assert.deepEqual(filterPhoneTaskParams("run", { goal: " 打开设置 ", conversation: CONVERSATION }), {
    goal: "打开设置",
    conversation: CONVERSATION,
  });
  assert.deepEqual(filterPhoneTaskParams("wait", { task_id: "t1", timeout_s: 99 }), { task_id: "t1", timeout_s: 8 });
  assert.deepEqual(filterPhoneTaskParams("wait", { task_id: "t1" }), { task_id: "t1", timeout_s: 8 });
  assert.deepEqual(filterPhoneTaskParams("wait", { task_id: "t1", timeout_s: 0 }), { task_id: "t1", timeout_s: 1 });
  assert.deepEqual(filterPhoneTaskParams("list", { limit: 999 }), { limit: 50 });
  assert.deepEqual(filterPhoneTaskParams("list", {}), { limit: 10 });
  assert.equal(String(filterPhoneTaskParams("answer", { task_id: "t1", text: "字".repeat(3_000) })["text"]).length, 2_000);
  assert.equal(String(filterPhoneTaskParams("steer", { task_id: "t1", text: "字".repeat(5_000) })["text"]).length, 4_000);
});

test("必填检查：task_id / goal / text / conversation 形状", () => {
  assert.ok(validatePhoneTaskRequest("status", {})?.includes("task_id"));
  assert.ok(validatePhoneTaskRequest("run", {})?.includes("goal"));
  assert.ok(validatePhoneTaskRequest("run", { goal: "做事", conversation: "abc" })?.includes("mcp-"));
  assert.equal(validatePhoneTaskRequest("run", { goal: "做事", conversation: CONVERSATION }), null);
  assert.ok(validatePhoneTaskRequest("answer", { task_id: "t1" })?.includes("text"));
  assert.ok(validatePhoneTaskRequest("steer", { task_id: "t1" })?.includes("text"));
  assert.equal(validatePhoneTaskRequest("list", {}), null);
});

test("闸门：只读压 1 档；写动作抬到 4 档 ask；deny/human 不压", () => {
  const unclear: TierVerdict = {
    tier: 4,
    rule: "unclear",
    reason: "测试",
    handling: "ask",
    sideEffect: "unknown",
    judgeNeeded: true,
  };
  const read = adjustPhoneTaskVerdict(unclear, "status");
  assert.equal(read.tier, 1);
  assert.equal(read.rule, "phone_task_readonly");
  assert.equal(read.handling, "allow");
  assert.equal(read.sideEffect, "safe");

  const write = adjustPhoneTaskVerdict({ ...unclear, tier: 1, handling: "allow" }, "run");
  assert.equal(write.tier, 4);
  assert.equal(write.rule, "phone_task_write");
  assert.equal(write.handling, "ask");

  const deny: TierVerdict = { ...unclear, tier: 6, handling: "deny", rule: "dangerous" };
  const human: TierVerdict = { ...unclear, tier: 5, handling: "human", rule: "identity_money" };
  assert.equal(adjustPhoneTaskVerdict(deny, "run"), deny);
  assert.equal(adjustPhoneTaskVerdict(human, "cancel"), human);
  assert.equal(adjustPhoneTaskVerdict(unclear, undefined), unclear);
  assert.equal(isPhoneTaskReadOnly("wait"), true);
  assert.equal(isPhoneTaskReadOnly("run"), false);
});

test("只读三动作端到端：落一步 succeeded、1 档、无审批、参数与工具名正确、artifact 不带 token", async () => {
  const f = makeFixture();
  try {
    const taskId = createTask(f.deps.db, { intent: "看看手机上有什么任务" });
    const { transport, calls } = makePhoneTransport((name) => jsonResult(PAYLOADS[name] ?? { ok: true }));
    const hand = createPhoneTaskHand(f.deps, { tokenFile: f.tokenFile, transport });

    const cases = [
      { action: "list", params: { limit: 5 }, tool: "mika_list_tasks", args: { limit: 5 }, needles: ["手机最近任务", "mcp-task-1", "进行中", "打开设置"] },
      { action: "status", params: { task_id: "mcp-task-1" }, tool: "mika_task_status", args: { task_id: "mcp-task-1" }, needles: ["mcp-task-1", "在等你回答", "要打开哪个设置？", "显示"] },
      { action: "wait", params: { task_id: "mcp-task-1", timeout_s: 5 }, tool: "mika_wait_task", args: { task_id: "mcp-task-1", timeout_s: 5 }, needles: ["有变化", "已完成", "设置已经打开"] },
    ] as const;

    for (const c of cases) {
      const out = await hand.run({ taskId, action: c.action, params: c.params });
      assert.equal(out.ok, true, `${c.action}: ${out.text}`);
      assert.equal(out.tier, 1, c.action);
      assert.equal(out.rule, "phone_task_readonly", c.action);
      for (const needle of c.needles) assert.ok(out.text.includes(needle), `${c.action} 摘要缺「${needle}」：${out.text}`);
      assert.equal(out.text.includes(TOKEN), false, c.action);
      const art = getArtifact(f.deps.db, out.resultRef ?? "");
      const content = String(art.found ? art.content ?? "" : "");
      assert.equal(content.includes(TOKEN), false, "artifact 不许出现 token");
    }

    assert.deepEqual(calls.map((c) => c.name), cases.map((c) => c.tool));
    assert.deepEqual(calls.map((c) => c.args), cases.map((c) => c.args));
    assert.ok(calls.every((c) => c.authorization === `Bearer ${TOKEN}`));
    assert.equal(listSteps(f.deps.db, taskId).filter((s) => s.status === "succeeded").length, 3);
    assert.equal(listApprovals(f.deps.db).length, 0, "只读动作不出卡");
  } finally {
    f.cleanup();
  }
});

test("wait 短阈值：默认只等 8 秒；没变化时摘要说清还在执行、稍后再查（2026-12-19）", async () => {
  const f = makeFixture();
  try {
    const taskId = createTask(f.deps.db, { intent: "等手机任务变化" });
    const { transport, calls } = makePhoneTransport(() =>
      jsonResult({ task_id: "mcp-task-2", status: "running", progress: "正在打开设置", changed: false }),
    );
    const hand = createPhoneTaskHand(f.deps, { tokenFile: f.tokenFile, transport });
    const out = await hand.run({ taskId, action: "wait", params: { task_id: "mcp-task-2" } });
    assert.equal(out.ok, true, out.text);
    assert.deepEqual(calls[0]!.args, { task_id: "mcp-task-2", timeout_s: 8 });
    assert.ok(out.text.includes("这段时间没变化"), out.text);
    assert.ok(out.text.includes("还在手机执行"), out.text);
    assert.ok(out.text.includes("稍后再用 phone_task status 查"), out.text);
    assert.ok(out.text.includes("最多等 8 秒"), out.text);
  } finally {
    f.cleanup();
  }
});

test("wait 没变化时按状态给下一步：已结束不再说还在执行，等回答提示用 answer", async () => {
  const cases = [
    {
      payload: { task_id: "mcp-task-3", status: "done", answer: "设置已经打开", changed: false },
      needles: ["任务已经结束", "设置已经打开"],
    },
    {
      payload: { task_id: "mcp-task-4", status: "waiting_for_answer", question: "选哪个？", changed: false },
      needles: ["它在等你回答", "phone_task answer"],
    },
  ] as const;
  for (const c of cases) {
    const f = makeFixture();
    try {
      const taskId = createTask(f.deps.db, { intent: "等手机任务变化" });
      const { transport } = makePhoneTransport(() => jsonResult(c.payload));
      const hand = createPhoneTaskHand(f.deps, { tokenFile: f.tokenFile, transport });
      const out = await hand.run({ taskId, action: "wait", params: { task_id: String(c.payload.task_id) } });
      assert.equal(out.ok, true, out.text);
      for (const needle of c.needles) assert.ok(out.text.includes(needle), `摘要缺「${needle}」：${out.text}`);
      assert.equal(out.text.includes("还在手机执行"), false, out.text);
    } finally {
      f.cleanup();
    }
  }
});

test("wait 请求超时：不取消手机任务，提示稍后用 status 查，步骤记 failed", async () => {
  const f = makeFixture();
  try {
    const taskId = createTask(f.deps.db, { intent: "等手机任务变化" });
    const calls: Call[] = [];
    const transport: McpTransport = {
      async post(body: string, headers: Record<string, string>): Promise<McpHttpResponse> {
        const message = JSON.parse(body) as Record<string, unknown>;
        const method = String(message["method"] ?? "");
        if (method === "initialize") return rpc(message["id"], { protocolVersion: "2025-06-18" });
        if (method === "notifications/initialized") return { status: 202, headers: {}, body: "" };
        const params = message["params"] as { name: string; arguments?: Record<string, unknown> };
        calls.push({
          name: params.name,
          args: params.arguments ?? {},
          authorization: headers["authorization"] ?? "",
        });
        const err = new Error("This operation was aborted");
        err.name = "AbortError";
        throw err;
      },
    };
    const hand = createPhoneTaskHand(f.deps, { tokenFile: f.tokenFile, transport });
    const out = await hand.run({ taskId, action: "wait", params: { task_id: "mcp-task-2" } });
    assert.equal(out.ok, false);
    assert.equal(out.errorCode, "timeout");
    assert.ok(out.text.includes("手机上的任务不会因此取消"), out.text);
    assert.ok(out.text.includes("phone_task status"), out.text);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.name, "mika_wait_task");
    assert.ok(listSteps(f.deps.db, taskId).some((s) => s.status === "failed"));
  } finally {
    f.cleanup();
  }
});

test("run 写动作超时：只发一次不自动重发，提示手机可能已收到、先 list/status 确认", async () => {
  const f = makeFixture();
  try {
    const taskId = createTask(f.deps.db, { intent: "让手机打开设置" });
    let calls = 0;
    let fail = false;
    const { transport } = makePhoneTransport((name) => {
      if (name === "mika_run_task") calls += 1;
      if (fail) {
        const err = new Error("This operation was aborted");
        err.name = "AbortError";
        throw err;
      }
      return jsonResult(PAYLOADS[name] ?? { ok: true });
    });
    const hand = createPhoneTaskHand(f.deps, { tokenFile: f.tokenFile, transport });
    const pending = await hand.run({ taskId, action: "run", params: { goal: "打开设置" } });
    assert.equal(pending.code, "awaiting_approval");
    assert.equal(decideApproval(f.deps.db, pending.approvalId ?? "", { decision: "approved", decidedBy: "cli" }), true);
    fail = true;
    const out = await hand.run({ taskId, action: "run", params: { goal: "打开设置" } });
    assert.equal(out.ok, false);
    assert.equal(out.errorCode, "timeout");
    assert.equal(calls, 1, "超时后不自动重发");
    assert.ok(out.text.includes("手机可能已经收到"), out.text);
    assert.ok(out.text.includes("不要直接重发"), out.text);
    assert.ok(out.text.includes("phone_task list"), out.text);
    assert.equal(listSteps(f.deps.db, taskId).filter((s) => s.tool === "phone_task" && s.status === "failed").length, 1);
  } finally {
    f.cleanup();
  }
});

test("run 手机侧明确报错（离线）：保留错误码、不重发，不提示可能已收到", async () => {
  const f = makeFixture();
  try {
    const taskId = createTask(f.deps.db, { intent: "让手机打开设置" });
    const { transport, calls } = makePhoneTransport((name) =>
      name === "mika_run_task" ? { __errorText: "device_offline: 手机不在线" } : jsonResult(PAYLOADS[name] ?? { ok: true }),
    );
    const hand = createPhoneTaskHand(f.deps, { tokenFile: f.tokenFile, transport });
    const pending = await hand.run({ taskId, action: "run", params: { goal: "打开设置" } });
    assert.equal(pending.code, "awaiting_approval");
    assert.equal(decideApproval(f.deps.db, pending.approvalId ?? "", { decision: "approved", decidedBy: "cli" }), true);
    const out = await hand.run({ taskId, action: "run", params: { goal: "打开设置" } });
    assert.equal(out.ok, false);
    assert.equal(out.errorCode, "device_offline");
    assert.equal(calls.filter((c) => c.name === "mika_run_task").length, 1);
    assert.ok(out.text.includes("手机不在线"), out.text);
    assert.equal(out.text.includes("不要直接重发"), false, out.text);
  } finally {
    f.cleanup();
  }
});

test("手机 MCP 连不上（传输层抛错）：list 失败但把手不崩，步骤记 failed", async () => {
  const f = makeFixture();
  try {
    const taskId = createTask(f.deps.db, { intent: "看手机任务" });
    const transport: McpTransport = {
      async post(): Promise<McpHttpResponse> {
        throw new Error("fetch failed");
      },
    };
    const hand = createPhoneTaskHand(f.deps, { tokenFile: f.tokenFile, transport });
    const out = await hand.run({ taskId, action: "list" });
    assert.equal(out.ok, false);
    assert.equal(out.errorCode, "transport_error");
    assert.ok(out.text.includes("fetch failed"), out.text);
    assert.ok(listSteps(f.deps.db, taskId).some((s) => s.status === "failed"));
  } finally {
    f.cleanup();
  }
});

test("run 摘要：任务已到终态就不再催工人调用 status/wait；还在跑才提示跟进（2026-12-17）", () => {
  const running = formatPhoneTaskSummary("run", {
    task_id: "mcp-task-9",
    status: "running",
    goal: "打开设置",
    conversation: CONVERSATION,
  });
  assert.ok(running.includes("接下来用 phone_task status/wait 跟进"), running);

  for (const status of ["done", "failed", "cancelled"]) {
    const terminal = formatPhoneTaskSummary("run", {
      task_id: "mcp-task-9",
      status,
      goal: "打开设置",
      answer: status === "done" ? "设置已经打开" : undefined,
      conversation: CONVERSATION,
    });
    assert.equal(terminal.includes("接下来用 phone_task status/wait 跟进"), false, `${status}: ${terminal}`);
  }
});

test("run：先出卡，批准前不碰 MCP；批准后执行；下一次再出卡", async () => {
  const f = makeFixture();
  try {
    // 自动同意开到 4 档也不能把写动作放过去。
    f.deps.config.approvals.auto_approve_max_tier = 4;
    const taskId = createTask(f.deps.db, { intent: "让手机打开设置" });
    const { transport, calls } = makePhoneTransport((name) => jsonResult(PAYLOADS[name] ?? { ok: true }));
    const hand = createPhoneTaskHand(f.deps, { tokenFile: f.tokenFile, transport });

    const first = await hand.run({ taskId, action: "run", params: { goal: "打开设置" } });
    assert.equal(first.ok, false);
    assert.equal(first.code, "awaiting_approval", first.text);
    assert.notEqual(first.approvalId, null);
    assert.equal(calls.length, 0, "等批准时不许碰 MCP");
    assert.equal(listApprovals(f.deps.db).length, 1);
    const cards = listApprovals(f.deps.db);
    assert.ok(String(cards[0]!.title ?? "").includes("手机任务"));
    assert.ok(String(cards[0]!.title ?? "").includes("打开设置"), "审批卡标题要写清手机要执行的任务");
    assert.ok(String(cards[0]!.detail_json ?? "").includes("打开设置"));
    const firstCardDetail = JSON.parse(String(cards[0]!.detail_json ?? "{}"));
    assert.ok(String(firstCardDetail.question ?? "").includes("打开设置"), "审批卡问题要写清手机要执行的任务");

    assert.equal(decideApproval(f.deps.db, first.approvalId ?? "", { decision: "approved", decidedBy: "cli" }), true);
    const second = await hand.run({ taskId, action: "run", params: { goal: "打开设置" } });
    assert.equal(second.ok, true, second.text);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.name, "mika_run_task");
    assert.deepEqual(calls[0]!.args, { goal: "打开设置" });
    assert.ok(second.text.includes("mcp-task-9"), second.text);
    assert.ok(second.text.includes("继续这个对话用"), second.text);

    // 同任务同动作再来一次：写动作每次都出卡，不复用上一张。
    const third = await hand.run({ taskId, action: "run", params: { goal: "再打开蓝牙" } });
    assert.equal(third.code, "awaiting_approval", third.text);
    assert.notEqual(third.approvalId, first.approvalId);
    assert.equal(calls.length, 1, "第二张卡还没批，不执行");
    assert.equal(listApprovals(f.deps.db).length, 2);
  } finally {
    f.cleanup();
  }
});

test("拒绝后不执行；再调仍然出卡", async () => {
  const f = makeFixture();
  try {
    const taskId = createTask(f.deps.db, { intent: "让手机打开设置" });
    const { transport, calls } = makePhoneTransport((name) => jsonResult(PAYLOADS[name] ?? { ok: true }));
    const hand = createPhoneTaskHand(f.deps, { tokenFile: f.tokenFile, transport });

    const first = await hand.run({ taskId, action: "run", params: { goal: "打开设置" } });
    assert.equal(first.code, "awaiting_approval");
    assert.equal(decideApproval(f.deps.db, first.approvalId ?? "", { decision: "rejected", decidedBy: "cli" }), true);

    const again = await hand.run({ taskId, action: "run", params: { goal: "打开设置" } });
    assert.equal(again.code, "awaiting_approval", again.text);
    assert.notEqual(again.approvalId, first.approvalId);
    assert.equal(calls.length, 0);
  } finally {
    f.cleanup();
  }
});

test("answer / steer / cancel：批准后调对工具与参数，摘要说清「已排队不代表已执行」", async () => {
  const f = makeFixture();
  try {
    const taskId = createTask(f.deps.db, { intent: "跟进手机任务" });
    const { transport, calls } = makePhoneTransport((name) => jsonResult(PAYLOADS[name] ?? { ok: true }));
    const hand = createPhoneTaskHand(f.deps, { tokenFile: f.tokenFile, transport });

    const cases = [
      { action: "answer", params: { task_id: "mcp-task-1", text: "显示" }, tool: "mika_answer", needles: ["已把回答交给", "已收到"] },
      { action: "steer", params: { task_id: "mcp-task-1", text: "顺便把字体调大" }, tool: "mika_steer_task", needles: ["msg-7", "已排队", "不代表已经执行"] },
      { action: "cancel", params: { task_id: "mcp-task-1" }, tool: "mika_cancel_task", needles: ["已请求取消", "已接受"] },
    ] as const;

    for (const c of cases) {
      const pending = await hand.run({ taskId, action: c.action, params: c.params });
      assert.equal(pending.code, "awaiting_approval", `${c.action}: ${pending.text}`);
      assert.equal(decideApproval(f.deps.db, pending.approvalId ?? "", { decision: "approved", decidedBy: "cli" }), true);
      const done = await hand.run({ taskId, action: c.action, params: c.params });
      assert.equal(done.ok, true, `${c.action}: ${done.text}`);
      for (const needle of c.needles) assert.ok(done.text.includes(needle), `${c.action} 摘要缺「${needle}」：${done.text}`);
    }

    assert.deepEqual(calls.map((c) => c.name), cases.map((c) => c.tool));
    assert.deepEqual(calls.map((c) => c.args), [
      { task_id: "mcp-task-1", text: "显示" },
      { task_id: "mcp-task-1", text: "顺便把字体调大" },
      { task_id: "mcp-task-1" },
    ]);
  } finally {
    f.cleanup();
  }
});

test("waiting_on_phone：摘要明说要在手机上本人操作，不暗示远程批准", async () => {
  const f = makeFixture();
  try {
    const taskId = createTask(f.deps.db, { intent: "看手机任务" });
    const { transport } = makePhoneTransport(() =>
      jsonResult({
        task_id: "mcp-task-2",
        status: "waiting_on_phone",
        waiting_for: "confirmation",
        progress: "要你确认付款",
        conversation: CONVERSATION,
      }),
    );
    const hand = createPhoneTaskHand(f.deps, { tokenFile: f.tokenFile, transport });
    const out = await hand.run({ taskId, action: "status", params: { task_id: "mcp-task-2" } });
    assert.equal(out.ok, true, out.text);
    assert.ok(out.text.includes("要在手机上由本人操作"), out.text);
    assert.ok(out.text.includes("远程不能批准"), out.text);
  } finally {
    f.cleanup();
  }
});

test("缺 token：prepare 失败，不碰 MCP、不落步骤、不出卡", async () => {
  const f = makeFixture(null);
  try {
    const taskId = createTask(f.deps.db, { intent: "看手机任务" });
    const { transport, calls } = makePhoneTransport(() => jsonResult({ ok: true }));
    const hand = createPhoneTaskHand(f.deps, { tokenFile: f.tokenFile, transport });
    const out = await hand.run({ taskId, action: "list" });
    assert.equal(out.ok, false);
    assert.equal(out.code, "failed");
    assert.ok(out.text.includes(f.tokenFile), out.text);
    assert.equal(calls.length, 0);
    assert.equal(listSteps(f.deps.db, taskId).length, 0);
    assert.equal(listApprovals(f.deps.db).length, 0);
  } finally {
    f.cleanup();
  }
});

test("开关关闭：config.phone.enabled=false 直接失败，不碰 MCP", async () => {
  const f = makeFixture();
  try {
    f.deps.config.phone.enabled = false;
    const taskId = createTask(f.deps.db, { intent: "看手机任务" });
    const { transport, calls } = makePhoneTransport(() => jsonResult({ ok: true }));
    const hand = createPhoneTaskHand(f.deps, { tokenFile: f.tokenFile, transport });
    const out = await hand.run({ taskId, action: "list" });
    assert.equal(out.ok, false);
    assert.equal(out.code, "disabled");
    assert.equal(calls.length, 0);
    assert.equal(listSteps(f.deps.db, taskId).length, 0);
  } finally {
    f.cleanup();
  }
});

test("手机侧错误码原样保留（任务不存在 / 问题已关闭）", async () => {
  const cases = [
    { reply: { __errorText: "No MCP task with id mcp-task-x" }, code: "phone_tool_error" },
    { reply: { __errorText: "task_not_found: 没有这个任务" }, code: "task_not_found" },
  ] as const;
  for (const c of cases) {
    const f = makeFixture();
    try {
      const taskId = createTask(f.deps.db, { intent: "看手机任务" });
      const { transport } = makePhoneTransport(() => c.reply);
      const hand = createPhoneTaskHand(f.deps, { tokenFile: f.tokenFile, transport });
      const out = await hand.run({ taskId, action: "status", params: { task_id: "mcp-task-x" } });
      assert.equal(out.ok, false, c.code);
      assert.equal(out.code, "failed");
      assert.equal(out.errorCode, c.code);
      assert.ok(listSteps(f.deps.db, taskId).some((s) => s.status === "failed"));
    } finally {
      f.cleanup();
    }
  }
});

test("工具映射：七个动作都指向言出的任务工具", () => {
  assert.deepEqual(PHONE_TASK_TOOL_MAP, {
    list: "mika_list_tasks",
    status: "mika_task_status",
    wait: "mika_wait_task",
    run: "mika_run_task",
    answer: "mika_answer",
    steer: "mika_steer_task",
    cancel: "mika_cancel_task",
  });
});

test("接线：phone_task 进 DOT_HAND_TOOL_NAMES 与身份追踪表（漏了会双份审批或 identity_missing）", () => {
  assert.ok(DOT_HAND_TOOL_NAMES.includes("phone_task"));
  assert.ok(IDENTITY_TRACKED_TOOLS.has("phone_task"));
});
