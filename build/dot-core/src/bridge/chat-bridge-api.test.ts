/**
 * src/bridge/chat-bridge-api.test.ts —— 平板聊天页的桥版本验收。
 *
 * 从 chat.html 切出 dot:bridge-api 标记块，用假 fetch 求值：
 * 默认 v2 路径、?api=v1 回退、写错值仍按 v2、非桥路径不动、POST 请求体原样透传。
 */

import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const BEGIN = "/* dot:bridge-api (begin) */";
const END = "/* dot:bridge-api (end) */";
const html = readFileSync(fileURLToPath(new URL("./chat.html", import.meta.url)), "utf8");
const start = html.indexOf(BEGIN);
const end = html.indexOf(END);
assert.ok(start >= 0 && end > start, "chat.html 里要有 dot:bridge-api 标记块");
const block = html.slice(start + BEGIN.length, end);

interface BridgeApi {
  bridgeApi(search?: string): string;
  bridgePath(path: string, search?: string): string;
  bridgeFetch(path: string, opts?: Record<string, unknown>): Promise<unknown>;
}

function load(search: string, base = "") {
  const calls: Array<{ url: string; opts: Record<string, any> }> = [];
  const fakeFetch = (url: string, opts: Record<string, any>) => {
    calls.push({ url, opts });
    return Promise.resolve({ ok: true, json: async () => ({ ok: true }) });
  };
  const api = new Function(
    "BASE",
    "bridgeToken",
    "location",
    "fetch",
    `${block}\nreturn { bridgeApi, bridgePath, bridgeFetch };`,
  )(base, "tok", { search }, fakeFetch) as BridgeApi;
  return { api, calls };
}

test("桥版本：默认 v2，只有显式 ?api=v1 回退，写错按 v2", () => {
  assert.equal(load("").api.bridgeApi(), "v2");
  assert.equal(load("?api=v2").api.bridgeApi(), "v2");
  assert.equal(load("?api=v1").api.bridgeApi(), "v1");
  assert.equal(load("?api=V1").api.bridgeApi(), "v2");
  assert.equal(load("?api=typo").api.bridgeApi(), "v2");
});

test("bridgePath：调用点只写 v2，?api=v1 去版本段，非桥路径和查询串保持原样", () => {
  const { api } = load("");
  assert.equal(api.bridgePath("/bridge/v2/settings"), "/bridge/v2/settings");
  assert.equal(api.bridgePath("/bridge/v2/memory/abc"), "/bridge/v2/memory/abc");
  assert.equal(api.bridgePath("/bridge/v2/cost/summary?days=7"), "/bridge/v2/cost/summary?days=7");
  assert.equal(api.bridgePath("/api/token/rotate"), "/api/token/rotate");
  assert.equal(api.bridgePath("/mcp"), "/mcp");
  const v1 = load("?api=v1").api;
  assert.equal(v1.bridgePath("/bridge/v2/settings"), "/bridge/settings");
  assert.equal(v1.bridgePath("/bridge/v2/cost/summary?days=7"), "/bridge/cost/summary?days=7");
});

test("假 fetch：默认打 v2 路径，v1 参数打老路径，请求体原样透传", async () => {
  const v2 = load("", "/dot");
  const body = JSON.stringify({ auto_approve_max_tier: 1 });
  await v2.api.bridgeFetch("/bridge/v2/settings", { method: "POST", body });
  assert.equal(v2.calls.length, 1);
  assert.equal(v2.calls[0]!.url, "/dot/bridge/v2/settings");
  assert.equal(v2.calls[0]!.opts.method, "POST");
  assert.equal(v2.calls[0]!.opts.body, body);
  assert.equal(v2.calls[0]!.opts.headers["x-dot-bridge-token"], "tok");

  const v1 = load("?api=v1", "/dot");
  await v1.api.bridgeFetch("/bridge/v2/settings", { method: "POST", body });
  assert.equal(v1.calls[0]!.url, "/dot/bridge/settings");
  assert.equal(v1.calls[0]!.opts.body, body);
});
