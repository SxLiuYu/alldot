#!/usr/bin/env node
/**
 * build/tools/telegram-bridge.mjs —— Telegram 渠道适配器（桥的第四个入口）。
 *
 * 不动 allbot 网关与 dot-bridge 的任何代码：它是一个**独立长轮询适配器**，
 * 把 Telegram 的消息转成对既有 charlie 桥（POST /mcp）的调用：
 *
 *   Telegram getUpdates ──> 允许名单校验 ──> 桥 MCP tools/call
 *       ↑                                        │
 *       └────── sendMessage 回显结论 <────────────┘
 *
 * 工具选择：`--mode task`（默认）走 brain_task 真派活；`--mode reply` 走
 * brain_reply 只回答不派活。鉴权用桥 token（默认 ~/.allbot/dot/bridge-token），
 * 与手机桥同一份。Telegram 消息是用户通道（可信），但派活前仍过 charlie 的
 * 六档闸门与审批——渠道不改变治理。
 *
 * 配置（环境变量或参数，参数优先）：
 *   TELEGRAM_BOT_TOKEN / --bot-token   机器人 token（@BotFather）
 *   TELEGRAM_CHAT_ALLOWLIST / --chat-allowlist   允许的 chat id（逗号分隔；不给则只记录不执行）
 *   BRIDGE_BASE / --bridge-base        桥地址（默认 http://127.0.0.1:8799）
 *   BRIDGE_TOKEN / --bridge-token      桥 token（默认读 ~/.allbot/dot/bridge-token）
 *   --mode task|reply                  brain_task / brain_reply（默认 task）
 *   --dry-run                          只打印将执行的动作，不连 Telegram/桥
 *
 * 纯逻辑（消息解析/调用构造/结果切分）都在导出函数里，测试不打网络。
 */

import { pathToFileURL } from "node:url";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const BRIDGE_TOKEN_DEFAULT = join(homedir(), ".allbot", "dot", "bridge-token");
const TELEGRAM_API = "https://api.telegram.org";
const TELEGRAM_REPLY_MAX_CHARS = 3_800;

export function parseArgv(argv, env = process.env) {
  const out = {
    botToken: env.TELEGRAM_BOT_TOKEN ?? "",
    chatAllowlist: (env.TELEGRAM_CHAT_ALLOWLIST ?? "").split(",").map((s) => s.trim()).filter(Boolean),
    bridgeBase: env.BRIDGE_BASE ?? "http://127.0.0.1:8799",
    bridgeToken: env.BRIDGE_TOKEN ?? "",
    mode: "task",
    dryRun: false,
    pollTimeoutMs: 25_000,
  };
  if (existsSync(out.bridgeToken === "" ? BRIDGE_TOKEN_DEFAULT : out.bridgeToken) && out.bridgeToken === "") {
    out.bridgeToken = readFileSync(BRIDGE_TOKEN_DEFAULT, "utf8").trim();
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--bot-token") out.botToken = argv[++i] ?? out.botToken;
    else if (arg.startsWith("--bot-token=")) out.botToken = arg.slice(12);
    else if (arg === "--chat-allowlist") out.chatAllowlist = (argv[++i] ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    else if (arg.startsWith("--chat-allowlist=")) out.chatAllowlist = arg.slice(17).split(",").map((s) => s.trim()).filter(Boolean);
    else if (arg === "--bridge-base") out.bridgeBase = argv[++i] ?? out.bridgeBase;
    else if (arg === "--bridge-token") out.bridgeToken = argv[++i] ?? out.bridgeToken;
    else if (arg === "--mode") out.mode = argv[++i] === "reply" ? "reply" : "task";
    else if (arg === "--dry-run") out.dryRun = true;
    else if (arg === "--help") {
      console.log("用法：node build/tools/telegram-bridge.mjs [--mode task|reply] [--dry-run]");
      process.exit(0);
    }
  }
  return out;
}

/** 从一条 Telegram update 里取出（chatId, text, sender）；非文本消息返回 null。 */
export function mapTelegramUpdate(update) {
  const message = update?.message ?? update?.edited_message ?? null;
  const text = typeof message?.text === "string" ? message.text.trim() : "";
  const chatId = message?.chat?.id;
  if (message === null || text === "" || chatId === undefined) return null;
  return {
    chatId: String(chatId),
    text,
    sender: message.from?.username ?? message.from?.first_name ?? "unknown",
    isCommand: text.startsWith("/"),
  };
}

/** 允许名单：空名单 = 只记录不执行（安全默认）。 */
export function isChatAllowed(chatId, allowlist) {
  return allowlist.length === 0 ? false : allowlist.includes(chatId);
}

/** 构造对桥 /mcp 的 tools/call（鉴权 Bearer 桥 token，与验收夹具同一形状）。 */
export function buildMcpCall(tool, args, { bridgeBase, bridgeToken }, callId = `tg-${Date.now()}`) {
  return {
    url: `${bridgeBase.replace(/\/+$/, "")}/mcp`,
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${bridgeToken}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: callId, method: "tools/call", params: { name: tool, arguments: args } }),
  };
}

export function toolForMode(mode) {
  return mode === "reply" ? "brain_reply" : "brain_task";
}

/** 从桥的 MCP 响应里取出文本结论（isError 也照常转出，让 Telegram 端看到失败原因）。 */
export function parseMcpResult(payload) {
  if (payload?.error !== undefined) {
    const error = payload.error;
    return `桥返回错误 ${error.code ?? ""}：${error.message ?? "未知"}`.trim();
  }
  const result = payload?.result ?? {};
  const parts = result.content ?? [];
  const text = parts.map((part) => (typeof part?.text === "string" ? part.text : "")).join("\n").trim();
  if (result.isError === true) return `任务执行失败：${text === "" ? "（桥没给原因）" : text}`;
  return text === "" ? "（桥没有返回文本）" : text;
}

/** Telegram 单条消息上限 4096 字符；按换行边界切，防把 markdown 切在半截。 */
export function splitForTelegram(text, maxChars = TELEGRAM_REPLY_MAX_CHARS) {
  const chunks = [];
  let rest = text;
  while (rest.length > maxChars) {
    let cut = rest.lastIndexOf("\n", maxChars);
    if (cut < maxChars / 2) cut = maxChars;
    chunks.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n+/, "");
  }
  if (rest !== "") chunks.push(rest);
  return chunks.length === 0 ? [""] : chunks;
}

/** Telegram getUpdates 的 offset 推进：取确认过的最大 update_id + 1。 */
export function nextOffset(updates, currentOffset) {
  let max = currentOffset;
  for (const update of updates) {
    if (typeof update?.update_id === "number" && update.update_id >= max) max = update.update_id + 1;
  }
  return max;
}

export async function telegramFetch(url, options, timeoutMs = 35_000) {
  const response = await fetch(url, { ...options, signal: AbortSignal.timeout(timeoutMs) });
  const payload = await response.json();
  if (payload?.ok !== true) throw new Error(`Telegram API 返回 ok=false：${JSON.stringify(payload).slice(0, 200)}`);
  return payload;
}

async function sendTelegramMessage(botToken, chatId, text) {
  for (const chunk of splitForTelegram(text)) {
    await telegramFetch(`${TELEGRAM_API}/bot${botToken}/sendMessage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text: chunk }),
    });
  }
}

async function callBridge(config, tool, args) {
  const call = buildMcpCall(tool, args, config);
  const response = await fetch(call.url, {
    method: "POST",
    headers: call.headers,
    body: call.body,
    signal: AbortSignal.timeout(600_000),
  });
  return parseMcpResult(await response.json());
}

function missingConfig(config) {
  const missing = [];
  if (config.botToken === "") missing.push("TELEGRAM_BOT_TOKEN");
  if (config.bridgeToken === "") missing.push("桥 token（BRIDGE_TOKEN 或 ~/.allbot/dot/bridge-token）");
  return missing;
}

async function mainLoop(config) {
  const tool = toolForMode(config.mode);
  let offset = 0;
  console.log(`Telegram 渠道已启动：mode=${config.mode} tool=${tool} bridge=${config.bridgeBase}`);
  if (config.chatAllowlist.length === 0) {
    console.log("⚠ 允许名单为空：任何消息都不会被执行（安全默认）。用 --chat-allowlist <chatId> 或 TELEGRAM_CHAT_ALLOWLIST 打开。");
  }
  for (;;) {
    let updates = [];
    try {
      const payload = await telegramFetch(
        `${TELEGRAM_API}/bot${config.botToken}/getUpdates?timeout=${Math.floor(config.pollTimeoutMs / 1000)}&offset=${offset}`,
        { method: "GET" },
        config.pollTimeoutMs + 15_000,
      );
      updates = payload.result ?? [];
      offset = nextOffset(updates, offset);
    } catch (error) {
      console.warn(`getUpdates 失败（${error.message.slice(0, 120)}），10 秒后重试`);
      await new Promise((resolve) => setTimeout(resolve, 10_000));
      continue;
    }
    for (const update of updates) {
      const mapped = mapTelegramUpdate(update);
      if (mapped === null) continue;
      if (mapped.isCommand) continue; // /start 之类的 Telegram 命令不进任务
      if (!isChatAllowed(mapped.chatId, config.chatAllowlist)) {
        console.warn(`chat ${mapped.chatId} 不在允许名单，忽略（发件人 ${mapped.sender}）`);
        continue;
      }
      console.log(`收到消息（chat ${mapped.chatId}，${mapped.sender}）：${mapped.text.slice(0, 80)}`);
      let reply;
      try {
        reply = await callBridge(config, tool, { intent: mapped.text });
      } catch (error) {
        reply = `桥调用失败：${error.message.slice(0, 200)}`;
      }
      try {
        await sendTelegramMessage(config.botToken, mapped.chatId, reply);
      } catch (error) {
        console.warn(`回显失败：${error.message.slice(0, 160)}`);
      }
    }
  }
}

function main() {
  const config = parseArgv(process.argv.slice(2));
  const missing = missingConfig(config);
  if (missing.length > 0 && !config.dryRun) {
    console.error(`缺少配置：${missing.join("、")}。--dry-run 可只看将要执行的动作。`);
    process.exit(2);
  }
  if (config.dryRun) {
    const call = buildMcpCall(toolForMode(config.mode), { intent: "（示例消息）" }, config, "dry-run");
    console.log("dry-run：将按以下方式调用桥——");
    console.log(`  ${call.method ?? "POST"} ${call.url}`);
    console.log(`  authorization: Bearer ${config.bridgeToken === "" ? "（空）" : `${config.bridgeToken.slice(0, 6)}…`}`);
    console.log(`  body: ${call.body}`);
    console.log(`  mode=${config.mode}（${toolForMode(config.mode)}） allowlist=[${config.chatAllowlist.join(", ")}]`);
    return;
  }
  mainLoop(config).catch((error) => {
    console.error(`Telegram 渠道退出：${error.message}`);
    process.exit(1);
  });
}

const isDirectRun = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isDirectRun) main();
