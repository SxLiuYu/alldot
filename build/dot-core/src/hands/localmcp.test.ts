/**
 * src/hands/localmcp.test.ts —— 本机 LocalMCP 手的验收（假 transport，不连真服务）。
 *
 * 钉住：
 * 1. 动作别名、参数白名单/限幅/必填；
 * 2. 只读动作 agents/result：1 档 allow、无审批、工具名与参数正确、x-secret-key 头、摘要带关键字段、artifact 不含 key；
 * 3. 写动作 dispatch/cancel：先出卡、批准前不调 MCP、批准后执行、拒绝不执行；
 * 4. 密钥 JSON/明文都认；读不到或为空 prepare 失败且不调 MCP；
 * 5. MCP 错误保留错误码，错误正文里的 key 要脱敏；
 * 6. 接线：工具名进 DOT_HAND_TOOL_NAMES / IDENTITY_TRACKED_TOOLS，工人提示词按工具表出现。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { decideApproval, getArtifact, getTask, listApprovals, listSteps, migrate } from "../ledger/index.ts";
import { createTask, makeTempDb } from "../ledger/test-helpers.ts";
import { defaultConfig } from "../config.ts";
import type { TierVerdict } from "../gate/types.ts";
import type { McpHttpResponse, McpTransport } from "../mcp/client.ts";
import { systemPrompt } from "../dispatch/local-worker.ts";
import type { HandDeps } from "./hand.ts";
import { DOT_HAND_TOOL_NAMES } from "./hand.ts";
import { IDENTITY_TRACKED_TOOLS } from "./index.ts";
import {
  adjustLocalMcpVerdict,
  createLocalMcpHand,
  filterLocalMcpParams,
  formatLocalMcpSummary,
  isLocalMcpReadOnly,
  normalizeLocalMcpAction,
  validateLocalMcpRequest,
  LOCALMCP_TOOL_MAP,
} from "./localmcp.ts";

const SECRET = "unit-test-localmcp-secret-42";

interface Fixture {
  deps: HandDeps;
  keyFile: string;
  cleanup: () => void;
}

/** content：undefined = 默认 JSON {key}；null = 不写文件；字符串 = 原样写入。 */
function makeFixture(content?: string | null): Fixture {
  const tmp = makeTempDb();
  migrate(tmp.db);
  const keyFile = join(tmp.dir, "cli.pid.json");
  if (content !== null) {
    writeFileSync(keyFile, content ?? JSON.stringify({ key: SECRET, pid: 1234 }), "utf8");
  }
  return {
    deps: { db: tmp.db, config: defaultConfig() },
    keyFile,
    cleanup: () => tmp.cleanup(),
  };
}

interface Call {
  name: string;
  args: Record<string, unknown>;
  secret: string;
  headers: Record<string, string>;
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

function makeLocalTransport(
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
          secret: headers["x-secret-key"] ?? headers["X-Secret-Key"] ?? "",
          headers,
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
  agent_list: {
    ok: true,
    engines: [
      { engine: "zcode", available: true },
      { engine: "other", available: false },
    ],
    sessions: [
      {
        engine: "zcode",
        sessionId: "ses_abc",
        title: "修 bug",
        cwd: "D:\\work",
        status: "idle",
        updatedAt: 1_700_000_000_000,
      },
    ],
    projects: [],
    discoveredSessions: [],
  },
  agent_dispatch: {
    ok: true,
    delivery: "queued",
    transport: "local",
    cwd: "D:\\work",
    project: "work",
    task: {
      taskId: "tsk_123",
      status: "working",
      uiStatus: "working",
      statusMessage: "",
      engine: "zcode",
      sessionId: "ses_new",
      title: "修登录 bug",
      sessionUrl: "http://127.0.0.1:8787/s/ses_new",
    },
    workbenchUrl: "http://127.0.0.1:8787/w/tsk_123",
    sessionUrl: "http://127.0.0.1:8787/s/ses_new",
  },
  agent_result: {
    ok: true,
    task: { taskId: "tsk_123", status: "completed", statusMessage: "done" },
    output: { text: "已经改好并跑过测试", totalChars: 10 },
  },
  agent_result_cancel: {
    ok: true,
    task: { taskId: "tsk_123", status: "cancelled", statusMessage: "已取消" },
  },
};

test("动作别名：中英文都认，不认识回 null", () => {
  assert.equal(normalizeLocalMcpAction("AGENTS"), "agents");
  assert.equal(normalizeLocalMcpAction("查看"), "agents");
  assert.equal(normalizeLocalMcpAction("列表"), "agents");
  assert.equal(normalizeLocalMcpAction("结果"), "result");
  assert.equal(normalizeLocalMcpAction("查询"), "result");
  assert.equal(normalizeLocalMcpAction("status"), "result");
  assert.equal(normalizeLocalMcpAction("派活"), "dispatch");
  assert.equal(normalizeLocalMcpAction("下发"), "dispatch");
  assert.equal(normalizeLocalMcpAction("安排"), "dispatch");
  assert.equal(normalizeLocalMcpAction("取消"), "cancel");
  assert.equal(normalizeLocalMcpAction("重启电脑"), null);
  assert.equal(normalizeLocalMcpAction(undefined), null);
});

test("参数裁剪：白名单、限幅与按码点截断，多余键不递", () => {
  // agents：include_sessions 恒 true；limit 默认 10，限 1..30
  assert.deepEqual(filterLocalMcpParams("agents", {}), { include_sessions: true, limit: 10 });
  assert.deepEqual(filterLocalMcpParams("agents", { engine: " zcode ", query: " bug ", limit: 999, extra: "x" }), {
    include_sessions: true,
    engine: "zcode",
    query: "bug",
    limit: 30,
  });
  assert.deepEqual(filterLocalMcpParams("agents", { limit: 0 }), { include_sessions: true, limit: 1 });

  // dispatch：prompt 按码点截断 12000；engine 默认 zcode；headless 恒 true；session → target；wait_seconds 0 省略
  const longPrompt = "😀".repeat(12_001);
  const cutPrompt = filterLocalMcpParams("dispatch", { prompt: longPrompt });
  assert.equal(Array.from(String(cutPrompt["prompt"])).length, 12_000);
  assert.equal(cutPrompt["engine"], "zcode");
  assert.equal(cutPrompt["headless"], true);
  assert.equal("wait_seconds" in cutPrompt, false);
  assert.deepEqual(
    filterLocalMcpParams("dispatch", {
      prompt: " 修 bug ",
      cwd: " D:\\work ",
      title: " 修登录 bug ",
      session: " ses_old ",
      wait_seconds: 99,
      engine: " zcode ",
      extra: "drop",
    }),
    {
      engine: "zcode",
      prompt: "修 bug",
      cwd: "D:\\work",
      title: "修登录 bug",
      target: "ses_old",
      headless: true,
      wait_seconds: 20,
    },
  );
  assert.deepEqual(filterLocalMcpParams("dispatch", { prompt: "做事", wait_seconds: 0 }), {
    engine: "zcode",
    prompt: "做事",
    headless: true,
  });

  // result：task_id 必填；max_chars 200..32000 默认 4000；action 恒 get
  assert.deepEqual(filterLocalMcpParams("result", { task_id: " tsk_1 ", max_chars: 99, extra: "x" }), {
    task_id: "tsk_1",
    action: "get",
    max_chars: 200,
  });
  assert.deepEqual(filterLocalMcpParams("result", { task_id: "tsk_1" }), {
    task_id: "tsk_1",
    action: "get",
    max_chars: 4000,
  });
  assert.deepEqual(filterLocalMcpParams("result", { task_id: "tsk_1", max_chars: 99999 }), {
    task_id: "tsk_1",
    action: "get",
    max_chars: 32000,
  });

  // cancel：task_id 必填；message 截断 500；action 恒 cancel
  assert.equal(
    String(filterLocalMcpParams("cancel", { task_id: "t1", message: "字".repeat(600) })["message"]).length,
    500,
  );
  assert.deepEqual(filterLocalMcpParams("cancel", { task_id: " t1 " }), { task_id: "t1", action: "cancel" });
  assert.deepEqual(filterLocalMcpParams("cancel", { task_id: "t1", message: " 不要了 " }), {
    task_id: "t1",
    action: "cancel",
    message: "不要了",
  });
});

test("必填检查：dispatch 要 prompt，result/cancel 要 task_id", () => {
  assert.ok(validateLocalMcpRequest("dispatch", filterLocalMcpParams("dispatch", {}))?.includes("prompt"));
  assert.equal(validateLocalMcpRequest("dispatch", filterLocalMcpParams("dispatch", { prompt: "做事" })), null);
  assert.ok(validateLocalMcpRequest("result", filterLocalMcpParams("result", {}))?.includes("task_id"));
  assert.ok(validateLocalMcpRequest("cancel", filterLocalMcpParams("cancel", {}))?.includes("task_id"));
  assert.equal(validateLocalMcpRequest("agents", filterLocalMcpParams("agents", {})), null);
});

test("闸门：只读压 1 档；写动作抬到 4 档 ask + judgeNeeded；deny/human/dataClass 不压", () => {
  const unclear: TierVerdict = {
    tier: 3,
    rule: "unclear",
    reason: "测试",
    handling: "ask",
    sideEffect: "unknown",
    judgeNeeded: false,
  };
  for (const action of ["agents", "result"] as const) {
    const read = adjustLocalMcpVerdict(unclear, action);
    assert.equal(read.tier, 1);
    assert.equal(read.rule, "localmcp_readonly");
    assert.equal(read.handling, "allow");
    assert.equal(read.sideEffect, "safe");
    assert.equal(read.judgeNeeded, false);
  }
  for (const action of ["dispatch", "cancel"] as const) {
    const write = adjustLocalMcpVerdict({ ...unclear, tier: 1, handling: "allow", sideEffect: "safe" }, action);
    assert.equal(write.tier, 4);
    assert.equal(write.rule, "localmcp_write");
    assert.equal(write.handling, "ask");
    assert.equal(write.sideEffect, "unknown");
    assert.equal(write.judgeNeeded, true);
  }
  const deny: TierVerdict = { ...unclear, tier: 6, handling: "deny", rule: "dangerous" };
  const human: TierVerdict = { ...unclear, tier: 5, handling: "human", rule: "identity_money" };
  const dataClass: TierVerdict = { ...unclear, dataClass: "credential" };
  assert.equal(adjustLocalMcpVerdict(deny, "agents"), deny);
  assert.equal(adjustLocalMcpVerdict(human, "dispatch"), human);
  assert.equal(adjustLocalMcpVerdict(dataClass, "result"), dataClass);
  assert.equal(adjustLocalMcpVerdict(unclear, undefined), unclear);
  assert.equal(isLocalMcpReadOnly("result"), true);
  assert.equal(isLocalMcpReadOnly("dispatch"), false);
});

test("只读动作 agents/result：1 档、不出卡、工具名与参数正确、x-secret-key 头、摘要与 artifact 不含 key", async () => {
  const f = makeFixture();
  try {
    const taskId = createTask(f.deps.db, { intent: "看本机引擎和任务结果" });
    const { transport, calls } = makeLocalTransport((name, args) => {
      if (name === "agent_result" && args["action"] === "cancel") return jsonResult(PAYLOADS["agent_result_cancel"]);
      return jsonResult(PAYLOADS[name] ?? { ok: true });
    });
    const hand = createLocalMcpHand(f.deps, { keyFile: f.keyFile, transport });

    const agents = await hand.run({ taskId, action: "agents", params: { query: "bug", limit: 5 } });
    const result = await hand.run({
      taskId,
      action: "result",
      params: { task_id: "tsk_123", max_chars: 1000 },
    });

    for (const out of [agents, result]) {
      assert.equal(out.ok, true, out.text);
      assert.equal(out.tier, 1);
      assert.equal(out.rule, "localmcp_readonly");
      assert.equal(out.text.includes(SECRET), false);
      const art = getArtifact(f.deps.db, out.resultRef ?? "");
      const content = String(art.found ? art.content ?? "" : "");
      assert.equal(content.includes(SECRET), false, "artifact 不许出现 key");
    }

    assert.ok(agents.text.includes("zcode"), agents.text);
    assert.ok(agents.text.includes("可用"), agents.text);
    assert.ok(agents.text.includes("other"), agents.text);
    assert.ok(agents.text.includes("ses_abc"), agents.text);
    assert.ok(agents.text.includes("修 bug"), agents.text);
    assert.ok(agents.text.includes("D:\\work"), agents.text);

    assert.ok(result.text.includes("tsk_123"), result.text);
    assert.ok(result.text.includes("completed"), result.text);
    assert.ok(result.text.includes("已经改好并跑过测试"), result.text);
    assert.equal(Array.from(result.text).length <= 1000 + 200, true, "正文不超过 max_chars");

    assert.deepEqual(calls.map((c) => c.name), ["agent_list", "agent_result"]);
    assert.deepEqual(calls.map((c) => c.args), [
      { include_sessions: true, query: "bug", limit: 5 },
      { task_id: "tsk_123", action: "get", max_chars: 1000 },
    ]);
    assert.ok(calls.every((c) => c.secret === SECRET));
    assert.ok(calls.every((c) => !("authorization" in c.headers)));
    assert.equal(listSteps(f.deps.db, taskId).filter((s) => s.status === "succeeded").length, 2);
    assert.equal(listApprovals(f.deps.db).length, 0, "只读动作不出卡");
  } finally {
    f.cleanup();
  }
});

test("result 摘要：正文按 max_chars 截断；没正文时附 statusMessage", () => {
  const longText = "字".repeat(5_000);
  const truncated = formatLocalMcpSummary(
    "result",
    {
      ok: true,
      task: { taskId: "tsk_9", status: "completed", statusMessage: "" },
      output: { text: longText, totalChars: 5_000 },
    },
    300,
  );
  assert.ok(truncated.includes("tsk_9"));
  assert.ok(truncated.includes("completed"));
  const replyStart = truncated.indexOf("回复：\n") + "回复：\n".length;
  const shown = truncated.slice(replyStart).split("\n…（")[0];
  assert.equal(Array.from(shown).length, 300, "正文部分不超过 max_chars");
  assert.ok(truncated.includes("已按 max_chars 截短"), truncated);

  const noOutput = formatLocalMcpSummary("result", {
    ok: true,
    task: { taskId: "tsk_9", status: "running", statusMessage: "还在想" },
  });
  assert.ok(noOutput.includes("running"), noOutput);
  assert.ok(noOutput.includes("还在想"), noOutput);
});

test("dispatch：先出请示卡，批准前不调 MCP；批准后调 agent_dispatch，参数与摘要正确；再调仍出卡", async () => {
  const f = makeFixture();
  try {
    const taskId = createTask(f.deps.db, { intent: "让本机 ZCode 修 bug" });
    const { transport, calls } = makeLocalTransport((name) => jsonResult(PAYLOADS[name] ?? { ok: true }));
    const hand = createLocalMcpHand(f.deps, { keyFile: f.keyFile, transport });
    const params = {
      prompt: "修一下登录 bug",
      cwd: "D:\\work",
      title: "修登录 bug",
      session: "ses_old",
      wait_seconds: 5,
    };

    const first = await hand.run({ taskId, action: "dispatch", params });
    assert.equal(first.ok, false);
    assert.equal(first.code, "awaiting_approval", first.text);
    assert.notEqual(first.approvalId, null);
    assert.equal(calls.length, 0, "等批准时不许碰 MCP");
    const cards = listApprovals(f.deps.db);
    assert.equal(cards.length, 1);
    assert.ok(String(cards[0]!.title ?? "").includes("本机引擎"));
    assert.ok(String(cards[0]!.title ?? "").includes("修一下登录 bug"));
    const cardDetail = JSON.parse(String(cards[0]!.detail_json ?? "{}"));
    assert.ok(String(cardDetail.question ?? "").includes("本机 ZCode"));
    assert.ok(String(cards[0]!.detail_json ?? "").includes("修一下登录 bug"));

    assert.equal(decideApproval(f.deps.db, first.approvalId ?? "", { decision: "approved", decidedBy: "cli" }), true);
    const second = await hand.run({ taskId, action: "dispatch", params });
    assert.equal(second.ok, true, second.text);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.name, "agent_dispatch");
    assert.deepEqual(calls[0]!.args, {
      engine: "zcode",
      prompt: "修一下登录 bug",
      cwd: "D:\\work",
      title: "修登录 bug",
      target: "ses_old",
      headless: true,
      wait_seconds: 5,
    });
    assert.equal(calls[0]!.secret, SECRET);

    assert.equal(second.tier, 4);
    assert.equal(second.rule, "localmcp_write");
    assert.ok(second.text.includes("tsk_123"), second.text);
    assert.ok(second.text.includes("ZCode"), second.text);
    assert.ok(second.text.includes("ses_new"), second.text);
    assert.ok(second.text.includes("working"), second.text);
    assert.ok(second.text.includes("http://127.0.0.1:8787/s/ses_new"), second.text);
    assert.ok(second.text.includes("用 localmcp result 查进度"), second.text);
    assert.equal(second.text.includes(SECRET), false);
    const art = getArtifact(f.deps.db, second.resultRef ?? "");
    assert.equal(String(art.found ? art.content ?? "" : "").includes(SECRET), false);

    // 同任务同参数再派一次：没声明 always / ask_once，上一单已执行，应再出卡。
    const third = await hand.run({ taskId, action: "dispatch", params });
    assert.equal(third.code, "awaiting_approval", third.text);
    assert.notEqual(third.approvalId, first.approvalId);
    assert.equal(calls.length, 1, "第二张卡还没批，不执行");
  } finally {
    f.cleanup();
  }
});

test("dispatch 拒绝后不调 MCP；再调仍然出卡", async () => {
  const f = makeFixture();
  try {
    const taskId = createTask(f.deps.db, { intent: "让本机 ZCode 修 bug" });
    const { transport, calls } = makeLocalTransport((name) => jsonResult(PAYLOADS[name] ?? { ok: true }));
    const hand = createLocalMcpHand(f.deps, { keyFile: f.keyFile, transport });

    const first = await hand.run({ taskId, action: "dispatch", params: { prompt: "修 bug" } });
    assert.equal(first.code, "awaiting_approval");
    assert.equal(decideApproval(f.deps.db, first.approvalId ?? "", { decision: "rejected", decidedBy: "cli" }), true);
    const again = await hand.run({ taskId, action: "dispatch", params: { prompt: "修 bug" } });
    assert.equal(again.code, "awaiting_approval", again.text);
    assert.notEqual(again.approvalId, first.approvalId);
    assert.equal(calls.length, 0);
  } finally {
    f.cleanup();
  }
});

test("cancel：批准后调 agent_result 的 cancel 动作，摘要如实说明结果", async () => {
  const f = makeFixture();
  try {
    const taskId = createTask(f.deps.db, { intent: "取消本机任务" });
    const { transport, calls } = makeLocalTransport((name, args) => {
      if (name === "agent_result" && args["action"] === "cancel") return jsonResult(PAYLOADS["agent_result_cancel"]);
      return jsonResult(PAYLOADS[name] ?? { ok: true });
    });
    const hand = createLocalMcpHand(f.deps, { keyFile: f.keyFile, transport });
    const params = { task_id: "tsk_123", message: "不需要了" };

    const pending = await hand.run({ taskId, action: "cancel", params });
    assert.equal(pending.code, "awaiting_approval", pending.text);
    assert.equal(calls.length, 0);
    assert.equal(decideApproval(f.deps.db, pending.approvalId ?? "", { decision: "approved", decidedBy: "cli" }), true);

    const done = await hand.run({ taskId, action: "cancel", params });
    assert.equal(done.ok, true, done.text);
    assert.equal(done.tier, 4);
    assert.equal(done.rule, "localmcp_write");
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.name, "agent_result");
    assert.deepEqual(calls[0]!.args, { task_id: "tsk_123", action: "cancel", message: "不需要了" });
    assert.ok(done.text.includes("tsk_123"), done.text);
    assert.ok(done.text.includes("已取消") || done.text.includes("cancelled"), done.text);
  } finally {
    f.cleanup();
  }
});

test("密钥：JSON key 与明文文件都认；文件缺失/为空/无 key 字段 prepare 失败且不调 MCP", async () => {
  // 明文文件
  const plain = makeFixture(`  ${SECRET}\n`);
  try {
    const taskId = createTask(plain.deps.db, { intent: "看本机引擎" });
    const { transport, calls } = makeLocalTransport(() => jsonResult(PAYLOADS["agent_list"]));
    const hand = createLocalMcpHand(plain.deps, { keyFile: plain.keyFile, transport });
    const out = await hand.run({ taskId, action: "agents" });
    assert.equal(out.ok, true, out.text);
    assert.equal(calls[0]!.secret, SECRET);
  } finally {
    plain.cleanup();
  }

  // opts.key 注入：不读文件
  const injected = makeFixture(null);
  try {
    const taskId = createTask(injected.deps.db, { intent: "看本机引擎" });
    const { transport, calls } = makeLocalTransport(() => jsonResult(PAYLOADS["agent_list"]));
    const hand = createLocalMcpHand(injected.deps, { keyFile: injected.keyFile, key: SECRET, transport });
    const out = await hand.run({ taskId, action: "agents" });
    assert.equal(out.ok, true, out.text);
    assert.equal(calls[0]!.secret, SECRET);
  } finally {
    injected.cleanup();
  }

  // 缺失 / 空 / JSON 没有 key
  for (const content of [null, "   \n", JSON.stringify({ pid: 1 })]) {
    const f = makeFixture(content);
    try {
      const taskId = createTask(f.deps.db, { intent: "看本机引擎" });
      const { transport, calls } = makeLocalTransport(() => jsonResult({ ok: true }));
      const hand = createLocalMcpHand(f.deps, { keyFile: f.keyFile, transport });
      const out = await hand.run({ taskId, action: "agents" });
      assert.equal(out.ok, false, `content=${String(content)}`);
      assert.equal(out.code, "failed");
      assert.ok(out.text.includes(f.keyFile), out.text);
      assert.equal(out.text.includes(SECRET), false);
      assert.equal(calls.length, 0, "缺密钥不调 MCP");
      assert.equal(listSteps(f.deps.db, taskId).length, 0);
      assert.equal(listApprovals(f.deps.db).length, 0);
    } finally {
      f.cleanup();
    }
  }
});

test("MCP 报错保留错误码；错误正文中的 key 脱敏", async () => {
  const cases = [
    {
      label: "tool_error 带错误码前缀",
      reply: { __errorText: "task_not_found: 没有这个任务" } as Reply,
      errorCode: "task_not_found",
      needle: "没有这个任务",
    },
    {
      label: "tool_error 纯文本 + 回显 key",
      reply: { __errorText: `引擎报错，密钥是 ${SECRET}` } as Reply,
      errorCode: "localmcp_tool_error",
      needle: "引擎报错",
    },
    {
      label: "JSON ok=false 带 error/detail",
      reply: jsonResult({ ok: false, error: "agent_unavailable", detail: "zcode 没在跑" }) as Reply,
      errorCode: "agent_unavailable",
      needle: "zcode 没在跑",
    },
    {
      label: "JSON ok=false 带 code/detail",
      reply: jsonResult({ ok: false, code: "quota_exceeded", detail: "额度用完了" }) as Reply,
      errorCode: "quota_exceeded",
      needle: "额度用完了",
    },
  ];
  for (const c of cases) {
    const f = makeFixture();
    try {
      const taskId = createTask(f.deps.db, { intent: "查本机结果" });
      const { transport } = makeLocalTransport(() => c.reply);
      const hand = createLocalMcpHand(f.deps, { keyFile: f.keyFile, transport });
      const out = await hand.run({ taskId, action: "result", params: { task_id: "tsk_x" } });
      assert.equal(out.ok, false, c.label);
      assert.equal(out.code, "failed", c.label);
      assert.equal(out.errorCode, c.errorCode, c.label);
      assert.ok(out.text.includes(c.needle), `${c.label}: ${out.text}`);
      assert.equal(out.text.includes(SECRET), false, c.label);
      const art = getArtifact(f.deps.db, out.resultRef ?? "");
      assert.equal(String(art.found ? art.content ?? "" : "").includes(SECRET), false, c.label);
      assert.ok(listSteps(f.deps.db, taskId).some((s) => s.status === "failed"), c.label);
    } finally {
      f.cleanup();
    }
  }
});

test("工具映射与接线：localmcp 进 DOT_HAND_TOOL_NAMES 与身份追踪表", () => {
  assert.deepEqual(LOCALMCP_TOOL_MAP, {
    agents: "agent_list",
    result: "agent_result",
    dispatch: "agent_dispatch",
    cancel: "agent_result",
  });
  assert.ok(DOT_HAND_TOOL_NAMES.includes("localmcp"));
  assert.ok(IDENTITY_TRACKED_TOOLS.has("localmcp"));
});

test("工人提示词：工具表含 localmcp 才出现本机引擎指引，没有就不提", () => {
  const tmp = makeTempDb();
  migrate(tmp.db);
  try {
    const taskId = createTask(tmp.db, { intent: "让本机引擎改代码" });
    const task = getTask(tmp.db, taskId);
    assert.ok(task);
    const withTool = systemPrompt(tmp.db, task, ["practice", "localmcp"]);
    assert.match(withTool, /让本机 ZCode/);
    assert.match(withTool, /dispatch 派活/);
    assert.match(withTool, /localmcp：agents/);
    assert.match(withTool, /就调 localmcp/);
    const without = systemPrompt(tmp.db, task, ["practice", "files"]);
    assert.doesNotMatch(without, /localmcp/);
  } finally {
    tmp.cleanup();
  }
});
