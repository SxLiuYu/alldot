// feishu-adapter.test.mjs —— 飞书入口纯适配器验收。
//
// 通过注入假统一消息入口响应与假飞书发送，验证：
// - 收到一条文本消息只调一次统一消息入口，只发回返回的一条 text；
// - 设置/状态命令也原样交给大脑，入口不再自己判断；
// - 入口不可达或没给出 text 时只发一条提示，不抛、不发第二条；
// - 图片/文件等附件消息仍每条收到一条回执，附件信息随请求带出；
// - 卡片点击回传与结果卡仍可用；
// - 不写 feishu-chat-history.json；
// - 入口源码不再含分流/直答/建任务/历史写入等业务判断。

import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createMessageProcessor, createBridgeRequester, bridgeEndpoint, resolveBridgeApi } from "./feishu-message-pipeline.mjs";
import { createCardActionHandler } from "../dot-core/src/bridge/feishu-card.ts";

function eventOf({
  id = "om_1",
  chatId = "oc_chat",
  chatType = "p2p",
  messageType = "text",
  content = { text: "今天有什么安排" },
  openId = "ou_user",
} = {}) {
  return {
    sender: { sender_id: { open_id: openId } },
    message: {
      message_id: id,
      chat_id: chatId,
      chat_type: chatType,
      message_type: messageType,
      content: JSON.stringify(content),
    },
  };
}

async function processWith(entry, ev) {
  const entryCalls = [];
  const sends = [];
  const processor = createMessageProcessor({
    log: () => {},
    reply: async () => {
      throw new Error("不该绕过 state.send");
    },
    entry: async (request) => {
      entryCalls.push(request);
      return entry(request);
    },
  });
  await processor(ev.message, async (text) => {
    sends.push(text);
    return true;
  }, { failedTexts: [] }, ev);
  return { entryCalls, sends };
}

test("适配器：收一条消息只调一次统一消息入口，只发回返回的一条 text，不写历史", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "feishu-adapter-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const historyPath = join(dir, "feishu-chat-history.json");
  const prev = process.env.DOT_FEISHU_HISTORY_FILE;
  process.env.DOT_FEISHU_HISTORY_FILE = historyPath;
  try {
    const ev = eventOf({ content: { text: "  今天有什么安排  " } });
    const { entryCalls, sends } = await processWith(
      async () => ({ status: 200, body: { ok: true, kind: "answer", text: "今天 10 点开会。" } }),
      ev,
    );
    assert.equal(entryCalls.length, 1, "一条消息只调一次统一消息入口");
    assert.deepEqual(entryCalls[0], {
      channel: "feishu",
      session_id: "oc_chat",
      user_id: "ou_user",
      message_id: "om_1",
      text: "今天有什么安排",
    });
    assert.deepEqual(sends, ["今天 10 点开会。"], "只发返回的一条 text");
    assert.equal(existsSync(historyPath), false, "不再写 feishu-chat-history.json");
  } finally {
    if (prev === undefined) delete process.env.DOT_FEISHU_HISTORY_FILE;
    else process.env.DOT_FEISHU_HISTORY_FILE = prev;
  }
});

test("适配器：设置/状态命令原样进统一消息入口，入口不自己判断", async () => {
  for (const text of ["触发器", "自动同意调到 2", "现在有哪些还没做完", "取消 #a1b2c3d4"]) {
    const ev = eventOf({ content: { text } });
    const { entryCalls, sends } = await processWith(
      async () => ({ status: 200, body: { ok: true, kind: "command", text: "大脑返回的文案" } }),
      ev,
    );
    assert.equal(entryCalls.length, 1, `只调一次入口：${text}`);
    assert.equal(entryCalls[0].text, text);
    assert.deepEqual(sends, ["大脑返回的文案"], `只发一条：${text}`);
  }
});

test("适配器：入口不可达/失败/空 text 只发一条提示，不抛、不发第二条", async () => {
  const cases = [
    async () => {
      throw new Error("connect ECONNREFUSED");
    },
    async () => ({ status: 503, body: { ok: false, error: "gateway_unreachable", message: "内部错误" } }),
    async () => ({ status: 200, body: { ok: true, kind: "answer", text: "  " } }),
    async () => ({ status: 400, body: { ok: false, error: "bad_text", text: "" } }),
  ];
  for (const entry of cases) {
    const { entryCalls, sends } = await processWith(entry, eventOf());
    assert.equal(entryCalls.length, 1);
    assert.equal(sends.length, 1, "失败只发一条提示");
    assert.ok(sends[0].length > 0);
    assert.equal(sends[0].includes("ECONNREFUSED"), false, "不把内部错误抛给用户");
  }
});

test("适配器：入口要求静默时一个字都不发（任务已受理，结果由出口另发）", async () => {
  const { entryCalls, sends } = await processWith(
    async () => ({ status: 200, body: { ok: true, kind: "task", text: "", silent: true, task_id: "t1" } }),
    eventOf(),
  );
  assert.equal(entryCalls.length, 1);
  assert.deepEqual(sends, [], "静默时不能补「大脑暂时没接上」的兜底文案");
});

test("适配器：图片/文件消息仍单条回执，附件信息随请求带出", async () => {
  const image = eventOf({ messageType: "image", content: { image_key: "img_key_1" } });
  const gotImage = await processWith(
    async () => ({ status: 200, body: { ok: true, kind: "answer", text: "收到图片。" } }),
    image,
  );
  assert.equal(gotImage.entryCalls.length, 1);
  assert.equal(gotImage.entryCalls[0].text, "[图片]");
  assert.deepEqual(gotImage.entryCalls[0].attachments, [{ type: "image", image_key: "img_key_1" }]);
  assert.deepEqual(gotImage.sends, ["收到图片。"]);

  const file = eventOf({
    messageType: "file",
    content: { file_key: "file_key_1", file_name: "周报.pdf" },
  });
  const gotFile = await processWith(
    async () => ({ status: 200, body: { ok: true, kind: "answer", text: "收到文件。" } }),
    file,
  );
  assert.equal(gotFile.entryCalls.length, 1);
  assert.equal(gotFile.entryCalls[0].text, "[文件] 周报.pdf");
  assert.deepEqual(gotFile.entryCalls[0].attachments, [
    { type: "file", file_key: "file_key_1", file_name: "周报.pdf" },
  ]);
  assert.deepEqual(gotFile.sends, ["收到文件。"]);
});

test("适配器：卡片点击回传仍落账并换成结果卡", async () => {
  const calls = [];
  const updated = [];
  const handler = createCardActionHandler({
    bridgeBase: "http://127.0.0.1:8799",
    readToken: () => "tok",
    updateCard: async (messageId, card) => {
      updated.push({ messageId, card });
    },
    fetchImpl: async (url, init) => {
      calls.push({ url, body: JSON.parse(String(init?.body ?? "{}")) });
      return new Response(JSON.stringify({ ok: true, decision: "agree" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
    log: () => {},
  });
  const out = await handler({
    context: { open_message_id: "om_card" },
    action: { value: { approvalId: "apv_1", decision: "agree" } },
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "http://127.0.0.1:8799/api/approvals/answer");
  assert.deepEqual(calls[0].body, { id: "apv_1", answer: "agree" });
  assert.equal(updated.length, 1);
  assert.equal(updated[0].messageId, "om_card");
  assert.equal(updated[0].card.header.title.content, "已同意 ✓");
  assert.deepEqual(out.card.data, updated[0].card, "返回给飞书的落定卡与刷新的卡一致");
});

test("入口源码不再有分流/直答/建任务/设置命令/历史写入", () => {
  const ws = readFileSync(new URL("./feishu-ws.mjs", import.meta.url), "utf8");
  const pipeline = readFileSync(new URL("./feishu-message-pipeline.mjs", import.meta.url), "utf8");
  for (const forbidden of [
    "directAnswer",
    "createTask",
    "createChatHistoryStore",
    "handleSettingsCommand",
    "parseFeishuCommand",
    "parseProfileCommand",
    "classifyFeishuText",
    "dispatchFeishuText",
    "replyStatus",
    "feishu-chat-history",
    "/bridge/reply",
    "/bridge/tasks",
  ]) {
    assert.equal(ws.includes(forbidden), false, `feishu-ws.mjs 不应再有 ${forbidden}`);
    assert.equal(pipeline.includes(forbidden), false, `feishu-message-pipeline.mjs 不应再有 ${forbidden}`);
  }
  assert.ok(ws.includes('bridgeRequest("messages"'), "飞书入口只调统一消息入口 messages");
  assert.ok(pipeline.includes("/dot/bridge/v2"), "默认走 v2 端点");
  assert.equal(pipeline.includes("/dot/bridge/v1"), false, "链上不再有 v1 路径");
});

test("桥客户端：默认 v2 请求统一消息入口，URL 是网关 /dot/bridge/v2/messages，带两层 token", async () => {
  const calls = [];
  const request = createBridgeRequester({
    env: {},
    homeDir: "/fake/home",
    readToken: () => "bridge-tok",
    readGatewayToken: () => "gw-tok",
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });
  const out = await request("messages", { method: "POST", body: { text: "hi" } });
  assert.equal(out.status, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "http://127.0.0.1:18789/dot/bridge/v2/messages");
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.headers.Authorization, "Bearer gw-tok");
  assert.equal(calls[0].init.headers["x-dot-bridge-token"], "bridge-tok");
  assert.deepEqual(JSON.parse(calls[0].init.body), { text: "hi" });
});

test("桥客户端：DOT_BRIDGE_API=v1 回退旧路径 /bridge/messages，不读网关 token", async () => {
  const calls = [];
  const request = createBridgeRequester({
    env: { DOT_BRIDGE_API: "v1" },
    homeDir: "/fake/home",
    readToken: () => "bridge-tok",
    readGatewayToken: () => {
      throw new Error("v1 不该读网关 token");
    },
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });
  await request("messages", { method: "POST", body: { text: "hi" } });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "http://127.0.0.1:8799/bridge/messages");
  assert.equal(calls[0].init.headers.Authorization, undefined);
  assert.equal(calls[0].init.headers["x-dot-bridge-token"], "bridge-tok");
  assert.equal(resolveBridgeApi({ DOT_BRIDGE_API: "v1" }), "v1");
  assert.equal(resolveBridgeApi({}), "v2");
  assert.deepEqual(bridgeEndpoint("messages", { DOT_BRIDGE_API: "v1" }), {
    base: "http://127.0.0.1:8799",
    path: "/bridge/messages",
  });
});
