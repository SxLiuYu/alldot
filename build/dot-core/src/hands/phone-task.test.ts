/**
 * src/hands/phone-task.test.ts —— 手机任务手的验收（言出 MCP 用假 transport）。
 *
 * 钉住：
 * 1. 动作别名、参数裁剪与限幅（goal 4000 / answer 2000 / steer 4000 / wait 1..8 / list 1..50）；
 * 2. 三个只读动作：1 档 allow、无审批、MCP 工具名与参数正确、摘要带状态、artifact 不含 token；
 * 3. 四个写动作统一走模型审批员：模型同意自动执行并落 model_judge_approved；不可逆/高影响/
 *    超时/出错/没结论/审批关闭或不可用一律出卡；强制人批与敏感数据照旧直接出卡；
 * 4. 拒绝后不执行，再调仍然出卡；
 * 5. waiting_on_phone 摘要要提示在手机上本人操作；
 * 6. 缺 token / 开关关闭：prepare 失败，不碰 MCP、不落步骤、不出卡；
 * 7. 手机侧错误码原样保留。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { decideApproval, getArtifact, listApprovals, listSteps, migrate, type LedgerDb } from "../ledger/index.ts";
import { createTask, makeTempDb } from "../ledger/test-helpers.ts";
import { defaultConfig } from "../config.ts";
import type { TierVerdict } from "../gate/types.ts";
import type { McpHttpResponse, McpTransport } from "../mcp/client.ts";
import type { HandDeps } from "./hand.ts";
import { DOT_HAND_TOOL_NAMES } from "./hand.ts";
import { IDENTITY_TRACKED_TOOLS } from "./index.ts";
import { PHONE_TASK_TOOL_DESCRIPTION, PHONE_TASK_TOOL_PARAMETERS } from "./hand-tool.ts";
import {
  adjustPhoneTaskVerdict,
  createPhoneTaskHand,
  filterPhoneTaskParams,
  formatPhoneTaskSummary,
  isPhoneTaskDeterministic,
  isPhoneTaskReadOnly,
  normalizePhoneTaskAction,
  validatePhoneTaskRequest,
  PHONE_TASK_ACTION_HELP,
  PHONE_TASK_DETERMINISTIC_ACTIONS,
  PHONE_TASK_TOOL_MAP,
} from "./phone-task.ts";

const TOKEN = "unit-test-token-not-real-42";
const CONVERSATION = "mcp-11111111-2222-3333-4444-555555555555";

const JUDGE_APPROVE = {
  decision: "approve" as const,
  impact: "low" as const,
  irreversible: false,
  reason: "手机普通操作",
};
const JUDGE_ASK_USER = {
  decision: "ask_user" as const,
  impact: "high" as const,
  irreversible: true,
  reason: "付款不可逆",
};

function eventTypes(db: LedgerDb, taskId: string): string[] {
  const rows = db.prepare("SELECT type FROM events WHERE task_id = ? ORDER BY seq").all(taskId) as Array<{
    type: string;
  }>;
  return rows.map((r) => r.type);
}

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
  assert.equal(normalizePhoneTaskAction("音量"), "set_volume");
  assert.equal(normalizePhoneTaskAction("调亮度"), "set_brightness");
  assert.equal(normalizePhoneTaskAction("自动亮度"), "set_auto_brightness");
  assert.equal(normalizePhoneTaskAction("ringer_mode"), "set_sound_mode");
  assert.equal(normalizePhoneTaskAction("勿扰"), "set_dnd");
  assert.equal(normalizePhoneTaskAction("个人热点"), "set_hotspot");
  assert.equal(normalizePhoneTaskAction("手电"), "set_flashlight");
  assert.equal(normalizePhoneTaskAction("息屏时间"), "set_screen_timeout");
  assert.equal(normalizePhoneTaskAction("媒体控制"), "media_control");
  assert.equal(normalizePhoneTaskAction("设置闹钟"), "set_alarm");
  assert.equal(normalizePhoneTaskAction("计时器"), "set_timer");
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

test("确定性写动作参数裁剪：限幅、别名归一、标签截断、多余键不递", () => {
  assert.deepEqual(filterPhoneTaskParams("set_volume", { value: 150, stream: "MEDIA", nope: 1 }), {
    target: "volume",
    value: 100,
    stream: "music",
  });
  assert.deepEqual(filterPhoneTaskParams("set_volume", { percent: "30" }), { target: "volume", value: 30 });
  assert.deepEqual(filterPhoneTaskParams("set_volume", { value: "abc" }), { target: "volume" });
  assert.deepEqual(filterPhoneTaskParams("set_brightness", { value: 20000 }), { target: "brightness", value: 10_000 });
  assert.deepEqual(filterPhoneTaskParams("set_brightness", { value: -5 }), { target: "brightness", value: 0 });
  assert.deepEqual(filterPhoneTaskParams("set_auto_brightness", { value: "on" }), { target: "auto_brightness", value: true });
  assert.deepEqual(filterPhoneTaskParams("set_dnd", { value: "maybe" }), { target: "dnd" });
  assert.deepEqual(filterPhoneTaskParams("set_sound_mode", { value: "mute" }), { target: "sound_mode", value: "silent" });
  assert.deepEqual(filterPhoneTaskParams("set_hotspot", { value: false }), { target: "hotspot", value: false });
  assert.deepEqual(filterPhoneTaskParams("set_flashlight", { value: "off" }), { target: "flashlight", value: false });
  assert.deepEqual(filterPhoneTaskParams("set_screen_timeout", { ms: 60000 }), { target: "screen_timeout", value: 60_000 });
  assert.deepEqual(filterPhoneTaskParams("set_screen_timeout", { value: 9_999_999 }), {
    target: "screen_timeout",
    value: 3_600_000,
  });
  assert.deepEqual(filterPhoneTaskParams("media_control", { value: "play-pause" }), { target: "media", value: "play_pause" });
  assert.deepEqual(filterPhoneTaskParams("media_control", { value: "prev" }), { target: "media", value: "previous" });
  assert.deepEqual(filterPhoneTaskParams("media_control", { value: "rewind" }), { target: "media" });
  assert.deepEqual(
    filterPhoneTaskParams("set_alarm", {
      hour: 9,
      minute: 40,
      label: "会".repeat(150),
      days: ["mon", "FRI", "MON", "tue", "wed", "thu", "sat", "sun"],
      vibrate: "off",
      extra: 1,
    }),
    {
      hour: 9,
      minute: 40,
      label: "会".repeat(100),
      days: ["MON", "FRI", "TUE", "WED", "THU", "SAT", "SUN"],
      vibrate: false,
    },
  );
  assert.deepEqual(filterPhoneTaskParams("set_timer", { seconds: 900000, label: "泡".repeat(120) }), {
    seconds: 86_400,
    label: "泡".repeat(100),
  });
  assert.deepEqual(filterPhoneTaskParams("set_timer", { seconds: "abc" }), {});
});

test("确定性写动作必填检查：每个动作缺字段或值不合法都拒绝", () => {
  assert.equal(validatePhoneTaskRequest("set_volume", { value: 50 }), null);
  assert.ok(validatePhoneTaskRequest("set_volume", {})?.includes("value"));
  assert.ok(validatePhoneTaskRequest("set_volume", { value: 101 })?.includes("value"));
  assert.ok(validatePhoneTaskRequest("set_volume", { value: "50" })?.includes("value"));
  assert.ok(validatePhoneTaskRequest("set_volume", { value: 50, stream: "mic" })?.includes("stream"));
  assert.equal(validatePhoneTaskRequest("set_volume", { value: 50, stream: "music" }), null);

  assert.equal(validatePhoneTaskRequest("set_brightness", { value: 120 }), null);
  assert.ok(validatePhoneTaskRequest("set_brightness", { value: 10001 })?.includes("value"));
  assert.ok(validatePhoneTaskRequest("set_auto_brightness", {})?.includes("value"));
  assert.ok(validatePhoneTaskRequest("set_dnd", { value: "true" })?.includes("value"));
  assert.equal(validatePhoneTaskRequest("set_hotspot", { value: true }), null);

  for (const action of ["set_auto_brightness", "set_dnd", "set_hotspot", "set_flashlight"] as const) {
    assert.equal(validatePhoneTaskRequest(action, { value: false }), null, action);
  }
  assert.equal(validatePhoneTaskRequest("set_sound_mode", { value: "vibrate" }), null);
  assert.ok(validatePhoneTaskRequest("set_sound_mode", { value: "loud" })?.includes("value"));
  assert.ok(validatePhoneTaskRequest("set_screen_timeout", { value: 1000 })?.includes("value"));
  assert.equal(validatePhoneTaskRequest("set_screen_timeout", { value: 60_000 }), null);
  assert.equal(validatePhoneTaskRequest("media_control", { value: "play_pause" }), null);
  assert.ok(validatePhoneTaskRequest("media_control", { value: "rewind" })?.includes("value"));

  assert.equal(validatePhoneTaskRequest("set_alarm", { hour: 9, minute: 40 }), null);
  assert.ok(validatePhoneTaskRequest("set_alarm", { minute: 40 })?.includes("hour"));
  assert.ok(validatePhoneTaskRequest("set_alarm", { hour: 24, minute: 0 })?.includes("hour"));
  assert.ok(validatePhoneTaskRequest("set_alarm", { hour: 9, minute: 60 })?.includes("minute"));
  assert.ok(validatePhoneTaskRequest("set_alarm", { hour: 9, minute: 0, label: "字".repeat(101) })?.includes("label"));
  assert.ok(validatePhoneTaskRequest("set_alarm", { hour: 9, minute: 0, days: ["Funday"] })?.includes("days"));
  assert.ok(validatePhoneTaskRequest("set_alarm", { hour: 9, minute: 0, vibrate: "yes" })?.includes("vibrate"));
  assert.equal(validatePhoneTaskRequest("set_alarm", { hour: 9, minute: 0, days: ["MON", "FRI"], vibrate: true }), null);

  assert.equal(validatePhoneTaskRequest("set_timer", { seconds: 600 }), null);
  assert.ok(validatePhoneTaskRequest("set_timer", {})?.includes("seconds"));
  assert.ok(validatePhoneTaskRequest("set_timer", { seconds: 0 })?.includes("seconds"));
  assert.ok(validatePhoneTaskRequest("set_timer", { seconds: 90_000 })?.includes("seconds"));
  assert.ok(validatePhoneTaskRequest("set_timer", { seconds: 60, label: "字".repeat(101) })?.includes("label"));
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
  assert.equal(write.judgeNeeded, true);
  assert.match(write.reason, /模型审批员/);

  for (const action of ["set_volume", "set_brightness", "set_dnd", "media_control", "set_alarm", "set_timer"]) {
    const v = adjustPhoneTaskVerdict({ ...unclear, tier: 1, handling: "allow" }, action);
    assert.equal(v.tier, 4, action);
    assert.equal(v.rule, "phone_task_write", action);
    assert.equal(v.handling, "ask", action);
    assert.equal(v.judgeNeeded, true, action);
    assert.match(v.reason, /模型审批员/, action);
  }

  const sensitive = adjustPhoneTaskVerdict(
    { ...unclear, rule: "sensitive_data_class", dataClass: "credential" },
    "run",
  );
  assert.equal(sensitive.dataClass, "credential", "写动作的敏感数据标记不能被改写丢掉");
  assert.equal(sensitive.handling, "ask");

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

test("run：模型审批关闭时仍先出卡，批准前不碰 MCP；批准后执行；下一次再出卡", async () => {
  const f = makeFixture();
  try {
    // 自动同意开到 4 档也不能把写动作放过去（模型审批员没接上时一律出卡）。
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
    assert.ok(eventTypes(f.deps.db, taskId).includes("model_judge_unavailable"));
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

    // 同任务同动作再来一次：模型审批仍不可用，出卡、不复用上一张。
    const third = await hand.run({ taskId, action: "run", params: { goal: "再打开蓝牙" } });
    assert.equal(third.code, "awaiting_approval", third.text);
    assert.notEqual(third.approvalId, first.approvalId);
    assert.equal(calls.length, 1, "第二张卡还没批，不执行");
    assert.equal(listApprovals(f.deps.db).length, 2);
  } finally {
    f.cleanup();
  }
});

test("模型审批员同意：四个写动作自动执行、不出审批单、账本落 model_judge_approved", async () => {
  const cases: Array<{
    action: "run" | "answer" | "steer" | "cancel";
    params: Record<string, unknown>;
    tool: string;
    args: Record<string, unknown>;
  }> = [
    { action: "run", params: { goal: "打开设置" }, tool: "mika_run_task", args: { goal: "打开设置" } },
    {
      action: "answer",
      params: { task_id: "mcp-task-1", text: "显示" },
      tool: "mika_answer",
      args: { task_id: "mcp-task-1", text: "显示" },
    },
    {
      action: "steer",
      params: { task_id: "mcp-task-1", text: "顺便把字体调大" },
      tool: "mika_steer_task",
      args: { task_id: "mcp-task-1", text: "顺便把字体调大" },
    },
    { action: "cancel", params: { task_id: "mcp-task-1" }, tool: "mika_cancel_task", args: { task_id: "mcp-task-1" } },
  ];
  for (const c of cases) {
    const f = makeFixture();
    try {
      // 自动同意关着也应由模型审批员放行：不是按档位自动同意。
      f.deps.config.approvals.auto_approve_max_tier = 0;
      let judgeCalls = 0;
      f.deps.judgeApproval = async (req) => {
        judgeCalls += 1;
        assert.equal(req.tool, "phone_task");
        assert.equal(req.action, c.action);
        return JUDGE_APPROVE;
      };
      const taskId = createTask(f.deps.db, { intent: "手机写动作" });
      const { transport, calls } = makePhoneTransport((name) => jsonResult(PAYLOADS[name] ?? { ok: true }));
      const hand = createPhoneTaskHand(f.deps, { tokenFile: f.tokenFile, transport });

      const out = await hand.run({ taskId, action: c.action, params: c.params });
      assert.equal(out.ok, true, `${c.action}: ${out.text}`);
      assert.equal(out.tier, 4, c.action);
      assert.equal(judgeCalls, 1, `${c.action}: 送模型判断一次`);
      assert.equal(listApprovals(f.deps.db).length, 0, `${c.action}: 模型同意不出审批单`);
      assert.deepEqual(calls.map((x) => x.name), [c.tool], c.action);
      assert.deepEqual(calls[0]?.args, c.args, c.action);
      const types = eventTypes(f.deps.db, taskId);
      assert.ok(types.includes("model_judge_approved"), `${c.action}: ${types.join(",")}`);
      assert.equal(types.includes("approval_auto_approved"), false, `${c.action}: 不是按档位自动同意`);
      assert.equal(listSteps(f.deps.db, taskId)[0]?.status, "succeeded", c.action);
    } finally {
      f.cleanup();
    }
  }
});

test("确定性写动作模型审批员同意：自动执行、不出审批单、落 model_judge_approved", async () => {
  const cases: Array<{
    action: string;
    params: Record<string, unknown>;
    tool: string;
    args: Record<string, unknown>;
    needle: string;
  }> = [
    {
      action: "set_volume",
      params: { value: 50, stream: "music" },
      tool: "mika_phone_device_control",
      args: { target: "volume", value: 50, stream: "music" },
      needle: "已改手机音量=50",
    },
    {
      action: "set_brightness",
      params: { value: 120 },
      tool: "mika_phone_device_control",
      args: { target: "brightness", value: 120 },
      needle: "已改手机亮度=120",
    },
    {
      action: "set_auto_brightness",
      params: { value: true },
      tool: "mika_phone_device_control",
      args: { target: "auto_brightness", value: true },
      needle: "已改手机自动亮度=true",
    },
    {
      action: "set_sound_mode",
      params: { value: "vibrate" },
      tool: "mika_phone_device_control",
      args: { target: "sound_mode", value: "vibrate" },
      needle: "已改手机声音模式=vibrate",
    },
    {
      action: "set_dnd",
      params: { value: true },
      tool: "mika_phone_device_control",
      args: { target: "dnd", value: true },
      needle: "已改手机勿扰=true",
    },
    {
      action: "set_hotspot",
      params: { value: false },
      tool: "mika_phone_device_control",
      args: { target: "hotspot", value: false },
      needle: "已改手机热点=false",
    },
    {
      action: "set_flashlight",
      params: { value: true },
      tool: "mika_phone_device_control",
      args: { target: "flashlight", value: true },
      needle: "已改手机手电=true",
    },
    {
      action: "set_screen_timeout",
      params: { value: 60_000 },
      tool: "mika_phone_device_control",
      args: { target: "screen_timeout", value: 60_000 },
      needle: "已改手机息屏时间=60000",
    },
    {
      action: "media_control",
      params: { value: "pause" },
      tool: "mika_phone_device_control",
      args: { target: "media", value: "pause" },
      needle: "已改手机媒体=pause",
    },
    {
      action: "set_alarm",
      params: { hour: 9, minute: 40, label: "开会", days: ["mon", "FRI"], vibrate: true },
      tool: "mika_phone_set_alarm",
      args: { hour: 9, minute: 40, label: "开会", days: ["MON", "FRI"], vibrate: true },
      needle: "已把闹钟交给 com.android.deskclock",
    },
    {
      action: "set_timer",
      params: { seconds: 600, label: "泡面" },
      tool: "mika_phone_set_timer",
      args: { seconds: 600, label: "泡面" },
      needle: "已把计时器交给 com.android.deskclock",
    },
  ];
  for (const c of cases) {
    const f = makeFixture();
    try {
      f.deps.config.approvals.auto_approve_max_tier = 0;
      let judgeCalls = 0;
      f.deps.judgeApproval = async (req) => {
        judgeCalls += 1;
        assert.equal(req.tool, "phone_task");
        assert.equal(req.action, c.action);
        return JUDGE_APPROVE;
      };
      const taskId = createTask(f.deps.db, { intent: "调一下手机设置" });
      const { transport, calls } = makePhoneTransport((name, args) => {
        if (name === "mika_phone_device_control") {
          return jsonResult({
            ok: true,
            target: args["target"],
            value: String(args["value"]),
            readback: `读回:${String(args["target"])}`,
            verified: true,
            ...(args["stream"] === undefined ? {} : { extra: { stream: args["stream"] } }),
          });
        }
        if (name === "mika_phone_set_alarm") {
          return jsonResult({
            ok: true,
            handled_by: "com.android.deskclock",
            check: "verified",
            next_alarm_at_ms: 1_700_000_000_000,
          });
        }
        if (name === "mika_phone_set_timer") {
          return jsonResult({ ok: true, handled_by: "com.android.deskclock" });
        }
        return jsonResult(PAYLOADS[name] ?? { ok: true });
      });
      const hand = createPhoneTaskHand(f.deps, { tokenFile: f.tokenFile, transport });

      const out = await hand.run({ taskId, action: c.action, params: c.params });
      assert.equal(out.ok, true, `${c.action}: ${out.text}`);
      assert.equal(out.tier, 4, c.action);
      assert.equal(judgeCalls, 1, `${c.action}: 送模型判断一次`);
      assert.equal(listApprovals(f.deps.db).length, 0, `${c.action}: 模型同意不出审批单`);
      assert.deepEqual(calls.map((x) => x.name), [c.tool], c.action);
      assert.deepEqual(calls[0]?.args, c.args, c.action);
      assert.ok(out.text.includes(c.needle), `${c.action} 摘要缺「${c.needle}」：${out.text}`);
      const types = eventTypes(f.deps.db, taskId);
      assert.ok(types.includes("model_judge_approved"), `${c.action}: ${types.join(",")}`);
      assert.equal(types.includes("approval_auto_approved"), false, `${c.action}: 不是按档位自动同意`);
      assert.equal(listSteps(f.deps.db, taskId)[0]?.status, "succeeded", c.action);
    } finally {
      f.cleanup();
    }
  }
});

test("确定性写动作模型审批员关闭或不可用：出卡写清动作，人批后执行", async () => {
  const f = makeFixture();
  try {
    f.deps.config.approvals.auto_approve_max_tier = 4;
    const taskId = createTask(f.deps.db, { intent: "把手机音量调到 50%" });
    const { transport, calls } = makePhoneTransport((_name, args) =>
      jsonResult({
        ok: true,
        target: args["target"],
        value: args["value"],
        readback: "music 8/15（50%）",
        verified: true,
        extra: { stream: "music" },
      }),
    );
    const hand = createPhoneTaskHand(f.deps, { tokenFile: f.tokenFile, transport });

    const first = await hand.run({ taskId, action: "set_volume", params: { value: 50, stream: "music" } });
    assert.equal(first.ok, false);
    assert.equal(first.code, "awaiting_approval", first.text);
    assert.equal(calls.length, 0, "等批准时不许碰 MCP");
    const cards = listApprovals(f.deps.db);
    assert.equal(cards.length, 1);
    const detail = JSON.parse(String(cards[0]!.detail_json ?? "{}"));
    assert.ok(String(cards[0]!.title ?? "").includes("音量 50%"), String(cards[0]!.title ?? ""));
    assert.ok(String(detail.question ?? "").includes("把手机音量调到 50%"), String(detail.question ?? ""));
    assert.ok(String(detail.detail ?? "").includes("music 流"), String(detail.detail ?? ""));
    assert.ok(eventTypes(f.deps.db, taskId).includes("model_judge_unavailable"));

    assert.equal(decideApproval(f.deps.db, first.approvalId ?? "", { decision: "approved", decidedBy: "cli" }), true);
    const second = await hand.run({ taskId, action: "set_volume", params: { value: 50, stream: "music" } });
    assert.equal(second.ok, true, second.text);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.name, "mika_phone_device_control");
    assert.deepEqual(calls[0]!.args, { target: "volume", value: 50, stream: "music" });
    assert.ok(second.text.includes("已读回核验"), second.text);
    assert.ok(second.text.includes("music 8/15（50%）"), second.text);
  } finally {
    f.cleanup();
  }
});

test("确定性写动作模型判高危：出请示卡、不执行、不自动同意", async () => {
  const f = makeFixture();
  try {
    f.deps.config.approvals.auto_approve_max_tier = 4;
    f.deps.judgeApproval = async () => JUDGE_ASK_USER;
    const taskId = createTask(f.deps.db, { intent: "关掉勿扰" });
    const { transport, calls } = makePhoneTransport((name) => jsonResult(PAYLOADS[name] ?? { ok: true }));
    const hand = createPhoneTaskHand(f.deps, { tokenFile: f.tokenFile, transport });

    const out = await hand.run({ taskId, action: "set_dnd", params: { value: true } });
    assert.equal(out.code, "awaiting_approval", out.text);
    assert.equal(calls.length, 0);
    const approvals = listApprovals(f.deps.db);
    assert.equal(approvals.length, 1);
    assert.equal(approvals[0]?.status, "pending");
    const detail = JSON.parse(String(approvals[0]!.detail_json ?? "{}"));
    assert.ok(String(detail.question ?? "").includes("打开手机勿扰模式"), String(detail.question ?? ""));
    const types = eventTypes(f.deps.db, taskId);
    assert.ok(types.includes("model_judge_ask_user"), types.join(","));
    assert.equal(types.includes("model_judge_approved"), false);
  } finally {
    f.cleanup();
  }
});

test("确定性写动作超时：只发一次不自动重发，提示手机可能已执行、用 phone 只读确认", async () => {
  const f = makeFixture();
  try {
    f.deps.judgeApproval = async () => JUDGE_APPROVE;
    const taskId = createTask(f.deps.db, { intent: "把手机亮度调到 120" });
    let calls = 0;
    const { transport } = makePhoneTransport(() => {
      calls += 1;
      const err = new Error("This operation was aborted");
      err.name = "AbortError";
      throw err;
    });
    const hand = createPhoneTaskHand(f.deps, { tokenFile: f.tokenFile, transport });
    const out = await hand.run({ taskId, action: "set_brightness", params: { value: 120 } });
    assert.equal(out.ok, false);
    assert.equal(out.errorCode, "timeout");
    assert.equal(calls, 1, "超时后不自动重发");
    assert.ok(out.text.includes("手机可能已经执行"), out.text);
    assert.ok(out.text.includes("不要直接重发"), out.text);
    assert.ok(out.text.includes("phone 的只读查询"), out.text);
    assert.equal(out.text.includes("phone_task list"), false, out.text);
  } finally {
    f.cleanup();
  }
});

test("确定性写动作摘要：读回值、核验状态、闹钟检查与计时器一致", () => {
  const volume = formatPhoneTaskSummary("set_volume", {
    ok: true,
    target: "volume",
    value: "50",
    readback: "music 8/15（50%）",
    verified: true,
    extra: { stream: "music" },
  });
  assert.ok(volume.includes("已改手机音量=50"), volume);
  assert.ok(volume.includes("已读回核验"), volume);
  assert.ok(volume.includes("music 8/15（50%）"), volume);
  assert.ok(volume.includes("流 music"), volume);

  const media = formatPhoneTaskSummary("media_control", {
    ok: true,
    target: "media",
    value: "pause",
    readback: "媒体状态 2（暂停）",
    verified: true,
  });
  assert.ok(media.includes("已改手机媒体=pause"), media);
  assert.ok(media.includes("媒体状态 2（暂停）"), media);

  const alarm = formatPhoneTaskSummary("set_alarm", {
    ok: true,
    handled_by: "com.android.deskclock",
    check: "verified",
    next_alarm_at_ms: 1_700_000_000_000,
  });
  assert.ok(alarm.includes("已把闹钟交给 com.android.deskclock"), alarm);
  assert.ok(alarm.includes("系统已确认是下一个闹钟"), alarm);
  assert.ok(alarm.includes("系统下一个闹钟"), alarm);

  const earlier = formatPhoneTaskSummary("set_alarm", {
    ok: true,
    handled_by: "com.android.deskclock",
    check: "earlier_alarm_first",
  });
  assert.ok(earlier.includes("有一个更早的闹钟"), earlier);

  const timer = formatPhoneTaskSummary("set_timer", {
    ok: true,
    handled_by: "com.android.deskclock",
    showing: true,
  });
  assert.ok(timer.includes("已把计时器交给 com.android.deskclock"), timer);
  assert.ok(timer.includes("打开了时钟界面"), timer);
});

test("模型审批员判不可逆/高影响：出请示卡、不执行、不按档位自动同意，账本落 model_judge_ask_user", async () => {
  const replies = [JUDGE_ASK_USER, { ...JUDGE_APPROVE, impact: "high" as const }];
  for (const reply of replies) {
    const f = makeFixture();
    try {
      f.deps.config.approvals.auto_approve_max_tier = 4;
      f.deps.judgeApproval = async () => reply;
      const taskId = createTask(f.deps.db, { intent: "让手机付款" });
      const { transport, calls } = makePhoneTransport((name) => jsonResult(PAYLOADS[name] ?? { ok: true }));
      const hand = createPhoneTaskHand(f.deps, { tokenFile: f.tokenFile, transport });

      const out = await hand.run({ taskId, action: "run", params: { goal: "给张三转账 100 元" } });
      assert.equal(out.ok, false);
      assert.equal(out.code, "awaiting_approval", out.text);
      assert.equal(calls.length, 0, "等高危动作没批前不许碰 MCP");
      const approvals = listApprovals(f.deps.db);
      assert.equal(approvals.length, 1);
      assert.equal(approvals[0]?.status, "pending", "不能按档位自动同意");
      const types = eventTypes(f.deps.db, taskId);
      assert.ok(types.includes("model_judge_ask_user"), types.join(","));
      assert.equal(types.includes("model_judge_approved"), false);
      assert.equal(types.includes("approval_auto_approved"), false);
    } finally {
      f.cleanup();
    }
  }
});

test("模型审批员超时/出错/没结论：一律出请示卡，不执行、不按档位自动同意，账本落 model_judge_unavailable", async () => {
  for (const mode of ["throw", "null"] as const) {
    const f = makeFixture();
    try {
      f.deps.config.approvals.auto_approve_max_tier = 4;
      f.deps.judgeApproval = async () => {
        if (mode === "throw") throw new Error("模型池超时");
        return null;
      };
      const taskId = createTask(f.deps.db, { intent: "让手机打开设置" });
      const { transport, calls } = makePhoneTransport((name) => jsonResult(PAYLOADS[name] ?? { ok: true }));
      const hand = createPhoneTaskHand(f.deps, { tokenFile: f.tokenFile, transport });

      const out = await hand.run({ taskId, action: "run", params: { goal: "打开设置" } });
      assert.equal(out.code, "awaiting_approval", `${mode}: ${out.text}`);
      assert.equal(calls.length, 0, mode);
      const approvals = listApprovals(f.deps.db);
      assert.equal(approvals.length, 1, mode);
      assert.equal(approvals[0]?.status, "pending", `${mode}: 不能按档位自动同意`);
      const types = eventTypes(f.deps.db, taskId);
      assert.ok(types.includes("model_judge_unavailable"), `${mode}: ${types.join(",")}`);
      assert.equal(types.includes("model_judge_approved"), false, mode);
    } finally {
      f.cleanup();
    }
  }
});

test("模型审批关闭（没接 judgeApproval）：写动作不按档位自动同意，直接出卡；人批后仍能执行", async () => {
  const f = makeFixture();
  try {
    f.deps.config.approvals.auto_approve_max_tier = 4;
    const taskId = createTask(f.deps.db, { intent: "让手机打开设置" });
    const { transport, calls } = makePhoneTransport((name) => jsonResult(PAYLOADS[name] ?? { ok: true }));
    const hand = createPhoneTaskHand(f.deps, { tokenFile: f.tokenFile, transport });

    const first = await hand.run({ taskId, action: "run", params: { goal: "打开设置" } });
    assert.equal(first.code, "awaiting_approval", first.text);
    assert.equal(calls.length, 0);
    assert.equal(listApprovals(f.deps.db)[0]?.status, "pending");
    assert.ok(eventTypes(f.deps.db, taskId).includes("model_judge_unavailable"));

    assert.equal(decideApproval(f.deps.db, first.approvalId ?? "", { decision: "approved", decidedBy: "cli" }), true);
    const second = await hand.run({ taskId, action: "run", params: { goal: "打开设置" } });
    assert.equal(second.ok, true, second.text);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.name, "mika_run_task");
  } finally {
    f.cleanup();
  }
});

test("强制人批与四类敏感数据：不送模型审批员，直接出请示卡", async () => {
  const forcedFixture = makeFixture();
  try {
    forcedFixture.deps.config.approvals.auto_approve_max_tier = 4;
    let judgeCalls = 0;
    forcedFixture.deps.judgeApproval = async () => {
      judgeCalls += 1;
      return JUDGE_APPROVE;
    };
    const taskId = createTask(forcedFixture.deps.db, { intent: "让手机打开设置" });
    const { transport, calls } = makePhoneTransport((name) => jsonResult(PAYLOADS[name] ?? { ok: true }));
    const hand = createPhoneTaskHand(forcedFixture.deps, { tokenFile: forcedFixture.tokenFile, transport });
    const out = await hand.run({
      taskId,
      action: "run",
      params: { goal: "打开设置" },
      forceManualApproval: true,
    });
    assert.equal(out.code, "awaiting_approval", out.text);
    assert.equal(judgeCalls, 0, "强制人批不送模型");
    assert.equal(calls.length, 0);
    assert.equal(listApprovals(forcedFixture.deps.db)[0]?.status, "pending");
  } finally {
    forcedFixture.cleanup();
  }

  const sensitiveFixture = makeFixture();
  try {
    sensitiveFixture.deps.config.approvals.auto_approve_max_tier = 4;
    let judgeCalls = 0;
    sensitiveFixture.deps.judgeApproval = async () => {
      judgeCalls += 1;
      return JUDGE_APPROVE;
    };
    const taskId = createTask(sensitiveFixture.deps.db, { intent: "让手机打开设置" });
    const { transport, calls } = makePhoneTransport((name) => jsonResult(PAYLOADS[name] ?? { ok: true }));
    const hand = createPhoneTaskHand(sensitiveFixture.deps, { tokenFile: sensitiveFixture.tokenFile, transport });
    const sensitive: TierVerdict = {
      tier: 4,
      rule: "sensitive_data_class",
      reason: "敏感数据类别 credential",
      handling: "ask",
      sideEffect: "unknown",
      judgeNeeded: true,
      dataClass: "credential",
    };
    const out = await hand.run(
      { taskId, action: "run", params: { goal: "打开设置" } },
      { judge: () => sensitive },
    );
    assert.equal(out.code, "awaiting_approval", out.text);
    assert.equal(judgeCalls, 0, "敏感数据不送模型");
    assert.equal(calls.length, 0);
    assert.equal(listApprovals(sensitiveFixture.deps.db)[0]?.status, "pending");
  } finally {
    sensitiveFixture.cleanup();
  }
});

test("模型同意 run 后手机侧 waiting_on_phone：摘要仍明说本人操作、远程不能批准", async () => {
  const f = makeFixture();
  try {
    f.deps.judgeApproval = async () => JUDGE_APPROVE;
    const taskId = createTask(f.deps.db, { intent: "让手机付款" });
    const { transport, calls } = makePhoneTransport(() =>
      jsonResult({
        task_id: "mcp-task-2",
        status: "waiting_on_phone",
        waiting_for: "confirmation",
        progress: "要你确认付款",
        conversation: CONVERSATION,
      }),
    );
    const hand = createPhoneTaskHand(f.deps, { tokenFile: f.tokenFile, transport });
    const out = await hand.run({ taskId, action: "run", params: { goal: "付款" } });
    assert.equal(out.ok, true, out.text);
    assert.equal(calls.length, 1);
    assert.ok(out.text.includes("要在手机上由本人操作"), out.text);
    assert.ok(out.text.includes("远程不能批准"), out.text);
  } finally {
    f.cleanup();
  }
});

test("工具描述与参数说明：写动作先过模型审批员，不再写「每次都要人点」", () => {
  assert.match(PHONE_TASK_TOOL_DESCRIPTION, /run\/answer\/steer\/cancel 先过模型审批员/);
  assert.match(PHONE_TASK_TOOL_DESCRIPTION, /不可逆、影响大、模型没结论或审批不可用时出请示卡/);
  assert.match(PHONE_TASK_TOOL_DESCRIPTION, /set_volume/);
  assert.match(PHONE_TASK_TOOL_DESCRIPTION, /确定性写动作走同一套模型审批员/);
  assert.equal(PHONE_TASK_TOOL_DESCRIPTION.includes("每次都会先出请示卡"), false);
  assert.equal(PHONE_TASK_TOOL_DESCRIPTION.includes("每次都要人点"), false);
  assert.match(PHONE_TASK_ACTION_HELP, /run\/answer\/steer\/cancel 先过模型审批员/);
  assert.match(PHONE_TASK_ACTION_HELP, /set_volume/);
  assert.equal(PHONE_TASK_ACTION_HELP.includes("每次都要人点同意"), false);
  const actionSchema = (PHONE_TASK_TOOL_PARAMETERS as { properties?: Record<string, { description?: string; enum?: string[] }> })
    .properties?.["action"];
  assert.match(String(actionSchema?.description ?? ""), /写动作先过模型审批员/);
  assert.match(String(actionSchema?.description ?? ""), /set_volume/);
  assert.equal(String(actionSchema?.description ?? "").includes("写动作每次都要人点"), false);
  for (const action of PHONE_TASK_DETERMINISTIC_ACTIONS) {
    assert.ok(actionSchema?.enum?.includes(action), `参数枚举缺 ${action}`);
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

test("工具映射：十八个动作都指向言出的对应工具", () => {
  assert.deepEqual(PHONE_TASK_TOOL_MAP, {
    list: "mika_list_tasks",
    status: "mika_task_status",
    wait: "mika_wait_task",
    run: "mika_run_task",
    answer: "mika_answer",
    steer: "mika_steer_task",
    cancel: "mika_cancel_task",
    set_volume: "mika_phone_device_control",
    set_brightness: "mika_phone_device_control",
    set_auto_brightness: "mika_phone_device_control",
    set_sound_mode: "mika_phone_device_control",
    set_dnd: "mika_phone_device_control",
    set_hotspot: "mika_phone_device_control",
    set_flashlight: "mika_phone_device_control",
    set_screen_timeout: "mika_phone_device_control",
    media_control: "mika_phone_device_control",
    set_alarm: "mika_phone_set_alarm",
    set_timer: "mika_phone_set_timer",
  });
  for (const action of PHONE_TASK_DETERMINISTIC_ACTIONS) {
    assert.equal(isPhoneTaskDeterministic(action), true, action);
    assert.equal(isPhoneTaskReadOnly(action), false, action);
  }
});

test("接线：phone_task 进 DOT_HAND_TOOL_NAMES 与身份追踪表（漏了会双份审批或 identity_missing）", () => {
  assert.ok(DOT_HAND_TOOL_NAMES.includes("phone_task"));
  assert.ok(IDENTITY_TRACKED_TOOLS.has("phone_task"));
});
