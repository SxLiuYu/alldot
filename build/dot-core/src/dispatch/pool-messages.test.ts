/**
 * createPoolModelComplete 的请求序列化：2026-12-16 起 Agent2API 对未识别客户端（UA=node）
 * 加了透传 system 的提示词规则（charlie-other-passthrough），charlie 按原角色发送 system；
 * 规则被删或 Agent2API 改回全局 custom 时需要改回「system 并进第一条 user」。
 */

import test from "node:test";
import assert from "node:assert/strict";

import { createPoolModelComplete, type WorkerMessage } from "./local-worker.ts";

interface SeenBody {
  messages: Array<{ role: string; content: string; tool_call_id?: string; tool_calls?: unknown[] }>;
}

async function captureBody(messages: WorkerMessage[]): Promise<SeenBody> {
  const realFetch = globalThis.fetch;
  let seen: SeenBody | null = null;
  try {
    globalThis.fetch = (async (_url: unknown, init?: { body?: string }) => {
      seen = JSON.parse(String(init?.body ?? "{}")) as SeenBody;
      return new Response(JSON.stringify({ choices: [{ message: { content: "好" } }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
    const complete = createPoolModelComplete(undefined, "test-model", () => ({
      baseUrl: "http://127.0.0.1:9/v1",
      apiKey: "test-key",
    }));
    await complete({ messages, tools: [] });
    assert.ok(seen !== null, "fetch 应该被调用");
    return seen;
  } finally {
    globalThis.fetch = realFetch;
  }
}

test("system 按 system 角色原样发出，user 消息内容不变", async () => {
  const body = await captureBody([
    { role: "system", content: "你是 Dot，不要报功能清单。" },
    { role: "user", content: "你是谁？" },
  ]);
  assert.deepEqual(
    body.messages.map((m) => m.role),
    ["system", "user"],
  );
  assert.equal(body.messages[0]?.content, "你是 Dot，不要报功能清单。");
  assert.equal(body.messages[1]?.content, "你是谁？");
});

test("工具轮消息保留 system/assistant/tool 角色和 tool_call_id", async () => {
  const body = await captureBody([
    { role: "system", content: "系统规则" },
    { role: "user", content: "查日程" },
    {
      role: "assistant",
      content: "",
      tool_calls: [{ id: "c1", type: "function", function: { name: "query_schedule", arguments: "{}" } }],
    },
    { role: "tool", tool_call_id: "c1", content: "没有日程" },
  ]);
  assert.deepEqual(
    body.messages.map((m) => m.role),
    ["system", "user", "assistant", "tool"],
  );
  assert.equal(body.messages[0]?.content, "系统规则");
  assert.equal(body.messages[1]?.content, "查日程");
  assert.equal(body.messages[3]?.tool_call_id, "c1");
});

test("多条 system 按原顺序保留", async () => {
  const body = await captureBody([
    { role: "system", content: "规则一" },
    { role: "system", content: "规则二" },
    { role: "user", content: "你好" },
  ]);
  assert.deepEqual(
    body.messages.map((m) => m.role),
    ["system", "system", "user"],
  );
  assert.equal(body.messages[0]?.content, "规则一");
  assert.equal(body.messages[1]?.content, "规则二");
});

test("没有 system 时原样发送；只有 system 时补一条 user；空 system 不发", async () => {
  const plain = await captureBody([{ role: "user", content: "你好" }]);
  assert.deepEqual(plain.messages, [{ role: "user", content: "你好" }]);

  const systemOnly = await captureBody([{ role: "system", content: "只有规则" }]);
  assert.deepEqual(systemOnly.messages, [{ role: "user", content: "只有规则" }]);

  const emptySystem = await captureBody([
    { role: "system", content: "   " },
    { role: "user", content: "你好" },
  ]);
  assert.deepEqual(emptySystem.messages, [{ role: "user", content: "你好" }]);
});


test("createPoolModelComplete：model 走构造参数，per-call maxTokens 覆盖构造上限", async () => {
  const realFetch = globalThis.fetch;
  const seen: Array<{ model?: string; max_tokens?: number }> = [];
  try {
    globalThis.fetch = (async (_url: unknown, init?: { body?: string }) => {
      seen.push(JSON.parse(String(init?.body ?? "{}")) as { model?: string; max_tokens?: number });
      return new Response(JSON.stringify({ choices: [{ message: { content: "好" } }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
    const complete = createPoolModelComplete(
      undefined,
      "agnes-2.5-flash",
      () => ({ baseUrl: "http://127.0.0.1:9/v1", apiKey: "test-key" }),
      { maxTokens: 2000 },
    );
    await complete({ messages: [{ role: "user", content: "你好" }], tools: [] });
    await complete({ messages: [{ role: "user", content: "你好" }], tools: [], maxTokens: 512 });
    assert.equal(seen[0]?.model, "agnes-2.5-flash");
    assert.equal(seen[0]?.max_tokens, 2000);
    assert.equal(seen[1]?.model, "agnes-2.5-flash");
    assert.equal(seen[1]?.max_tokens, 512);
  } finally {
    globalThis.fetch = realFetch;
  }
});
