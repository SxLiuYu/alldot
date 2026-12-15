/**
 * createPoolModelComplete 的请求序列化：模型池会丢掉 system 角色消息（2026-12-15 真机实测），
 * 所以 system 内容必须并进第一条 user 消息，否则直答提示词、persona、profile 记忆全部失效。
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

test("system 并进第一条 user 消息，请求里不再有 system 角色", async () => {
  const body = await captureBody([
    { role: "system", content: "你是 Dot，不要报功能清单。" },
    { role: "user", content: "你是谁？" },
  ]);
  assert.equal(body.messages.some((m) => m.role === "system"), false);
  assert.equal(body.messages.length, 1);
  assert.equal(body.messages[0]?.role, "user");
  assert.ok(body.messages[0]?.content.includes("你是 Dot，不要报功能清单。"));
  assert.ok(body.messages[0]?.content.endsWith("你是谁？"));
});

test("工具轮消息保留 assistant/tool 角色，system 只并一次", async () => {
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
    ["user", "assistant", "tool"],
  );
  assert.equal(body.messages[0]?.content, "系统规则\n\n查日程");
  assert.equal(body.messages[2]?.tool_call_id, "c1");
});

test("没有 system 时原样发送；只有 system 时补一条 user", async () => {
  const plain = await captureBody([{ role: "user", content: "你好" }]);
  assert.deepEqual(plain.messages, [{ role: "user", content: "你好" }]);

  const systemOnly = await captureBody([{ role: "system", content: "只有规则" }]);
  assert.deepEqual(systemOnly.messages, [{ role: "user", content: "只有规则" }]);
});
