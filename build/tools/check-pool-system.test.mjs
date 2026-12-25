import test from "node:test";
import assert from "node:assert/strict";

import { DEFAULT_MODEL } from "../dot-core/src/dispatch/profile-models.ts";
import { main, parseArgs, runCheck } from "./check-pool-system.mjs";

const endpoint = { baseUrl: "http://127.0.0.1:3065/v1", apiKey: "test-key" };
const configOk = {
  ok: true,
  reachable: true,
  problems: [],
  ruleId: "charlie-other-passthrough",
  fallbackMode: "custom",
  degradeActive: false,
};

test("parseArgs：默认只读规则；--live 才真发请求", () => {
  assert.deepEqual(parseArgs([]), {
    live: false,
    json: false,
    model: DEFAULT_MODEL,
    timeoutMs: 5_000,
    liveTimeoutMs: 120_000,
    configPath: undefined,
  });
  const parsed = parseArgs(["--live", "--model", "glm-5.4", "--timeout-ms", "9000", "--live-timeout-ms", "20000", "--json"]);
  assert.equal(parsed.model, "glm-5.4");
  assert.equal(parsed.timeoutMs, 9000);
  assert.equal(parsed.liveTimeoutMs, 20000);
  assert.throws(() => parseArgs(["--bogus"]), /未知参数/);
  assert.throws(() => parseArgs(["--model"]), /缺模型名/);
  assert.throws(() => parseArgs(["--live-timeout-ms", "0"]), /正数/);
});

test("runCheck：规则通过且不 --live 时不调模型；--live 失败则整体不通过", async () => {
  let liveCalls = 0;
  let lastLiveOpts = null;
  const baseDeps = {
    readPoolEndpoint: () => endpoint,
    checkPoolSystemConfig: async (opts) => {
      assert.equal(opts.baseUrl, endpoint.baseUrl);
      assert.equal(opts.timeoutMs, 5_000);
      return configOk;
    },
    liveProbePoolSystem: async (opts) => {
      liveCalls += 1;
      lastLiveOpts = opts;
      return opts.model === "bad"
        ? { ok: false, codeword: "系统透传-AAAAAA", reply: "", elapsedMs: 1, problem: "没复述口令" }
        : { ok: true, codeword: "系统透传-AAAAAA", reply: "系统透传-AAAAAA", elapsedMs: 10 };
    },
  };
  const noLive = await runCheck(parseArgs([]), baseDeps);
  assert.equal(noLive.ok, true);
  assert.equal(noLive.rulesUrl, "http://127.0.0.1:3065/api/prompt/rules");
  assert.equal(noLive.live, null);
  assert.equal(liveCalls, 0);

  const liveOk = await runCheck(parseArgs(["--live"]), baseDeps);
  assert.equal(liveOk.ok, true);
  assert.equal(liveCalls, 1);
  assert.equal(lastLiveOpts?.timeoutMs, 120_000, "真机探测默认给 120 秒，模型池忙时首响可能几十秒");

  const liveCustom = await runCheck(parseArgs(["--live", "--live-timeout-ms", "15000"]), baseDeps);
  assert.equal(liveCustom.ok, true);
  assert.equal(lastLiveOpts?.timeoutMs, 15000, "--live-timeout-ms 要真的生效");

  const liveBad = await runCheck(parseArgs(["--live", "--model", "bad"]), baseDeps);
  assert.equal(liveBad.ok, false);
  assert.equal(liveBad.live?.ok, false);

  const ruleBad = await runCheck(parseArgs([]), {
    ...baseDeps,
    checkPoolSystemConfig: async () => ({
      ...configOk,
      ok: false,
      problems: ["没有找到规则"],
      ruleId: null,
    }),
  });
  assert.equal(ruleBad.ok, false);
});

test("main：退出码 0 通过 / 1 规则或真机失败 / 2 参数或读配置失败", async () => {
  const logs = [];
  const errs = [];
  const depsOk = {
    log: (line) => logs.push(line),
    error: (line) => errs.push(line),
    readPoolEndpoint: () => endpoint,
    checkPoolSystemConfig: async () => configOk,
    liveProbePoolSystem: async () => ({ ok: true, codeword: "系统透传-AAAAAA", reply: "系统透传-AAAAAA", elapsedMs: 1 }),
  };
  assert.equal(await main([], depsOk), 0);
  assert.ok(logs.some((l) => l.includes("透传检查通过")));

  const depsRuleBad = {
    ...depsOk,
    log: () => {},
    checkPoolSystemConfig: async () => ({ ...configOk, ok: false, problems: ["没有找到规则"], ruleId: null }),
  };
  assert.equal(await main([], depsRuleBad), 1);

  const depsLiveBad = { ...depsOk, log: () => {}, liveProbePoolSystem: async () => ({ ok: false, codeword: "x", reply: "", elapsedMs: 1, problem: "没复述口令" }) };
  assert.equal(await main(["--live"], depsLiveBad), 1);

  assert.equal(await main(["--bogus"], depsOk), 2);
  assert.equal(
    await main([], {
      ...depsOk,
      readPoolEndpoint: () => {
        throw new Error("boom");
      },
    }),
    2,
  );
  assert.ok(errs.some((e) => e.includes("参数不对")));
  assert.ok(errs.some((e) => e.includes("模型池配置读取失败")));

  const jsonLogs = [];
  assert.equal(await main(["--json"], { ...depsOk, log: (line) => jsonLogs.push(line) }), 0);
  assert.doesNotThrow(() => JSON.parse(jsonLogs.join("\n")));
});
