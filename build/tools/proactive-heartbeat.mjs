#!/usr/bin/env node
// build/tools/proactive-heartbeat.mjs —— 工单 08：主动心跳自检 CLI（可挂外部定时器）。
//
// 读 <dotDir>/triggers.json、<dotDir>/state/dot-core.heartbeat 和自检状态，
// 触发器超期未触发或网关心跳超过阈值时，向桥 8799 的 POST /notify 发一条 {text} 主动通知；
// 同一异常只通知一次，正常时静默。网关进程本身停摆时由这个外部调用方兜底。
//
// 用法：
//   node build/tools/proactive-heartbeat.mjs
//   node build/tools/proactive-heartbeat.mjs --dir <状态目录> [--print] [--json]
//   node build/tools/proactive-heartbeat.mjs --triggers <triggers.json路径> [--heartbeat <心跳文件>] [--state <状态文件>]
//
// 退出码：0 正常/无需通知/已发送；1 通知没发出去（状态不落盘，下次重试）；2 参数错误。

import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { runProactiveHeartbeatCheck } from "../dot-core/src/proactive/heartbeat.ts";

const USAGE = [
  "用法：node build/tools/proactive-heartbeat.mjs [--dir <dot目录> | --triggers <triggers.json>] [--heartbeat <心跳文件>] [--state <状态文件>]",
  "       [--bridge-url <url>] [--token-file <路径>] [--print] [--json]",
  "",
  "默认 dot 目录 ~/.allbot/dot；--print 只打印不发给桥。",
].join("\n");

const VALUE_FLAGS = new Set(["dir", "triggers", "heartbeat", "state", "bridge-url", "token-file"]);

function parse(argv) {
  const out = { print: false, json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--help" || a === "-h") {
      out.help = true;
    } else if (a === "--print") {
      out.print = true;
    } else if (a === "--json") {
      out.json = true;
    } else if (a.startsWith("--")) {
      const key = a.slice(2);
      if (!VALUE_FLAGS.has(key)) return { error: `未知参数：${a}` };
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) return { error: `${a} 需要一个值` };
      out[key] = value;
      i += 1;
    } else if (out.target === undefined) {
      out.target = a;
    } else {
      return { error: `多余的位置参数：${a}` };
    }
  }
  return out;
}

export async function main(argv = process.argv.slice(2), deps = {}) {
  const homeDir = deps.homeDir ?? process.env.USERPROFILE ?? process.env.HOME ?? ".";
  const cwd = deps.cwd ?? process.cwd();
  const consoleObj = deps.consoleObj ?? console;
  const processObj = deps.processObj ?? process;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const now = deps.now ?? (() => new Date());

  const args = parse(argv);
  if (args.error !== undefined) {
    consoleObj.error(`参数错误：${args.error}`);
    consoleObj.error(USAGE);
    processObj.exitCode = 2;
    return { exitCode: 2, error: args.error };
  }
  if (args.help) {
    consoleObj.log(USAGE);
    processObj.exitCode = 0;
    return { exitCode: 0 };
  }

  const target = args.triggers ?? args.dir ?? args.target;
  const triggersPath = target !== undefined
    ? (resolve(cwd, target).toLowerCase().endsWith(".json")
        ? resolve(cwd, target)
        : join(resolve(cwd, target), "triggers.json"))
    : join(homeDir, ".allbot", "dot", "triggers.json");
  const dotDir = dirname(triggersPath);
  const gatewayHeartbeatPath = args.heartbeat !== undefined
    ? resolve(cwd, args.heartbeat)
    : join(dotDir, "state", "dot-core.heartbeat");
  const statePath = args.state !== undefined
    ? resolve(cwd, args.state)
    : join(dotDir, "state", "proactive-heartbeat.json");
  const bridgeUrl = (args["bridge-url"] ?? process.env.DOT_BRIDGE_URL ?? "http://127.0.0.1:8799").replace(/\/+$/, "");
  const tokenFile = args["token-file"] !== undefined
    ? resolve(cwd, args["token-file"])
    : join(dotDir, "bridge-token");

  let notify;
  if (deps.notify !== undefined) {
    notify = deps.notify;
  } else if (args.print) {
    notify = async (text) => { consoleObj.log(text); };
  } else {
    notify = async (text) => {
      let token = "";
      try {
        token = readFileSync(tokenFile, "utf8").trim();
      } catch {
        throw new Error(`桥 token 读不到（${tokenFile}）`);
      }
      if (token === "") throw new Error(`桥 token 是空的（${tokenFile}）`);
      let res;
      try {
        res = await fetchImpl(`${bridgeUrl}/notify`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json",
            Authorization: `Bearer ${token}`,
            "x-dot-bridge-token": token,
          },
          body: JSON.stringify({ text }),
          signal: AbortSignal.timeout(6000),
        });
      } catch (err) {
        throw new Error(`桥 ${bridgeUrl} 连不上：${err instanceof Error ? err.message : String(err)}`);
      }
      const raw = await res.text();
      let parsed = null;
      try { parsed = raw.trim() === "" ? null : JSON.parse(raw); } catch { /* 非 JSON 响应 */ }
      if (!res.ok || (parsed !== null && typeof parsed === "object" && parsed.ok === false)) {
        const detail = parsed !== null && typeof parsed === "object" && typeof parsed.message === "string"
          ? parsed.message
          : raw.slice(0, 200) || `HTTP ${res.status}`;
        throw new Error(`桥回了 ${res.status}：${detail}`);
      }
    };
  }

  if (!existsSync(triggersPath)) {
    // 没有 triggers.json 不一定是错：网关兜底检查仍可用，按空列表处理。
  }

  const result = await runProactiveHeartbeatCheck({
    triggersPath,
    gatewayHeartbeatPath,
    statePath,
    notify,
    now,
    ...(deps.thresholds === undefined ? {} : { thresholds: deps.thresholds }),
  });
  const exitCode = result.shouldNotify && !result.sent ? 1 : 0;
  processObj.exitCode = exitCode;

  if (args.json) {
    consoleObj.log(JSON.stringify({
      ok: exitCode === 0,
      triggered: result.shouldNotify,
      sent: result.sent,
      throttled: result.throttled,
      issues: result.issues,
      text: result.text,
      path: result.statePath,
      ...(result.error === undefined ? {} : { error: result.error }),
    }, null, 2));
  } else if (result.shouldNotify && !result.sent) {
    consoleObj.error(`主动自检：提醒没发出去：${result.error ?? "未知原因"}`);
  } else if (result.shouldNotify && result.sent && !args.print) {
    consoleObj.log(`主动自检：已发出提醒（${result.issues.length} 项异常）`);
  }

  return { exitCode, ...result };
}

const isDirectRun = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isDirectRun) void main();
