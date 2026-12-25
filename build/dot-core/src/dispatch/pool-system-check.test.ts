import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  checkPoolSystemAtStartup,
  checkPoolSystemConfig,
  evaluatePoolSystemConfig,
  liveProbePoolSystem,
  promptRulesUrl,
} from "./pool-system-check.ts";

const goodRule = {
  id: "charlie-other-passthrough",
  name: "charlie（未识别客户端）透传 system",
  enabled: true,
  logic: "all",
  conditions: [{ id: "c-client-other", field: "client", op: "is", values: ["other"] }],
  mode: "passthrough",
  file: "",
  text: "",
};
const goodPayload = {
  config: { rules: [goodRule], fallback: { mode: "custom", file: "", text: "" } },
  degradeActive: false,
};

test("evaluatePoolSystemConfig：当前配置判定通过（也接受 {data:...} 包装）", () => {
  const a = evaluatePoolSystemConfig(goodPayload);
  assert.equal(a.ok, true);
  assert.equal(a.ruleId, "charlie-other-passthrough");
  assert.equal(a.fallbackMode, "custom");
  assert.equal(a.degradeActive, false);
  assert.deepEqual(a.problems, []);
  assert.equal(evaluatePoolSystemConfig({ data: goodPayload }).ok, true);
});

test("evaluatePoolSystemConfig：规则缺失/停用/模式不对/有额外条件都不算透传", () => {
  const empty = evaluatePoolSystemConfig({ config: { rules: [], fallback: { mode: "custom" } }, degradeActive: false });
  assert.equal(empty.ok, false);
  assert.ok(empty.problems.some((p) => p.includes("config.rules")));

  const disabled = evaluatePoolSystemConfig({
    config: { rules: [{ ...goodRule, enabled: false }], fallback: { mode: "custom" } },
  });
  assert.equal(disabled.ok, false);
  assert.ok(disabled.problems.some((p) => p.includes("client is other")));

  const customMode = evaluatePoolSystemConfig({
    config: { rules: [{ ...goodRule, mode: "custom" }], fallback: { mode: "custom" } },
  });
  assert.equal(customMode.ok, false);

  const extraCondition = evaluatePoolSystemConfig({
    config: {
      rules: [
        {
          ...goodRule,
          logic: "all",
          conditions: [
            { id: "c1", field: "client", op: "is", values: ["other"] },
            { id: "c2", field: "model", op: "is", values: ["deepseek-v4.1-flash"] },
          ],
        },
      ],
      fallback: { mode: "custom" },
    },
  });
  assert.equal(extraCondition.ok, false, "多了 model 条件就不是所有 charlie 请求都匹配");

  const anyLogic = evaluatePoolSystemConfig({
    config: {
      rules: [
        {
          ...goodRule,
          logic: "any",
          conditions: [
            { id: "c1", field: "client", op: "is", values: ["other"] },
            { id: "c2", field: "model", op: "is", values: ["deepseek-v4.1-flash"] },
          ],
        },
      ],
      fallback: { mode: "custom" },
    },
  });
  assert.equal(anyLogic.ok, true, "any 下 client is other 已经覆盖全部未识别客户端");
});

test("evaluatePoolSystemConfig：排在前面的规则会先命中 other，能盖掉后面的透传规则", () => {
  const shadowCustom = {
    id: "earlier-custom",
    name: "先匹配未识别客户端的自定义规则",
    enabled: true,
    logic: "all",
    conditions: [{ id: "c1", field: "client", op: "is", values: ["other"] }],
    mode: "custom",
    file: "",
    text: "x",
  };
  const shadowed = evaluatePoolSystemConfig({
    config: { rules: [shadowCustom, goodRule], fallback: { mode: "custom" } },
    degradeActive: false,
  });
  assert.equal(shadowed.ok, false);
  assert.ok(shadowed.problems.some((p) => p.includes("earlier-custom") && p.includes("先命中")));

  const providerCustom = {
    ...shadowCustom,
    id: "provider-custom",
    conditions: [{ id: "c1", field: "provider", op: "is", values: ["workbuddy"] }],
  };
  const providerShadowed = evaluatePoolSystemConfig({
    config: { rules: [providerCustom, goodRule], fallback: { mode: "custom" } },
    degradeActive: false,
  });
  assert.equal(providerShadowed.ok, false, "前面按 provider 命中的 custom 规则会盖掉走该家的 charlie 请求");

  const zcodeCustom = {
    ...shadowCustom,
    id: "zcode-custom",
    conditions: [{ id: "c1", field: "client", op: "is", values: ["zcode"] }],
  };
  const zcodeNoShadow = evaluatePoolSystemConfig({
    config: { rules: [zcodeCustom, goodRule], fallback: { mode: "custom" } },
    degradeActive: false,
  });
  assert.equal(zcodeNoShadow.ok, true, "只匹配 zcode 的规则不会命中 other");

  const disabledShadow = { ...shadowCustom, id: "disabled-custom", enabled: false };
  assert.equal(
    evaluatePoolSystemConfig({
      config: { rules: [disabledShadow, goodRule], fallback: { mode: "custom" } },
      degradeActive: false,
    }).ok,
    true,
  );

  const earlierPassthrough = {
    ...shadowCustom,
    id: "provider-passthrough",
    mode: "passthrough",
    conditions: [{ id: "c1", field: "provider", op: "is", values: ["workbuddy"] }],
  };
  assert.equal(
    evaluatePoolSystemConfig({
      config: { rules: [earlierPassthrough, goodRule], fallback: { mode: "custom" } },
      degradeActive: false,
    }).ok,
    true,
    "前面的 passthrough 规则也是透传，无害",
  );
});

test("evaluatePoolSystemConfig：Agent2API 报规则配置解析错（configError）也算不通过", () => {
  const broken = evaluatePoolSystemConfig({
    config: { rules: [goodRule], fallback: { mode: "custom" } },
    degradeActive: false,
    configError: "提示词规则格式不正确：bad json",
  });
  assert.equal(broken.ok, false);
  assert.ok(broken.problems.some((p) => p.includes("configError") || p.includes("配置有错")));
});

test("evaluatePoolSystemConfig：兜底不是 custom 或降级期开着都报问题", () => {
  const fallback = evaluatePoolSystemConfig({
    config: { rules: [goodRule], fallback: { mode: "passthrough" } },
    degradeActive: false,
  });
  assert.equal(fallback.ok, false);
  assert.ok(fallback.problems.some((p) => p.includes("兜底")));

  const degraded = evaluatePoolSystemConfig({
    config: { rules: [goodRule], fallback: { mode: "custom" } },
    degradeActive: true,
  });
  assert.equal(degraded.ok, false);
  assert.ok(degraded.problems.some((p) => p.includes("降级")));
});

test("promptRulesUrl：从 /v1 或根地址都能推出管理接口", () => {
  assert.equal(promptRulesUrl("http://127.0.0.1:3065/v1"), "http://127.0.0.1:3065/api/prompt/rules");
  assert.equal(promptRulesUrl("http://127.0.0.1:3065/v1/"), "http://127.0.0.1:3065/api/prompt/rules");
  assert.equal(promptRulesUrl("http://127.0.0.1:3065"), "http://127.0.0.1:3065/api/prompt/rules");
  assert.equal(promptRulesUrl("http://127.0.0.1:3065/x/v1?foo=1#bar"), "http://127.0.0.1:3065/x/api/prompt/rules");
});

test("checkPoolSystemConfig：带 Bearer key 查规则接口，区分 HTTP 错与连不上", async () => {
  const seen: Array<{ url: string; auth: string | null }> = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    seen.push({ url: String(url), auth: headers.get("authorization") });
    return new Response(JSON.stringify({ data: goodPayload }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  const ok = await checkPoolSystemConfig({ baseUrl: "http://127.0.0.1:9/v1", apiKey: "k", fetchImpl });
  assert.equal(ok.ok, true);
  assert.equal(seen[0]?.url, "http://127.0.0.1:9/api/prompt/rules");
  assert.equal(seen[0]?.auth, "Bearer k");

  const http500 = await checkPoolSystemConfig({
    baseUrl: "http://127.0.0.1:9/v1",
    apiKey: "k",
    fetchImpl: (async () => new Response("boom", { status: 500 })) as typeof fetch,
  });
  assert.equal(http500.ok, false);
  assert.equal(http500.reachable, true);
  assert.ok(http500.problems[0]?.includes("HTTP 500"));

  const unreachable = await checkPoolSystemConfig({
    baseUrl: "http://127.0.0.1:9/v1",
    apiKey: "k",
    fetchImpl: (async () => {
      throw new Error("connect ECONNREFUSED");
    }) as typeof fetch,
  });
  assert.equal(unreachable.ok, false);
  assert.equal(unreachable.reachable, false);
  assert.ok(unreachable.problems[0]?.includes("ECONNREFUSED"));

  const notJson = await checkPoolSystemConfig({
    baseUrl: "http://127.0.0.1:9/v1",
    apiKey: "k",
    fetchImpl: (async () => new Response("<html>not json</html>", { status: 200 })) as typeof fetch,
  });
  assert.equal(notJson.ok, false);
  assert.equal(notJson.reachable, true, "200 但正文不是 JSON 属于规则接口问题，不是连不上");
  assert.ok(notJson.problems[0]?.includes("不是 JSON"));

  // 超时必须覆盖到读完正文：模拟响应头已回、正文一直不来。
  const hangingBody = (async (_url: string | URL | Request, init?: RequestInit) =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          init?.signal?.addEventListener("abort", () => {
            const err = new Error("aborted");
            err.name = "AbortError";
            controller.error(err);
          });
        },
      }),
      { status: 200 },
    )) as typeof fetch;
  const timedOut = await checkPoolSystemConfig({
    baseUrl: "http://127.0.0.1:9/v1",
    apiKey: "k",
    fetchImpl: hangingBody,
    timeoutMs: 30,
  });
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.reachable, false);
  assert.ok(timedOut.problems[0]?.includes("超时"));
});

test("liveProbePoolSystem：system 口令被复述才通过（验证 UA=node 与 system 角色）", async () => {
  let seenBody: { messages?: Array<{ role?: string; content?: string }> } = {};
  let seenUa: string | null = null;
  let seenAuth: string | null = null;
  const echoCodeword = (async (_url: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    seenUa = headers.get("user-agent");
    seenAuth = headers.get("authorization");
    const parsed = JSON.parse(String(init?.body ?? "{}")) as typeof seenBody;
    seenBody = parsed;
    const systemText = parsed.messages?.find((m) => m.role === "system")?.content ?? "";
    const codeword = /系统透传-[0-9A-F]+/.exec(systemText)?.[0] ?? "";
    return new Response(JSON.stringify({ choices: [{ message: { content: codeword } }] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;

  const ok = await liveProbePoolSystem({ baseUrl: "http://127.0.0.1:9/v1", apiKey: "k", fetchImpl: echoCodeword });
  assert.equal(ok.ok, true);
  assert.match(ok.codeword, /^系统透传-[0-9A-F]+$/);
  assert.equal(seenUa, "node");
  assert.equal(seenAuth, "Bearer k");
  assert.equal(seenBody.messages?.[0]?.role, "system");

  const notEchoed = await liveProbePoolSystem({
    baseUrl: "http://127.0.0.1:9/v1",
    apiKey: "k",
    fetchImpl: (async () =>
      new Response(JSON.stringify({ choices: [{ message: { content: "不知道" } }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as typeof fetch,
  });
  assert.equal(notEchoed.ok, false);
  assert.ok(notEchoed.problem !== undefined);

  const http401 = await liveProbePoolSystem({
    baseUrl: "http://127.0.0.1:9/v1",
    apiKey: "k",
    fetchImpl: (async () => new Response("bad key", { status: 401 })) as typeof fetch,
  });
  assert.equal(http401.ok, false);
  assert.ok(http401.problem?.includes("HTTP 401"));
});

test("checkPoolSystemAtStartup：缺配置文件返回 null；占位符 key 和正常配置分开处理", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dot-pool-system-check-"));
  try {
    assert.equal(await checkPoolSystemAtStartup({ configPath: join(dir, "missing.json") }), null);

    const cfgPath = join(dir, "allbot.json");
    writeFileSync(
      cfgPath,
      JSON.stringify({ models: { providers: { local: { baseUrl: "http://127.0.0.1:9/v1", apiKey: "local" } } } }),
    );
    const placeholder = await checkPoolSystemAtStartup({ configPath: cfgPath });
    assert.notEqual(placeholder, null);
    assert.equal(placeholder?.ok, false);
    assert.ok(placeholder?.problems.some((p) => p.includes("占位符")));

    writeFileSync(
      cfgPath,
      JSON.stringify({ models: { providers: { local: { baseUrl: "http://127.0.0.1:9/v1", apiKey: "test-key" } } } }),
    );
    const okFetch = (async () =>
      new Response(JSON.stringify({ data: goodPayload }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as typeof fetch;
    const ok = await checkPoolSystemAtStartup({ configPath: cfgPath, fetchImpl: okFetch });
    assert.equal(ok?.ok, true);
    assert.equal(ok?.ruleId, "charlie-other-passthrough");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
