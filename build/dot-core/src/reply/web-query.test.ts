/**
 * src/reply/web-query.test.ts —— 直答联网只读工具 query_web 的契约回归。
 *
 * 钉住：只读动作白名单、搜索返回标题+摘要且截断、fetch 只允许公网 http/https、
 * 失败统一折成「联网查询失败：」（匹配 isToolFailureText），不抛。
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
  WEB_QUERY_TOOL_NAME,
  WEB_READONLY_ACTIONS,
  createWebQueryToolRunner,
} from "./web-query.ts";

const BING_HTML =
  '<ol id="b_results"><li class="b_algo"><h2><a href="https://example.com/a">北京今天天气</a></h2>' +
  "<p>北京今天晴，最高 5 度。</p></li>" +
  '<li class="b_algo"><h2><a href="https://example.com/b">天气预报</a></h2><p>未来三天晴。</p></li></ol>';

function stubFetch(body: string, status = 200): { calls: Array<{ url: string; init?: RequestInit }>; impl: typeof fetch } {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const impl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    calls.push({ url: String(input), ...(init === undefined ? {} : { init }) });
    return new Response(body, { status, headers: { "content-type": "text/html; charset=utf-8" } });
  };
  return { calls, impl: impl as typeof fetch };
}

test("query_web：只读搜索返回标题+摘要并按上限截断；工具名与动作白名单固定", async () => {
  const s = stubFetch(BING_HTML);
  const runner = createWebQueryToolRunner({ fetchImpl: s.impl, maxOutputChars: 120 });
  assert.deepEqual(WEB_READONLY_ACTIONS, ["search", "fetch"]);
  const tools = runner.tools as Array<{ function: { name: string } }>;
  assert.equal(tools[0]?.function.name, WEB_QUERY_TOOL_NAME);
  assert.equal(tools.length, 1);
  const out = await runner.run("query_web", JSON.stringify({ action: "search", query: "北京天气" }));
  assert.ok(out.includes("北京今天天气"), out);
  assert.ok(out.length <= 120, `输出应截断：${out.length}`);
  assert.equal(s.calls[0]?.init?.method, "GET", "只发 GET");
  assert.ok(s.calls[0]?.url.includes("bing.com/search"));
});

test("query_web：fetch 只允许公网 http/https，内网/本地/非 http 一律拒且不发请求", async () => {
  const s = stubFetch("<html><body><script>alert(1)</script><p>正文内容</p></body></html>");
  const runner = createWebQueryToolRunner({ fetchImpl: s.impl });
  const ok = await runner.run("query_web", JSON.stringify({ action: "fetch", url: "https://example.com/news" }));
  assert.ok(ok.includes("正文内容"), ok);
  assert.ok(!ok.includes("alert"), "脚本内容不返回");
  for (const url of [
    "http://127.0.0.1:8799/",
    "http://localhost/x",
    "http://192.168.1.10/",
    "http://10.0.0.5/",
    "http://169.254.1.1/",
    "file:///C:/Windows/win.ini",
    "ftp://example.com/a",
  ]) {
    const out = await runner.run("query_web", JSON.stringify({ action: "fetch", url }));
    assert.ok(out.startsWith("联网查询失败："), `应拒 ${url}：${out}`);
  }
  assert.equal(s.calls.length, 1, "被拒的地址不发请求");
});

test("query_web：网络错误/HTTP 失败/写动作/坏参数都折成「联网查询失败：」，不抛", async () => {
  const failing = createWebQueryToolRunner({
    fetchImpl: (async () => {
      throw new Error("boom");
    }) as typeof fetch,
  });
  const err = await failing.run("query_web", JSON.stringify({ action: "search", query: "x" }));
  assert.ok(err.startsWith("联网查询失败："), err);

  const s = stubFetch("err", 500);
  const runner = createWebQueryToolRunner({ fetchImpl: s.impl });
  const http = await runner.run("query_web", JSON.stringify({ action: "search", query: "x" }));
  assert.ok(http.startsWith("联网查询失败："), http);
  const badAction = await runner.run("query_web", JSON.stringify({ action: "post", url: "https://example.com" }));
  assert.ok(badAction.startsWith("联网查询失败："), badAction);
  const badJson = await runner.run("query_web", "not-json");
  assert.ok(badJson.startsWith("联网查询失败："), badJson);
  const wrongName = await runner.run("query_other", "{}");
  assert.ok(wrongName.startsWith("联网查询失败："), wrongName);
});
