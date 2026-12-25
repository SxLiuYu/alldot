/**
 * src/hands/wechat.test.ts —— 微信手的验收。
 *
 * 不连真微信：MCP 那一层用注入的 transport 假装（`McpTransport` 是现成的接缝）。
 * 要钉住的是这只手的**治理行为**，不是微信能不能点：
 * 1. 动作归一与参数裁剪：模型给 "sessions" 也认，多余的键不往下递；
 * 2. 缺参数在动手前就拒（send 没 text / read 没名字）；
 * 3. 副作用分类：只读 safe、open replayable、send/commit unknown（→ 一定走请示卡）；
 * 4. 端到端一走：runHandShell 里只读动作落一步 succeeded，正文回到调用方；
 * 5. MCP 挂了要落 failed 步骤，不能假成功；
 * 6. send 第一次只出请示卡，不碰 MCP。
 */

import test from "node:test";
import assert from "node:assert/strict";

import { getArtifact, getTask, listApprovals, listSteps, migrate } from "../ledger/index.ts";
import { createTask, makeTempDb } from "../ledger/test-helpers.ts";
import type { HandDeps } from "./hand.ts";
import type { McpHttpResponse, McpTransport } from "../mcp/client.ts";
import {
  createWechatHand,
  filterWechatParams,
  isWechatReadOnly,
  normalizeWechatAction,
  parseWechatDriverOutcome,
  validateWechatRequest,
  WECHAT_TIMEOUT_MS,
} from "./wechat.ts";
import { defaultConfig } from "../config.ts";

function rpc(id: unknown, result: unknown): McpHttpResponse {
  return { status: 200, headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id, result }) };
}

/** 假 MCP：initialize 直接过，tools/call 记下工具名，回一条固定文本或错误。 */
function fakeTransport(reply: { text?: string; fail?: boolean } = {}): {
  transport: McpTransport;
  calls: Array<{ name: string; args: Record<string, unknown> }>;
} {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const transport: McpTransport = {
    async post(body: string): Promise<McpHttpResponse> {
      const msg = JSON.parse(body) as { id?: unknown; method?: unknown; params?: unknown };
      const method = msg.method;
      if (method === "initialize") {
        return {
          status: 200,
          headers: { "content-type": "application/json", "mcp-session-id": "sess_fake" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: { protocolVersion: "2024-11-05", serverInfo: { name: "wechat", version: "0.3.0" }, capabilities: {} },
          }),
        };
      }
      if (method === "notifications/initialized") return { status: 202, headers: {}, body: "" };
      if (method === "tools/call") {
        const params = msg.params as { name: string; arguments?: Record<string, unknown> };
        calls.push({ name: params.name, args: params.arguments ?? {} });
        if (reply.fail === true) {
          return {
            status: 200,
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "微信窗口没找到" } }),
          };
        }
        return rpc(msg.id, { content: [{ type: "text", text: reply.text ?? "微信在：主屏，1280x800，12 个会话" }] });
      }
      return rpc(msg.id, {});
    },
  };
  return { transport, calls };
}

function makeFixture(): { deps: HandDeps; cleanup: () => void } {
  const tmp = makeTempDb();
  migrate(tmp.db);
  return { deps: { db: tmp.db, config: defaultConfig() }, cleanup: () => tmp.cleanup() };
}

test("动作归一：常见叫法都认，不认识的返回 null", () => {
  assert.equal(normalizeWechatAction("sessions"), "list");
  assert.equal(normalizeWechatAction("read_conversation"), "read");
  assert.equal(normalizeWechatAction("SEND"), "send");
  assert.equal(normalizeWechatAction("chats"), "chats");
  assert.equal(normalizeWechatAction("chat_list"), "chats");
  assert.equal(normalizeWechatAction("conversations"), "chats");
  assert.equal(normalizeWechatAction("会话列表"), "chats");
  assert.equal(normalizeWechatAction("history"), "history");
  assert.equal(normalizeWechatAction("history_messages"), "history");
  assert.equal(normalizeWechatAction("历史"), "history");
  assert.equal(normalizeWechatAction("聊天记录"), "history");
  assert.equal(normalizeWechatAction("截屏"), null);
  assert.equal(normalizeWechatAction(""), null);
});

test("参数裁剪：多余键不往下递，limit 有默认", () => {
  assert.deepEqual(filterWechatParams("list", { limit: 5, evil: 1 }), { limit: 5 });
  assert.deepEqual(filterWechatParams("list", {}), { limit: 15 });
  assert.deepEqual(filterWechatParams("read", { name: "文件传输助手", limit: 3 }), { limit: 3, name: "文件传输助手" });
  assert.deepEqual(filterWechatParams("send", { text: "早", to: "小王", dry_run: true }), {
    text: "早",
    to: "小王",
    dry_run: true,
  });
});

test("参数裁剪：chats 不透多余键；history 只留 name/since/until/limit/voice，limit 夹在 1..1000", () => {
  assert.deepEqual(filterWechatParams("chats", { limit: 5, evil: 1 }), {});
  assert.deepEqual(filterWechatParams("history", {}), { limit: 200 });
  assert.deepEqual(
    filterWechatParams("history", {
      to: "文件传输助手", since: "2026-12-01T00:00:00+08:00",
      until: "2026-12-02 00:00", limit: 50, evil: 1,
    }),
    {
      name: "文件传输助手", limit: 50,
      since: "2026-12-01T00:00:00+08:00", until: "2026-12-02 00:00",
    },
  );
  assert.deepEqual(filterWechatParams("history", { name: "某人", limit: 5000 }), { name: "某人", limit: 1000 });
  assert.deepEqual(filterWechatParams("history", { name: "某人", limit: -3 }), { name: "某人", limit: 200 });
  // voice：0 表示不要转写，10 是上限，非数字不透（不传就走服务端默认 3）
  assert.deepEqual(filterWechatParams("history", { name: "某人", voice: 0 }), { name: "某人", limit: 200, voice: 0 });
  assert.deepEqual(filterWechatParams("history", { name: "某人", voice: 99 }), { name: "某人", limit: 200, voice: 10 });
  assert.deepEqual(filterWechatParams("history", { name: "某人", voice: "abc" }), { name: "某人", limit: 200 });
});

test("缺参数在动手前拒：send 没 text、read/history/open 没名字", () => {
  assert.equal(validateWechatRequest("send", {})?.code, "missing_text");
  assert.equal(validateWechatRequest("read", { limit: 3 })?.code, "missing_name");
  assert.equal(validateWechatRequest("history", { limit: 3 })?.code, "missing_name");
  assert.match(validateWechatRequest("history", {})?.text ?? "", /chats/);
  assert.equal(validateWechatRequest("history", { name: "文件传输助手" }), null);
  assert.equal(validateWechatRequest("open", {})?.code, "missing_name");
  // 发送走驱动后，to 也成了必填（驱动按会话名导航）
  assert.equal(validateWechatRequest("send", { text: "在" })?.code, "missing_to");
  assert.equal(validateWechatRequest("send", { to: "文件传输助手", text: "在" }), null);
});

test("缺参数：send 不支持多行（驱动按回车发送）", () => {
  assert.equal(validateWechatRequest("send", { to: "文件传输助手", text: "a\nb" })?.code, "multiline_text");
});

test("驱动输出解析：成功拿 sent/标题，失败抛错误码", () => {
  const ok = parseWechatDriverOutcome({
    exitCode: 0,
    stdout: 'noise\n{"ok":true,"sent":true,"verified_title":"文 件 传 输 助 手"}',
    stderr: "",
  });
  assert.equal(ok["sent"], true);
  assert.equal(ok["verified_title"], "文 件 传 输 助 手");

  assert.throws(
    () =>
      parseWechatDriverOutcome({
        exitCode: 1,
        stdout: '{"ok":false,"error":"TITLE_MISMATCH:want=群A got=群B"}',
        stderr: "",
      }),
    /TITLE_MISMATCH/,
  );
  assert.throws(
    () => parseWechatDriverOutcome({ exitCode: 1, stdout: "", stderr: "boom" }),
    /没有输出/,
  );
});

test("发消息：注入驱动后也只是先出请示卡，批准前一次都不许调驱动", async () => {
  const f = makeFixture();
  try {
    const taskId = createTask(f.deps.db, { intent: "给文件传输助手发一句测试" });
    let driverCalls = 0;
    const hand = createWechatHand(f.deps, {
      driverRunner: () => {
        driverCalls += 1;
        return { exitCode: 0, stdout: '{"ok":true,"sent":true,"verified_title":"文件传输助手"}', stderr: "" };
      },
    });

    const out = await hand.run({
      taskId,
      action: "send",
      params: { to: "文件传输助手", text: "charlie 驱动单测" },
    });
    assert.equal(out.ok, false);
    assert.equal(out.code, "awaiting_approval", out.text);
    assert.notEqual(out.approvalId, null);
    assert.equal(driverCalls, 0, "等待批准时不许碰驱动");
    assert.equal(listApprovals(f.deps.db).length, 1);
  } finally {
    f.cleanup();
  }
});

test("副作用分类：只读 safe（含 chats/history），send/open 不算只读", () => {
  assert.equal(isWechatReadOnly("status"), true);
  assert.equal(isWechatReadOnly("screenshot"), true);
  assert.equal(isWechatReadOnly("chats"), true);
  assert.equal(isWechatReadOnly("history"), true);
  assert.equal(isWechatReadOnly("send"), false);
  assert.equal(isWechatReadOnly("open"), false);
});

test("超时给足：wx_status 实测 150 秒，20 秒的默认值会把所有微信动作打成超时", () => {
  assert.ok(WECHAT_TIMEOUT_MS >= 160_000, `现在是 ${WECHAT_TIMEOUT_MS}ms`);
});

test("端到端：只读动作走完七步壳，落一步 succeeded，正文回到调用方", async () => {
  const f = makeFixture();
  try {
    const taskId = createTask(f.deps.db, { intent: "看看微信有几个会话" });
    const { transport, calls } = fakeTransport();
    const hand = createWechatHand(f.deps, { transport });

    const out = await hand.run({ taskId, action: "list", params: { limit: 5 } });
    assert.equal(out.ok, true, `${out.code}：${out.text}`);
    assert.match(out.text, /12 个会话/);
    assert.doesNotMatch(out.text, /数据时间：/, "list 走界面实时读，不是 wxdb 缓存，不标 stale");

    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.name, "wx_sessions");
    assert.deepEqual(calls[0]?.args, { limit: 5 });

    const steps = listSteps(f.deps.db, taskId);
    assert.equal(steps.length, 1);
    assert.equal(steps[0]?.tool, "wechat");
    assert.equal(steps[0]?.status, "succeeded");
    assert.equal(listApprovals(f.deps.db).length, 0);
  } finally {
    f.cleanup();
  }
});

test("端到端：history 调 wx_history，参数带 name/since/until/limit，落 succeeded，不走审批", async () => {
  const f = makeFixture();
  try {
    const taskId = createTask(f.deps.db, { intent: "读最近一周的微信历史" });
    const { transport, calls } = fakeTransport({ text: "7 条历史" });
    const hand = createWechatHand(f.deps, { transport });

    const out = await hand.run({
      taskId,
      action: "history",
      params: {
        name: "文件传输助手", since: "2026-12-01T00:00:00+08:00",
        until: "2026-12-02 00:00", limit: 50, evil: 1,
      },
    });
    assert.equal(out.ok, true, `${out.code}：${out.text}`);
    assert.match(out.text, /7 条历史/);

    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.name, "wx_history");
    assert.deepEqual(calls[0]?.args, {
      name: "文件传输助手", since: "2026-12-01T00:00:00+08:00", until: "2026-12-02 00:00", limit: 50,
    });

    const steps = listSteps(f.deps.db, taskId);
    assert.equal(steps.length, 1);
    assert.equal(steps[0]?.tool, "wechat");
    assert.equal(steps[0]?.status, "succeeded");
    assert.equal(listApprovals(f.deps.db).length, 0);
  } finally {
    f.cleanup();
  }
});

test("端到端：chats 调 wx_chats（不传参数），落 succeeded，不走审批", async () => {
  const f = makeFixture();
  try {
    const taskId = createTask(f.deps.db, { intent: "看看历史库里有哪些会话" });
    const { transport, calls } = fakeTransport({ text: "42 个会话" });
    const hand = createWechatHand(f.deps, { transport });

    const out = await hand.run({ taskId, action: "chats", params: { limit: 5 } });
    assert.equal(out.ok, true, `${out.code}：${out.text}`);
    assert.match(out.text, /42 个会话/);

    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.name, "wx_chats");
    assert.deepEqual(calls[0]?.args, {});

    const steps = listSteps(f.deps.db, taskId);
    assert.equal(steps.length, 1);
    assert.equal(steps[0]?.status, "succeeded");
    assert.equal(listApprovals(f.deps.db).length, 0);
  } finally {
    f.cleanup();
  }
});

test("wxdb 缓存读结果带数据时间：chats 新鲜时 stale=false", async () => {
  const f = makeFixture();
  const last = Math.floor(Date.now() / 1000) - 60;
  const text = JSON.stringify({
    count: 1,
    chats: [{ name: "文件传输助手", wxid: "filehelper", count: 3, last_ts: last }],
  });
  try {
    const taskId = createTask(f.deps.db, { intent: "看看微信会话的数据时间" });
    const { transport } = fakeTransport({ text });
    const hand = createWechatHand(f.deps, { transport });

    const out = await hand.run({ taskId, action: "chats", params: {} });
    assert.equal(out.ok, true, `${out.code}：${out.text}`);
    assert.match(out.text, /文件传输助手/);
    assert.match(out.text, /数据时间：\d{4}-\d{2}-\d{2} \d{2}:\d{2}（本地缓存）$/);
    assert.doesNotMatch(out.text, /可能不是最新/);

    const art = getArtifact(f.deps.db, out.resultRef ?? "");
    const data = (JSON.parse(String(art.found ? art.content ?? "" : "")) as { data?: Record<string, unknown> }).data ?? {};
    assert.equal(data["data_as_of"], new Date(last * 1000).toISOString());
    assert.equal(data["stale"], false);
  } finally {
    f.cleanup();
  }
});

test("wxdb 缓存读结果带数据时间：history 拿到的是旧消息就标 stale=true", async () => {
  const f = makeFixture();
  const ts = Math.floor(Date.now() / 1000) - 20 * 60;
  const text = JSON.stringify({
    name: "文件传输助手", count: 1, since: "", until: "",
    messages: [{ ts, time: "旧时间", sender: "wxid_x", sender_name: "张三", text: "上周的消息", is_me: false }],
  });
  try {
    const taskId = createTask(f.deps.db, { intent: "读一条旧微信历史" });
    const { transport } = fakeTransport({ text });
    const hand = createWechatHand(f.deps, { transport });

    const out = await hand.run({ taskId, action: "history", params: { name: "文件传输助手", limit: 10 } });
    assert.equal(out.ok, true, `${out.code}：${out.text}`);
    assert.match(out.text, /上周的消息/);
    assert.match(out.text, /数据时间：\d{4}-\d{2}-\d{2} \d{2}:\d{2}（本地缓存），可能不是最新$/);

    const art = getArtifact(f.deps.db, out.resultRef ?? "");
    const data = (JSON.parse(String(art.found ? art.content ?? "" : "")) as { data?: Record<string, unknown> }).data ?? {};
    assert.equal(data["data_as_of"], new Date(ts * 1000).toISOString());
    assert.equal(data["stale"], true);
  } finally {
    f.cleanup();
  }
});

test("wxdb 缓存读结果拿不到时间：data_as_of=null、stale=true，不编时间", async () => {
  const f = makeFixture();
  const text = JSON.stringify({ name: "文件传输助手", count: 0, since: "", until: "", messages: [] });
  try {
    const taskId = createTask(f.deps.db, { intent: "读空历史" });
    const { transport } = fakeTransport({ text });
    const hand = createWechatHand(f.deps, { transport });

    const out = await hand.run({ taskId, action: "history", params: { name: "文件传输助手" } });
    assert.equal(out.ok, true, `${out.code}：${out.text}`);
    assert.match(out.text, /数据时间：拿不到（本地缓存），可能不是最新$/);

    const art = getArtifact(f.deps.db, out.resultRef ?? "");
    const data = (JSON.parse(String(art.found ? art.content ?? "" : "")) as { data?: Record<string, unknown> }).data ?? {};
    assert.equal(data["data_as_of"], null);
    assert.equal(data["stale"], true);
  } finally {
    f.cleanup();
  }
});

test("MCP 挂了：落 failed 步骤，不假成功", async () => {
  const f = makeFixture();
  try {
    const taskId = createTask(f.deps.db, { intent: "看看微信状态" });
    const { transport } = fakeTransport({ fail: true });
    const hand = createWechatHand(f.deps, { transport });

    const out = await hand.run({ taskId, action: "status", params: {} });
    assert.equal(out.ok, false);
    assert.match(out.text, /微信|mcp_failed/);

    const steps = listSteps(f.deps.db, taskId);
    assert.equal(steps.length, 1);
    assert.equal(steps[0]?.status, "failed");
  } finally {
    f.cleanup();
  }
});

test("发消息：先出请示卡（实测第 4 档），等批准前不碰 MCP", async () => {
  const f = makeFixture();
  try {
    const taskId = createTask(f.deps.db, { intent: "给小王的微信发一句早" });
    const { transport, calls } = fakeTransport();
    const hand = createWechatHand(f.deps, { transport });

    const out = await hand.run({ taskId, action: "send", params: { text: "早", to: "小王" } });
    assert.equal(out.ok, false);
    assert.equal(out.code, "awaiting_approval", out.text);
    assert.notEqual(out.approvalId, null);
    assert.deepEqual(calls, [], "等待批准时不许碰微信");
    assert.equal(listApprovals(f.deps.db).length, 1);
    assert.equal(getTask(f.deps.db, taskId)?.state, "awaiting_approval");
  } finally {
    f.cleanup();
  }
});
