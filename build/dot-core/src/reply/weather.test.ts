/**
 * src/reply/weather.test.ts —— 直答天气只读工具 query_weather 的契约回归。
 *
 * 钉住：工具名/参数（city 必填、days 1–3）、正常摘要 ≤300 字、城市解析失败、
 * 网络/HTTP/超时/坏参数一律折成「天气查询失败：」（匹配 isToolFailureText），run 永不抛。
 */

import test from "node:test";
import assert from "node:assert/strict";

import { isToolFailureText } from "./index.ts";
import {
  WEATHER_QUERY_TOOL_NAME,
  WEATHER_READONLY_ACTIONS,
  createWeatherQueryToolRunner,
} from "./weather.ts";

const WTTR_JSON = JSON.stringify({
  current_condition: [
    {
      temp_C: "-3",
      FeelsLikeC: "-7",
      humidity: "61",
      winddir16Point: "SSW",
      windspeedKmph: "4",
      weatherCode: "149",
      observation_time: "08:13 AM",
      lang_zh: [{ value: "Smoky haze" }],
      weatherDesc: [{ value: "Smoky haze" }],
    },
  ],
  weather: [
    {
      date: "2026-12-20",
      maxtempC: "-1",
      mintempC: "-9",
      hourly: [{ time: "1200", weatherCode: "113", weatherDesc: [{ value: "Clear" }] }],
    },
    {
      date: "2026-12-21",
      maxtempC: "2",
      mintempC: "-6",
      hourly: [{ time: "1200", weatherCode: "296", weatherDesc: [{ value: "Light rain" }] }],
    },
    {
      date: "2026-12-22",
      maxtempC: "3",
      mintempC: "-4",
      hourly: [{ time: "1200", weatherCode: "116", weatherDesc: [{ value: "Partly cloudy" }] }],
    },
    {
      date: "2026-12-23",
      maxtempC: "5",
      mintempC: "-2",
      hourly: [{ time: "1200", weatherCode: "113", weatherDesc: [{ value: "Clear" }] }],
    },
  ],
});

function stubFetch(
  body: string,
  status = 200,
): { calls: Array<{ url: string; init?: RequestInit }>; impl: typeof fetch } {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const impl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    calls.push({ url: String(input), ...(init === undefined ? {} : { init }) });
    return new Response(body, { status, headers: { "content-type": "application/json; charset=utf-8" } });
  };
  return { calls, impl: impl as typeof fetch };
}

test("query_weather：工具定义（city 必填、days 可选）、只读动作固定、正常摘要 ≤300 字", async () => {
  const s = stubFetch(WTTR_JSON);
  const runner = createWeatherQueryToolRunner({ fetchImpl: s.impl });
  assert.deepEqual(WEATHER_READONLY_ACTIONS, ["current"]);
  const tools = runner.tools as Array<{
    function: { name: string; description: string; parameters: { required?: string[]; properties: Record<string, unknown> } };
  }>;
  assert.equal(tools.length, 1);
  assert.equal(tools[0]?.function.name, WEATHER_QUERY_TOOL_NAME);
  assert.deepEqual(tools[0]?.function.parameters.required, ["city"]);
  assert.ok(tools[0]?.function.description.includes("只读"));
  assert.ok(tools[0]?.function.description.includes("查不到"));

  const out = await runner.run("query_weather", JSON.stringify({ city: "北京" }));
  assert.ok(out.includes("北京"), out);
  assert.ok(out.includes("-3度"), out);
  assert.ok(out.includes("-7度"), out);
  assert.ok(out.includes("烟霾"), `英文天气要翻成中文：${out}`);
  assert.ok(out.includes("湿度61%"), out);
  assert.ok(out.includes("南偏西风"), out);
  assert.ok(out.length <= 300, `输出要 ≤300 字：${out.length}`);
  assert.equal(isToolFailureText(out), false, "正常结果不能判成失败");
  assert.equal(s.calls.length, 1);
  assert.equal(s.calls[0]?.init?.method, "GET", "只发 GET，不发 POST");
  assert.ok(s.calls[0]?.url.includes("wttr.in"), s.calls[0]?.url);
});

test("query_weather：days 1–3 给预报，0/缺省只查当前", async () => {
  const s = stubFetch(WTTR_JSON);
  const runner = createWeatherQueryToolRunner({ fetchImpl: s.impl });
  const noDays = await runner.run("query_weather", JSON.stringify({ city: "北京" }));
  assert.ok(!noDays.includes("今天") && !noDays.includes("明天"), `默认不带预报：${noDays}`);

  const twoDays = await runner.run("query_weather", JSON.stringify({ city: "北京", days: 2 }));
  assert.ok(twoDays.includes("今天"), twoDays);
  assert.ok(twoDays.includes("明天"), twoDays);
  assert.ok(twoDays.includes("小雨"), `预报天气现象也要翻中文：${twoDays}`);
  assert.ok(!twoDays.includes("后天"), `days=2 不带后天：${twoDays}`);
  assert.ok(twoDays.length <= 300, `带预报也要 ≤300 字：${twoDays.length}`);

  const nine = await runner.run("query_weather", JSON.stringify({ city: "北京", days: 9 }));
  assert.ok(nine.includes("后天"), `days 超上限按 3 天截：${nine}`);
  assert.ok(!nine.includes("4天后"), `最多 3 天：${nine}`);
});

test("query_weather：城市解析失败（404/500/空 current）折成「天气查询失败：」，区县名会去后缀重试", async () => {
  const s404 = stubFetch("location not found", 404);
  const r404 = createWeatherQueryToolRunner({ fetchImpl: s404.impl });
  const fail = await r404.run("query_weather", JSON.stringify({ city: "不存在城" }));
  assert.ok(fail.startsWith("天气查询失败："), fail);
  assert.ok(fail.includes("没查到这个城市"), fail);
  assert.equal(isToolFailureText(fail), true, `要匹配 isToolFailureText：${fail}`);

  const s500 = stubFetch("location not found: location not found", 500);
  const r500 = createWeatherQueryToolRunner({ fetchImpl: s500.impl });
  const fail500 = await r500.run("query_weather", JSON.stringify({ city: "北京" }));
  assert.ok(fail500.startsWith("天气查询失败："), fail500);

  const sEmpty = stubFetch(JSON.stringify({ current_condition: [] }));
  const rEmpty = createWeatherQueryToolRunner({ fetchImpl: sEmpty.impl });
  const failEmpty = await rEmpty.run("query_weather", JSON.stringify({ city: "北京" }));
  assert.ok(failEmpty.startsWith("天气查询失败："), failEmpty);

  // 区县名：第一次 404，去掉「区」后重试成功。
  let n = 0;
  const retryImpl = (async (): Promise<Response> => {
    n += 1;
    if (n === 1) return new Response("location not found", { status: 404 });
    return new Response(WTTR_JSON, { status: 200 });
  }) as typeof fetch;
  const rRetry = createWeatherQueryToolRunner({ fetchImpl: retryImpl });
  const ok = await rRetry.run("query_weather", JSON.stringify({ city: "朝阳区" }));
  assert.ok(ok.includes("朝阳"), `去后缀重试后应成功：${ok}`);
  assert.equal(n, 2, "第一次失败、去后缀重试一次");
});

test("query_weather：网络错误/HTTP 失败/超时/坏参数/写工具都折成「天气查询失败：」，不抛", async () => {
  const failing = createWeatherQueryToolRunner({
    fetchImpl: (async () => {
      throw new Error("connect ECONNREFUSED");
    }) as typeof fetch,
  });
  const err = await failing.run("query_weather", JSON.stringify({ city: "北京" }));
  assert.ok(err.startsWith("天气查询失败："), err);
  assert.ok(err.includes("ECONNREFUSED"), err);
  assert.equal(isToolFailureText(err), true);

  // 超时：fetch 在 signal 中止时抛 TimeoutError，要折成失败文本。
  const hanging = createWeatherQueryToolRunner({
    timeoutMs: 20,
    fetchImpl: ((_input: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason ?? new Error("aborted")));
      })) as typeof fetch,
  });
  const timeout = await hanging.run("query_weather", JSON.stringify({ city: "北京" }));
  assert.ok(timeout.startsWith("天气查询失败："), timeout);

  const s = stubFetch("boom", 503);
  const http = createWeatherQueryToolRunner({ fetchImpl: s.impl });
  const httpFail = await http.run("query_weather", JSON.stringify({ city: "北京" }));
  assert.ok(httpFail.startsWith("天气查询失败："), httpFail);
  assert.ok(httpFail.includes("HTTP 503"), httpFail);

  const sNotJson = stubFetch("<html>not json</html>");
  const notJson = createWeatherQueryToolRunner({ fetchImpl: sNotJson.impl });
  const badBody = await notJson.run("query_weather", JSON.stringify({ city: "北京" }));
  assert.ok(badBody.startsWith("天气查询失败："), badBody);

  const runner = createWeatherQueryToolRunner({ fetchImpl: stubFetch(WTTR_JSON).impl });
  for (const args of ["", "{}", JSON.stringify({ city: "" }), JSON.stringify({ city: "北京<script>" }), "not-json"]) {
    const out = await runner.run("query_weather", args);
    assert.ok(out.startsWith("天气查询失败："), `${args} 应失败：${out}`);
  }
  const wrongTool = await runner.run("query_web", JSON.stringify({ city: "北京" }));
  assert.ok(wrongTool.startsWith("天气查询失败："), wrongTool);
});
