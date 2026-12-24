// market-digest.test.mjs —— 行情脚本走桥 v2 事件端点的验收。
// 假 fetch 断言 notice 事件的 URL / 请求体 / 两层 token；缺 chatId 时清晰报错、不硬编码。

import test from "node:test";
import assert from "node:assert/strict";

import { readNotifyChatId, sendViaBridge } from "./market-digest.mjs";

function fakeReadFile(config = {}) {
  return (path, encoding) => {
    const p = String(path).replace(/\\/g, "/");
    if (p.endsWith("/.allbot/dot/config.json")) {
      return JSON.stringify({ notify: { feishu_app_chat_id: config.chatId ?? "oc_test_chat" } });
    }
    if (p.endsWith("/.allbot/allbot.json")) {
      return JSON.stringify({ gateway: { auth: { token: "gw-tok" } } });
    }
    if (p.endsWith("/.allbot/dot/bridge-token")) return "bridge-tok\n";
    throw new Error(`没准备这个文件：${p}`);
  };
}

test("行情脚本：提交 notice 事件到 v2 事件端点，请求体只含 kind/chatId/text", async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return new Response(JSON.stringify({ accepted: true }), {
      status: 202,
      headers: { "content-type": "application/json" },
    });
  };
  const text = "【Charlie 行情】A股快照 10:30\n上证 3000.00 +0.50%";
  const chatId = await sendViaBridge(text, {
    homeDir: "/fake/home",
    readFile: fakeReadFile({ chatId: "oc_real_chat" }),
    fetchImpl,
    env: {},
  });
  assert.equal(chatId, "oc_real_chat");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "http://127.0.0.1:18789/dot/bridge/v2/outbox/events");
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.headers.Authorization, "Bearer gw-tok");
  assert.equal(calls[0].init.headers["x-dot-bridge-token"], "bridge-tok");
  assert.deepEqual(JSON.parse(calls[0].init.body), {
    kind: "notice",
    chatId: "oc_real_chat",
    text,
  });
});

test("行情脚本：chatId 读不到时报清晰错误，发送失败不静默", async () => {
  const readFile = fakeReadFile({ chatId: "" });
  assert.equal(readNotifyChatId({ homeDir: "/fake/home", readFile }), "");
  await assert.rejects(
    () => sendViaBridge("正文", { homeDir: "/fake/home", readFile, fetchImpl: async () => { throw new Error("不该发"); } }),
    /notify\.feishu_app_chat_id/,
  );

  const fetchFail = async () => ({ status: 400, json: async () => ({ ok: false, error: "bad_event" }) });
  await assert.rejects(
    () => sendViaBridge("正文", {
      homeDir: "/fake/home",
      readFile: fakeReadFile(),
      fetchImpl: fetchFail,
      env: {},
    }),
    /出口事件提交失败.*HTTP 400/,
  );
});
