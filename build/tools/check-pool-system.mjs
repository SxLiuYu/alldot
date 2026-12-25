#!/usr/bin/env node
/**
 * 上线前检查：模型池 system 透传是否还开着（Agent2API 提示词规则 + 可选真机口令）。
 *
 * 背景：charlie 发给 127.0.0.1:3065 的 system 消息靠 Agent2API 的提示词规则
 * `client is other → passthrough` 才原样到达模型。规则被删、Agent2API 升级重置配置、
 * 兜底模式改掉或进入降级期，system 会被悄悄替换；这个脚本把它们查出来。
 *
 * 用法：
 *   node build/tools/check-pool-system.mjs [--live] [--model <id>]
 *      [--live-timeout-ms 120000] [--json] [--timeout-ms 5000] [--config <allbot.json>]
 *   --live 会真发一条小请求（system 口令探测），默认不发；不加 --live 只读规则配置。
 * 退出码：0 通过 / 1 未通过 / 2 参数或配置读取失败
 */

import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { DEFAULT_MODEL } from "../dot-core/src/dispatch/profile-models.ts";
import { readPoolEndpoint } from "../dot-core/src/dispatch/pool-endpoint.ts";
import {
  checkPoolSystemConfig,
  liveProbePoolSystem,
  promptRulesUrl,
} from "../dot-core/src/dispatch/pool-system-check.ts";

export function parseArgs(argv) {
  const opts = {
    live: false,
    json: false,
    model: DEFAULT_MODEL,
    timeoutMs: 5_000,
    liveTimeoutMs: 120_000,
    configPath: undefined,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--live") opts.live = true;
    else if (arg === "--json") opts.json = true;
    else if (arg === "--model") {
      const value = argv[++i];
      if (value === undefined || value.startsWith("--")) throw new Error("--model 后面缺模型名");
      opts.model = value;
    } else if (arg === "--timeout-ms") {
      const value = Number(argv[++i]);
      if (!Number.isFinite(value) || value <= 0) throw new Error("--timeout-ms 要是正数");
      opts.timeoutMs = Math.floor(value);
    } else if (arg === "--live-timeout-ms") {
      const value = Number(argv[++i]);
      if (!Number.isFinite(value) || value <= 0) throw new Error("--live-timeout-ms 要是正数");
      opts.liveTimeoutMs = Math.floor(value);
    } else if (arg === "--config") {
      const value = argv[++i];
      if (value === undefined || value.startsWith("--")) throw new Error("--config 后面缺路径");
      opts.configPath = value;
    } else if (arg === "--help" || arg === "-h") {
      throw new Error("用法见文件头注释");
    } else {
      throw new Error(`未知参数：${arg}`);
    }
  }
  return opts;
}

export async function runCheck(opts, deps = {}) {
  const readEndpoint = deps.readPoolEndpoint ?? readPoolEndpoint;
  const checkConfig = deps.checkPoolSystemConfig ?? checkPoolSystemConfig;
  const liveProbe = deps.liveProbePoolSystem ?? liveProbePoolSystem;
  const endpoint = opts.configPath === undefined ? readEndpoint() : readEndpoint(opts.configPath);
  const common = {
    baseUrl: endpoint.baseUrl,
    apiKey: endpoint.apiKey,
    ...(deps.fetchImpl === undefined ? {} : { fetchImpl: deps.fetchImpl }),
  };
  const config = await checkConfig({ ...common, timeoutMs: opts.timeoutMs });
  const live = opts.live
    ? await liveProbe({
        ...common,
        model: opts.model,
        timeoutMs: opts.liveTimeoutMs,
      })
    : null;
  return {
    ok: config.ok && (live === null || live.ok),
    baseUrl: endpoint.baseUrl,
    rulesUrl: promptRulesUrl(endpoint.baseUrl),
    config,
    live,
  };
}

export async function main(argv = process.argv.slice(2), deps = {}) {
  const out = deps.log ?? ((line) => console.log(line));
  const errorOut = deps.error ?? ((line) => console.error(line));
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    errorOut(`参数不对：${err.message}`);
    return 2;
  }
  let result;
  try {
    result = await runCheck(opts, deps);
  } catch (err) {
    errorOut(`模型池配置读取失败：${err.message}`);
    return 2;
  }
  if (opts.json) {
    out(JSON.stringify(result, null, 2));
  } else {
    out(`模型池：${result.baseUrl}（规则接口 ${result.rulesUrl}）`);
    if (result.config.ok) {
      out(
        `规则检查：通过（规则 ${result.config.ruleId ?? "?"}；兜底 ${result.config.fallbackMode ?? "?"}；降级关）`,
      );
    } else {
      for (const problem of result.config.problems) out(`规则检查：未通过：${problem}`);
    }
    if (result.live !== null) {
      if (result.live.ok) {
        out(`真机口令：通过（system 口令「${result.live.codeword}」被模型复述，${result.live.elapsedMs}ms）`);
      } else {
        out(`真机口令：未通过：${result.live.problem ?? "未知原因"}`);
      }
    }
    if (!result.ok) {
      out(
        "修复提示：在 Agent2API 的「设置 → 系统提示词」新建规则：客户端 = 未识别客户端 → 模式 = 透传客户端 system；" +
          "或用 PUT /api/prompt/rules 恢复（改前备份在 %TEMP%\\agent2api-prompt-rules-before-20261216.json）。",
      );
    }
    out(result.ok ? "模型池 system 透传检查通过" : "模型池 system 透传检查未通过");
  }
  return result.ok ? 0 : 1;
}

const invokedPath = process.argv[1];
if (invokedPath !== undefined && import.meta.url === pathToFileURL(resolve(invokedPath)).href) {
  void main().then((code) => {
    process.exitCode = code;
  });
}
