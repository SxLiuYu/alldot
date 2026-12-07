#!/usr/bin/env node
/**
 * build/tools/wechat-digest.mjs —— 微信汇总：按时间窗口/联系人/群汇总历史消息。
 *
 * 数据来源只有 build/tools/wechat_read.py（直连 wxdb.py，不经过 MCP 服务），
 * 本工具不连接微信、不 unlock、不读进程内存。默认窗口是完整自然日
 * （--days 1 即昨天 00:00 → 今天 00:00，和 mail-digest 同口径）。
 *
 * 用法：node build/tools/wechat-digest.mjs [--days N] [--since YYYY-MM-DD]
 *   [--until YYYY-MM-DD] [--chat 名字]... [--max-chats N] [--limit N]
 *   [--snippet N] [--dbdecrypt 目录] [--json] [--save]
 *
 * --json 时 stdout 只有一条 JSON，人类提示走 stderr；--save 写到
 * ~/.allbot/dot/reports/wechat-<窗口最后一天>.md 和 wechat-latest.md。
 */

import { spawnSync } from "node:child_process";
import { mkdirSync as realMkdirSync, writeFileSync as realWriteFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HELPER = join(dirname(fileURLToPath(import.meta.url)), "wechat_read.py");

class ArgError extends Error {}

function pad2(n) {
  return String(n).padStart(2, "0");
}

function localDateText(date) {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

function parseLocalDate(text) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(text ?? ""));
  if (!match) return null;
  const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  return localDateText(date) === text ? date : null;
}

function intArg(value, fallback) {
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) ? n : fallback;
}

function clamp(n, min, max) {
  return Math.min(max, Math.max(min, n));
}

/** 未知参数抛 ArgError，由 main 统一转成 exitCode 2（不调 process.exit）。 */
export function parseArgv(argv) {
  const out = {
    days: 1,
    since: "",
    until: "",
    chats: [],
    maxChats: 10,
    limit: 200,
    snippet: 120,
    dbdecrypt: "",
    json: false,
    save: false,
  };
  const next = (index, flag) => {
    const value = argv[index + 1];
    if (value === undefined) throw new ArgError(`${flag} 缺值`);
    return value;
  };
  const addChats = (value) => {
    for (const part of String(value).split(",")) {
      const token = part.trim();
      if (token) out.chats.push(token);
    }
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--days") { out.days = intArg(next(i, arg), 1); i += 1; }
    else if (arg.startsWith("--days=")) out.days = intArg(arg.slice(7), 1);
    else if (arg === "--since") { out.since = next(i, arg); i += 1; }
    else if (arg.startsWith("--since=")) out.since = arg.slice(8);
    else if (arg === "--until") { out.until = next(i, arg); i += 1; }
    else if (arg.startsWith("--until=")) out.until = arg.slice(8);
    else if (arg === "--chat") { addChats(next(i, arg)); i += 1; }
    else if (arg.startsWith("--chat=")) addChats(arg.slice(7));
    else if (arg === "--max-chats") { out.maxChats = intArg(next(i, arg), 10); i += 1; }
    else if (arg.startsWith("--max-chats=")) out.maxChats = intArg(arg.slice(12), 10);
    else if (arg === "--limit") { out.limit = intArg(next(i, arg), 200); i += 1; }
    else if (arg.startsWith("--limit=")) out.limit = intArg(arg.slice(8), 200);
    else if (arg === "--snippet") { out.snippet = intArg(next(i, arg), 120); i += 1; }
    else if (arg.startsWith("--snippet=")) out.snippet = intArg(arg.slice(10), 120);
    else if (arg === "--dbdecrypt") { out.dbdecrypt = next(i, arg); i += 1; }
    else if (arg.startsWith("--dbdecrypt=")) out.dbdecrypt = arg.slice(12);
    else if (arg === "--json") out.json = true;
    else if (arg === "--save") out.save = true;
    else throw new ArgError(`未知参数：${arg}`);
  }
  out.days = Math.max(1, out.days);
  out.maxChats = clamp(out.maxChats, 1, 50);
  out.limit = clamp(out.limit, 1, 1000);
  out.snippet = clamp(out.snippet, 20, 500);
  return out;
}

/** 锚点取本地今天 00:00，往前 N 天为 since，今天为 until（不含）。 */
export function computeWindow({ days = 1, since = "", until = "", now = new Date() } = {}) {
  const anchor = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const start = new Date(anchor);
  start.setDate(start.getDate() - days);
  const from = String(since || "").trim() || localDateText(start);
  const to = String(until || "").trim() || localDateText(anchor);
  const last = parseLocalDate(to);
  const reportDate = last
    ? localDateText(new Date(last.getFullYear(), last.getMonth(), last.getDate() - 1))
    : to;
  return {
    since: from,
    until: to,
    reportDate,
    days,
    explicit: Boolean(String(since || "").trim() || String(until || "").trim()),
  };
}

/** 默认实现：spawnSync 调 Python helper，取 stdout 最后一条 JSON。 */
export function defaultRunReader(args, deps = {}) {
  const python = deps.pythonPath || process.env.DOT_PYTHON || "python";
  let result;
  try {
    result = spawnSync(python, ["-I", HELPER, ...args], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 60_000,
      maxBuffer: 32 * 1024 * 1024,
    });
  } catch (error) {
    return { ok: false, error: "spawn_failed", message: error?.message || "微信 helper 启动失败" };
  }
  if (result.error) {
    return { ok: false, error: "spawn_failed", message: result.error.message };
  }
  if (result.status !== 0) {
    return { ok: false, error: "helper_failed", message: `微信 helper 退出码 ${result.status}` };
  }
  const lines = String(result.stdout ?? "")
    .trim()
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const jsonLine = lines.reverse().find((line) => line.startsWith("{"));
  if (!jsonLine) {
    return { ok: false, error: "bad_helper_output", message: "微信 helper 没回 JSON" };
  }
  try {
    return JSON.parse(jsonLine);
  } catch {
    return { ok: false, error: "bad_helper_output", message: "微信 helper 回的 JSON 读不懂" };
  }
}

/** helper 异常/ok:false 都转成结构化错误，不往外抛栈。 */
function safeCall(runReader, args) {
  try {
    const out = runReader(args);
    if (out && typeof out === "object" && out.ok === true) return out;
    if (out && typeof out === "object" && Array.isArray(out.chats)) {
      if (out.chats.length === 0) {
        return { ok: false, error: "no_chats", message: "窗口内没有可汇总的会话" };
      }
      if (out.chats.every((chat) => chat && typeof chat === "object" && chat.error)) {
        return { ok: false, error: "chats_failed", message: "窗口内所有会话都读取失败" };
      }
    }
    return {
      ok: false,
      error: out?.error || "helper_failed",
      message: out?.message || "微信 helper 没回有效结果",
    };
  } catch (error) {
    return { ok: false, error: "spawn_failed", message: error?.message || "微信 helper 调用失败" };
  }
}

function errorInfo(out) {
  return {
    code: String(out?.error || "helper_failed"),
    message: String(out?.message || "微信 helper 没回有效结果"),
  };
}

function buildReaderArgs(args, window) {
  const out = ["--since", window.since, "--until", window.until, "--max-chats", String(args.maxChats), "--limit", String(args.limit)];
  for (const name of args.chats) out.push("--chat", name);
  if (args.dbdecrypt) out.push("--dbdecrypt", args.dbdecrypt);
  return out;
}

function senderLabel(message) {
  return String(message?.sender_name || message?.sender || "未知");
}

function timeOf(message) {
  return String(message?.time || "");
}

function countBySender(messages) {
  const counts = new Map();
  for (const message of messages) {
    const label = senderLabel(message);
    counts.set(label, (counts.get(label) || 0) + 1);
  }
  return [...counts.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
}

/**
 * 汇总核心。runReader(args) 可注入（测试用假 reader，不读真实微信库）；
 * 返回单个 data 对象。JSON 保留完整消息数组，Markdown 只给摘要。
 */
export function buildWechatDigest({ args, now = new Date(), runReader = defaultRunReader } = {}) {
  const window = computeWindow({ ...args, now });
  const raw = safeCall(runReader, buildReaderArgs(args, window));
  if (raw.ok !== true) {
    const info = errorInfo(raw);
    return {
      ok: false,
      error: info.message,
      errorCode: info.code,
      window,
      chats: [],
      totals: { chats: 0, messages: 0, senders: 0, truncatedChats: 0 },
      failures: [],
    };
  }

  const chats = [];
  const failures = [];
  const senders = new Set();
  // 没点名要哪几个会话时，窗口内 0 条的空会话不进汇总：
  // 否则日报的微信段会挂十几个「消息 0 条」的空标题，真正有消息的反而被淹没。
  const explicitChats = Array.isArray(args?.chats) && args.chats.length > 0;
  let messageCount = 0;
  let truncatedChats = 0;
  const rawChats = Array.isArray(raw.chats) ? raw.chats : [];
  for (const chat of rawChats) {
    if (!chat || typeof chat !== "object") continue;
    const name = String(chat.name ?? "");
    const messages = Array.isArray(chat.messages) ? chat.messages : [];
    if (chat.error) {
      const failure = { name, code: String(chat.error), message: String(chat.message || "") };
      failures.push(failure);
      chats.push({ name, wxid: String(chat.wxid ?? ""), count: 0, truncated: false, error: failure, messages: [] });
      continue;
    }
    if (!explicitChats && messages.length === 0) continue;
    const truncated = chat.truncated === true;
    if (truncated) truncatedChats += 1;
    const sorted = messages.filter((m) => m && typeof m === "object").sort((a, b) => Number(a.ts || 0) - Number(b.ts || 0));
    for (const message of sorted) {
      messageCount += 1;
      senders.add(String(message.sender || "") || senderLabel(message));
    }
    chats.push({
      name,
      wxid: String(chat.wxid ?? ""),
      count: messages.length,
      earliest: sorted.length ? timeOf(sorted[0]) : "",
      latest: sorted.length ? timeOf(sorted[sorted.length - 1]) : "",
      topSenders: countBySender(sorted).slice(0, 5),
      truncated,
      messages: sorted,
    });
  }

  return {
    // helper 成功读到会话就算成功：窗口内 0 条是「没有新消息」，不是失败。
    ok: rawChats.length > 0,
    error: rawChats.length > 0 ? "" : "窗口内没有可汇总的会话消息",
    errorCode: rawChats.length > 0 ? "" : "no_chats",
    window,
    chats,
    totals: { chats: chats.length, messages: messageCount, senders: senders.size, truncatedChats },
    failures,
  };
}

function cell(value) {
  return String(value ?? "").replace(/\|/g, "\\|").replace(/\s+/g, " ").trim();
}

/** Markdown 只列摘要（最近 5 条，每条前 snippet 字），不贴完整正文。 */
export function renderMarkdown(data, snippet = 120) {
  const { window: win, totals: total, chats, failures } = data;
  const size = clamp(snippet, 20, 500);
  const md = [];
  md.push(`# 微信汇总（${win.since} ~ ${win.until}）`);
  md.push("");
  if (data.ok && chats.length === 0) {
    md.push("窗口内没有新消息。", "");
  } else {
    md.push(`会话 ${total.chats} 个，消息 ${total.messages} 条，发送者 ${total.senders} 人，失败会话 ${failures.length} 个。`);
    md.push("");
  }
  if (!data.ok) {
    md.push(`## 错误`);
    md.push("");
    md.push(`- ${cell(data.errorCode || data.error)}：${cell(data.error)}`);
    md.push("");
  }
  for (const chat of chats) {
    md.push(`## ${cell(chat.name) || "（未命名会话）"}`);
    md.push("");
    if (chat.error) {
      md.push(`- 读取失败：${cell(chat.error.code)} — ${cell(chat.error.message)}`);
      md.push("");
      continue;
    }
    md.push(`消息 ${chat.count} 条，最早 ${cell(chat.earliest) || "无"}，最晚 ${cell(chat.latest) || "无"}。`);
    if (chat.truncated) md.push(`（仅列窗口内最近 ${chat.count} 条，更早的未计入）`);
    md.push("");
    if (chat.topSenders.length > 0) {
      md.push(`发送者 Top5：${chat.topSenders.map((s) => `${cell(s.name)}（${s.count}）`).join("、")}`);
      md.push("");
    }
    md.push("最近 5 条摘要：");
    const recent = chat.messages.slice(-5);
    if (recent.length === 0) {
      md.push("");
      md.push("- 无消息。");
    } else {
      for (const message of recent) {
        const who = message.is_me ? "我" : senderLabel(message);
        md.push(`- ${cell(timeOf(message))} ${cell(who)}：${cell(String(message.text ?? "").slice(0, size)) || "（无内容）"}`);
      }
    }
    md.push("");
  }
  if (failures.length > 0) {
    md.push("## 失败会话");
    md.push("");
    for (const failure of failures) {
      md.push(`- ${cell(failure.name)}：${cell(failure.code)} — ${cell(failure.message)}`);
    }
    md.push("");
  }
  return md.join("\n");
}

/**
 * CLI 入口。依赖可注入（runReader/now/homeDir/mkdirSync/writeFileSync/
 * consoleObj/processObj），测试不启动 Python、不读真实微信库。
 */
export async function main(argv = process.argv.slice(2), deps = {}) {
  const {
    runReader = defaultRunReader,
    now = new Date(),
    homeDir = homedir(),
    mkdirSync = realMkdirSync,
    writeFileSync = realWriteFileSync,
    consoleObj = console,
    processObj = process,
  } = deps;

  let args;
  try {
    args = parseArgv(argv);
  } catch (error) {
    consoleObj.error(error.message);
    processObj.exitCode = 2;
    return { exitCode: 2, data: null, markdown: "" };
  }

  const data = buildWechatDigest({ args, now, runReader });
  const markdown = renderMarkdown(data, args.snippet);
  const errors = [];
  if (!data.ok) errors.push(data.error);

  if (errors.length === 0 && args.save) {
    const dir = join(homeDir, ".allbot", "dot", "reports");
    const file = join(dir, `wechat-${data.window.reportDate}.md`);
    try {
      mkdirSync(dir, { recursive: true });
      writeFileSync(file, markdown + "\n", "utf8");
      writeFileSync(join(dir, "wechat-latest.md"), markdown + "\n", "utf8");
      if (args.json) consoleObj.error(`已保存：${file}`);
      else consoleObj.log(`已保存：${file}`);
    } catch (error) {
      const message = `保存微信汇总失败：${error?.message || "写文件失败"}`;
      errors.push(message);
      consoleObj.error(message);
    }
  }

  // stdout 全程只写一次：--json 是单条 JSON（失败时带 ok:false,error，
  // 仍保留窗口/会话/失败明细）；非 --json 输出 Markdown；"已保存"走 stderr。
  if (args.json) {
    const output = errors.length > 0 ? { ...data, ok: false, error: errors.join("；") } : data;
    consoleObj.log(JSON.stringify(output, null, 2));
  } else if (errors.length === 0) {
    consoleObj.log(markdown);
  } else {
    consoleObj.error(data.error);
  }

  const exitCode = errors.length === 0 ? 0 : 1;
  processObj.exitCode = exitCode;
  return { exitCode, data, markdown, errors };
}

const isDirectRun = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isDirectRun) void main();
