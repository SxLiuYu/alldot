/**
 * build/tools/telegram-bridge.test.mjs —— Telegram 渠道适配器纯逻辑的验收。
 *
 * 钉住：update 解析（只认文本消息）、允许名单安全默认（空名单不执行）、
 * 桥 MCP 调用构造（Bearer 桥 token）、结果解析（isError/空文本）、
 * Telegram 4096 字符切分、offset 推进、allowlist 参数解析。
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
  buildMcpCall,
  isChatAllowed,
  mapTelegramUpdate,
  nextOffset,
  parseArgv,
  parseMcpResult,
  splitForTelegram,
  toolForMode,
} from "./telegram-bridge.mjs";

const UPDATE = {
  update_id: 41,
  message: {
    message_id: 7,
    from: { username: "testuser" },
    chat: { id: 12345 },
    text: "把桌面截图按月份整理",
  },
};

test("update 解析：文本消息取 chatId/正文；命令与图片消息返回 null", () => {
  const mapped = mapTelegramUpdate(UPDATE);
  assert.equal(mapped.chatId, "12345");
  assert.equal(mapped.text, "把桌面截图按月份整理");
  assert.equal(mapped.sender, "testuser");
  assert.equal(mapped.isCommand, false);

  assert.equal(mapTelegramUpdate({ update_id: 1, message: { chat: { id: 1 }, text: "/start" } })?.isCommand, true);
  assert.equal(mapTelegramUpdate({ update_id: 1, message: { chat: { id: 1 }, photo: {} } }), null);
  assert.equal(mapTelegramUpdate({ update_id: 1 }), null);
});

test("允许名单：空名单一律不执行（安全默认），非空按 chatId 匹配", () => {
  assert.equal(isChatAllowed("12345", []), false);
  assert.equal(isChatAllowed("12345", ["12345"]), true);
  assert.equal(isChatAllowed("999", ["12345"]), false);
});

test("桥调用构造：tools/call + Bearer 桥 token，mode 决定 brain_task/brain_reply", () => {
  const call = buildMcpCall("brain_task", { intent: "整理桌面" }, { bridgeBase: "http://127.0.0.1:8799/", bridgeToken: "tok" }, "tg-1");
  assert.equal(call.url, "http://127.0.0.1:8799/mcp");
  assert.equal(call.headers.authorization, "Bearer tok");
  const body = JSON.parse(call.body);
  assert.equal(body.method, "tools/call");
  assert.equal(body.params.name, "brain_task");
  assert.deepEqual(body.params.arguments, { intent: "整理桌面" });
  assert.equal(body.id, "tg-1");
  assert.equal(toolForMode("task"), "brain_task");
  assert.equal(toolForMode("reply"), "brain_reply");
});

test("桥结果解析：正常/isError/rpc error/空文本各有明确输出", () => {
  assert.equal(parseMcpResult({ result: { content: [{ type: "text", text: "任务完成" }] } }), "任务完成");
  assert.match(parseMcpResult({ result: { isError: true, content: [{ type: "text", text: "坏了" }] } }), /任务执行失败：坏了/);
  assert.match(parseMcpResult({ error: { code: -32000, message: "盘紧" } }), /桥返回错误 -32000：盘紧/);
  assert.match(parseMcpResult({ result: { content: [] } }), /没有返回文本/);
});

test("Telegram 切分：超长按换行边界切、不产生空块", () => {
  const long = Array.from({ length: 200 }, (_, i) => `第${i}行内容`).join("\n");
  const chunks = splitForTelegram(long, 500);
  assert.ok(chunks.length > 1);
  for (const chunk of chunks) assert.ok(chunk.length <= 500, `chunk 超长：${chunk.length}`);
  assert.equal(chunks.join("\n").replace(/\n+/g, "\n"), long.replace(/\n+/g, "\n"));
  assert.deepEqual(splitForTelegram("短消息"), ["短消息"]);
});

test("offset 推进：取最大 update_id + 1，乱序也安全", () => {
  assert.equal(nextOffset([{ update_id: 5 }, { update_id: 9 }, { update_id: 7 }], 0), 10);
  assert.equal(nextOffset([], 10), 10);
});

test("参数解析：env 兜底、参数优先、mode 归一", () => {
  const parsed = parseArgv(["--mode", "reply", "--chat-allowlist", "111,222"], { TELEGRAM_BOT_TOKEN: "t", TELEGRAM_CHAT_ALLOWLIST: "" });
  assert.equal(parsed.mode, "reply");
  assert.deepEqual(parsed.chatAllowlist, ["111", "222"]);
  assert.equal(parsed.botToken, "t");
  const bare = parseArgv([], {});
  assert.equal(bare.mode, "task");
  assert.equal(bare.bridgeBase, "http://127.0.0.1:8799");
});
