#!/usr/bin/env node
/**
 * build/tools/mail-digest.mjs —— 邮件日报：把多账号邮件汇总成结构化日报。
 *
 * 数据来源只有 build/tools/email.py（list / read --peek / accounts）；本工具
 * 不连接邮箱本身，不发送邮件，也不会把邮件标已读。默认窗口是完整自然日
 * （--days 1 即昨天 00:00 → 今天 00:00，和 daily-report --complete-days 同口径），
 * 本地日期算好再转成 YYYY-MM-DD 传给 helper。多邮箱按 IMAP host 分组：同 host 串行、
 * 不同 host 并行且最多 4 组，避免撞 email.py 的同 host 8 秒文件锁。
 *
 * 用法：node build/tools/mail-digest.mjs [--days N] [--since YYYY-MM-DD]
 *   [--before YYYY-MM-DD] [--account 键/provider/label]... [--limit N]
 *   [--body-top N] [--json] [--save]
 *
 * --json 时 stdout 只有一条 JSON，人类提示走 stderr；--save 写到
 * ~/.allbot/dot/reports/mail-<窗口最后一天>.md 和 mail-latest.md。
 */

import { spawn } from "node:child_process";
import { mkdirSync as realMkdirSync, writeFileSync as realWriteFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HELPER = join(dirname(fileURLToPath(import.meta.url)), "email.py");
const SNIPPET_CHARS = 300;
/** 单个邮箱的等待上限：实测四邮箱全成功要 56 秒，60 秒只剩 4 秒余量。 */
const MAIL_TIMEOUT_MS = 120_000;
const MAX_HELPER_STDOUT = 8 * 1024 * 1024;
/** 跨 host 的 helper 并发上限；同 host 永远串行，拿不到 host 时整体串行。 */
const MAX_HOST_WORKERS = 4;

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
  const out = { days: 1, since: "", before: "", accounts: [], limit: 50, bodyTop: 3, json: false, save: false };
  const next = (index, flag) => {
    const value = argv[index + 1];
    if (value === undefined) throw new ArgError(`${flag} 缺值`);
    return value;
  };
  const addAccounts = (value) => {
    for (const part of String(value).split(",")) {
      const token = part.trim();
      if (token) out.accounts.push(token);
    }
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--days") { out.days = intArg(next(i, arg), 1); i += 1; }
    else if (arg.startsWith("--days=")) out.days = intArg(arg.slice(7), 1);
    else if (arg === "--since") { out.since = next(i, arg); i += 1; }
    else if (arg.startsWith("--since=")) out.since = arg.slice(8);
    else if (arg === "--before") { out.before = next(i, arg); i += 1; }
    else if (arg.startsWith("--before=")) out.before = arg.slice(9);
    else if (arg === "--account") { addAccounts(next(i, arg)); i += 1; }
    else if (arg.startsWith("--account=")) addAccounts(arg.slice(10));
    else if (arg === "--limit") { out.limit = intArg(next(i, arg), 50); i += 1; }
    else if (arg.startsWith("--limit=")) out.limit = intArg(arg.slice(8), 50);
    else if (arg === "--body-top") { out.bodyTop = intArg(next(i, arg), 3); i += 1; }
    else if (arg.startsWith("--body-top=")) out.bodyTop = intArg(arg.slice(11), 3);
    else if (arg === "--json") out.json = true;
    else if (arg === "--save") out.save = true;
    else throw new ArgError(`未知参数：${arg}`);
  }
  out.days = Math.max(1, out.days);
  out.limit = clamp(out.limit, 1, 100);
  out.bodyTop = Math.max(0, out.bodyTop);
  return out;
}

/** 锚点取本地今天 00:00，往前 N 天为 since，今天为 before（均不含 before）。 */
export function computeWindow({ days = 1, since = "", before = "", now = new Date() } = {}) {
  const anchor = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const start = new Date(anchor);
  start.setDate(start.getDate() - days);
  const from = String(since || "").trim() || localDateText(start);
  const to = String(before || "").trim() || localDateText(anchor);
  const last = parseLocalDate(to);
  const reportDate = last
    ? localDateText(new Date(last.getFullYear(), last.getMonth(), last.getDate() - 1))
    : to;
  return {
    since: from,
    before: to,
    reportDate,
    days,
    explicit: Boolean(String(since || "").trim() || String(before || "").trim()),
  };
}

const DIGEST_ACTION_LABELS = { accounts: "列账号", list: "列邮件", read: "读邮件", send: "发邮件" };

function innerBudgetMs(timeoutMs) {
  return Math.min(Math.max(1000, timeoutMs - 3000), Math.max(200, timeoutMs - 500));
}

function callPrefix(args, action) {
  const idx = args.indexOf("--account");
  const account = idx >= 0 ? String(args[idx + 1] ?? "") : "";
  return `邮箱「${account || "默认账号"}」${DIGEST_ACTION_LABELS[action] || action}`;
}

/** 空值/老 helper 都没有 host：宁可整体串行，也不并发撞 email.py 的同 host 文件锁。 */
function hostKey(value) {
  return String(value ?? "").trim().toLowerCase();
}

/** 按 host 分组，组内保留原始下标；任一 host 为空就合成一组并标记 allSerial。 */
function groupByHost(items, hostOf) {
  const hosts = items.map((item, index) => hostKey(hostOf(item, index)));
  if (hosts.some((host) => host === "")) {
    return { groups: [items.map((item, index) => ({ item, index }))], allSerial: true };
  }
  const groups = [];
  const byHost = new Map();
  for (let index = 0; index < items.length; index += 1) {
    const host = hosts[index];
    if (!byHost.has(host)) {
      byHost.set(host, []);
      groups.push(byHost.get(host));
    }
    byHost.get(host).push({ item: items[index], index });
  }
  return { groups, allSerial: false };
}

/** 有界并发跑各 host 的队列；worker 自己负责组内串行。 */
async function runHostGroups(groups, limit, worker) {
  let next = 0;
  const runners = Array.from({ length: Math.min(limit, groups.length) }, async () => {
    while (next < groups.length) {
      const index = next++;
      await worker(groups[index]);
    }
  });
  await Promise.all(runners);
}

/** 异步跑 helper：多个邮箱能同时等，慢邮箱不占其他邮箱的墙钟时间。 */
function spawnAsync(python, argv, options) {
  return new Promise((resolve) => {
    const child = spawn(python, argv, { windowsHide: true });
    // spawn 的 encoding 选项不作用于流：显式 setEncoding，避免多字节字符跨块被切断。
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", () => {}); // 排空，别让日志堵满管道
    let stdout = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, options.timeout);
    child.stdout?.on("data", (chunk) => {
      stdout += chunk;
      if (Buffer.byteLength(stdout) > MAX_HELPER_STDOUT) child.kill();
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ error, status: null, stdout });
    });
    child.on("close", (status, signal) => {
      clearTimeout(timer);
      if (timedOut) {
        resolve({
          error: Object.assign(new Error("spawn ETIMEDOUT"), { code: "ETIMEDOUT" }),
          status: null,
          signal: "SIGTERM",
          stdout,
        });
      } else if (Buffer.byteLength(stdout) > MAX_HELPER_STDOUT) {
        resolve({
          error: Object.assign(new Error("spawn ENOBUFS"), { code: "ENOBUFS" }),
          status: null,
          stdout,
        });
      } else {
        resolve({ status, signal, stdout });
      }
    });
  });
}

/** 默认实现：异步调 Python helper，只取 stdout 最后一条 JSON 行。
 *  deps.spawnSync 可注入假 spawn（返回对象或 Promise 都行），测试不启动 Python。 */
export async function defaultRunEmail(args, deps = {}) {
  const python = deps.pythonPath || process.env.DOT_PYTHON || "python";
  const helper = deps.helperPath || HELPER;
  const spawnFn = deps.spawnSync || spawnAsync;
  const timeoutMs = deps.timeoutMs ?? MAIL_TIMEOUT_MS;
  const action = deps.action || "";
  const who = () => callPrefix(args, action);
  const argv = ["-I", helper];
  if (action === "list" || action === "read") argv.push("--budget-ms", String(innerBudgetMs(timeoutMs)));
  argv.push(...args);
  let result;
  try {
    result = await spawnFn(python, argv, { encoding: "utf8", windowsHide: true, timeout: timeoutMs });
  } catch {
    return { ok: false, error: "spawn_failed", message: `${who()}：helper 没启动起来` };
  }
  if (result?.error?.code === "ETIMEDOUT") {
    return { ok: false, error: "timeout", message: `${who()}：helper 超过 ${timeoutMs} 毫秒没结束，已中止` };
  }
  if (result?.error?.code === "ENOBUFS") {
    const limitMb = Math.floor(MAX_HELPER_STDOUT / (1024 * 1024));
    return { ok: false, error: "output_too_large", message: `${who()}：helper 输出超过 ${limitMb} MB，已中止` };
  }
  if (result.error) {
    return { ok: false, error: "spawn_failed", message: `${who()}：helper 没启动起来` };
  }
  if (result.status !== 0) {
    return { ok: false, error: "helper_failed", message: `${who()}：helper 退出码 ${result.status}` };
  }
  const lines = String(result.stdout ?? "")
    .trim()
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const jsonLine = lines.reverse().find((line) => line.startsWith("{"));
  if (!jsonLine) {
    return { ok: false, error: "bad_helper_output", message: `${who()}：helper 没回 JSON` };
  }
  try {
    return JSON.parse(jsonLine);
  } catch {
    return { ok: false, error: "bad_helper_output", message: `${who()}：helper 回的 JSON 读不懂` };
  }
}

/** helper 异常/ok:false 都转成结构化错误，不往外抛栈。 */
async function safeCall(runEmail, args, deps) {
  try {
    const out = await runEmail(args, deps);
    if (out && typeof out === "object" && out.ok === true) return out;
    return {
      ok: false,
      error: out?.error || "helper_failed",
      message: out?.message || "邮箱 helper 没回有效结果",
    };
  } catch {
    return { ok: false, error: "spawn_failed", message: `${callPrefix(args, deps?.action || "")}：邮箱 helper 调用失败` };
  }
}

const DIGEST_RETRYABLE = new Set(["timeout", "imap_timeout", "imap_connect_failed", "imap_io_error", "imap_busy"]);

/** 日报自己的单层重试：只给 list/read，且最多一次，不额外等待。 */
async function safeCallOnce(runEmail, args, deps) {
  const first = await safeCall(runEmail, args, deps);
  if (first.ok === true) return first;
  if (!DIGEST_RETRYABLE.has(String(first.error))) return first;
  return await safeCall(runEmail, args, deps);
}

function errorInfo(out) {
  return {
    code: String(out?.error || "helper_failed"),
    message: String(out?.message || "邮箱 helper 没回有效结果"),
  };
}

function errorText(info) {
  return `${info.code}：${info.message}`;
}

function normalize(value) {
  return String(value ?? "").trim().toLocaleLowerCase();
}

function findMeta(token, metas) {
  const matches = metas.filter((meta) =>
    [meta.id, meta.label, meta.address].some((field) => normalize(field) === normalize(token)),
  );
  return matches.length === 1 ? matches[0] : null;
}

function dateValue(message) {
  const time = Date.parse(String(message.date ?? ""));
  return Number.isFinite(time) ? time : -Infinity;
}

function emptyData(args, window, error) {
  return {
    ok: false,
    error,
    window,
    accounts: [],
    messages: [],
    totals: { accounts: 0, mails: 0, unread: 0, attachments: 0, failedAccounts: 0 },
    failures: [],
  };
}

/**
 * 汇总核心。runEmail(args) 可注入（测试用假 helper，不联网）；返回单个 data 对象。
 */
export async function buildMailDigest({ args, now = new Date(), runEmail = defaultRunEmail } = {}) {
  const window = computeWindow({ ...args, now });
  const accountsOut = await safeCall(runEmail, ["accounts"], { action: "accounts" });
  if (accountsOut.ok !== true) {
    const info = errorInfo(accountsOut);
    return emptyData(args, window, `未配置邮箱账号：读取账号列表失败（${errorText(info)}）`);
  }
  const metas = Array.isArray(accountsOut.accounts) ? accountsOut.accounts : [];
  if (metas.length === 0) {
    return emptyData(args, window, "未配置邮箱账号：email.json 里没有可用账号，请先运行 email-setup");
  }

  const targets = args.accounts.length > 0
    ? [...new Set(args.accounts.map((token) => normalize(token)))].map((token) => ({ token, meta: findMeta(token, metas) }))
    : metas.map((meta) => ({ token: meta.id, meta }));

  // 同 host 的账号必须串行：email.py 用 8 秒文件锁防同 host 并发；不同 host 才并行，
  // 且最多 MAX_HOST_WORKERS 组同时在跑。任一账号拿不到 host 就整体串行。
  const listOne = async ({ token, meta }) => {
    const out = await safeCallOnce(runEmail, [
      "--account", token,
      "list",
      "--since", window.since,
      "--before", window.before,
      "--limit", String(args.limit),
    ], { action: "list" });
    const id = String(out.account || meta?.id || token);
    const label = String(out.account_label || meta?.label || id);
    const address = String(out.account_address || meta?.address || "");
    if (out.ok !== true) {
      const info = errorInfo(out);
      return {
        account: { id, label, address, status: "error", error: info, total: 0, unread: 0, attachments: 0, messages: [] },
        failure: { id, label, address, ...info },
        accountMessages: [],
      };
    }

    // 账号内按 Message-ID 去重；没有 Message-ID 退回 folder + uid。跨账号不去重。
    const accountMessages = [];
    const seen = new Set();
    for (const raw of Array.isArray(out.messages) ? out.messages : []) {
      if (!raw || typeof raw !== "object") continue;
      const messageId = typeof raw.message_id === "string" ? raw.message_id.trim() : "";
      const key = messageId ? `mid:${messageId}` : `uid:${String(raw.folder ?? "")}\u0000${String(raw.uid ?? "")}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const message = {
        account: id,
        address,
        uid: raw.uid,
        folder: raw.folder,
        subject: String(raw.subject ?? ""),
        from: Array.isArray(raw.from) ? raw.from : (raw.from ? [raw.from] : []),
        date: String(raw.date ?? ""),
        seen: Boolean(raw.seen),
        has_attachments: Boolean(raw.has_attachments),
        message_id: messageId,
      };
      accountMessages.push(message);
    }
    return {
      account: {
        id,
        label,
        address,
        status: "ok",
        error: null,
        total: accountMessages.length,
        unread: accountMessages.filter((m) => !m.seen).length,
        attachments: accountMessages.filter((m) => m.has_attachments).length,
        messages: accountMessages,
      },
      failure: null,
      accountMessages,
    };
  };
  const listGroups = groupByHost(targets, ({ meta }) => meta?.imap_host);
  const perAccount = new Array(targets.length);
  await runHostGroups(listGroups.groups, listGroups.allSerial ? 1 : MAX_HOST_WORKERS, async (group) => {
    for (const { item, index } of group) perAccount[index] = await listOne(item);
  });

  const accounts = [];
  const messages = [];
  const failures = [];
  for (const item of perAccount) {
    accounts.push(item.account);
    if (item.failure !== null) failures.push(item.failure);
    for (const message of item.accountMessages) messages.push(message);
  }

  const okAccounts = accounts.filter((a) => a.status === "ok");
  const hostById = new Map();
  for (let i = 0; i < targets.length; i += 1) {
    hostById.set(String(perAccount[i].account.id), hostKey(targets[i].meta?.imap_host));
  }
  const unreadSorted = messages.filter((m) => !m.seen).sort((a, b) => dateValue(b) - dateValue(a));
  // 摘要读取按同一 host 分口径：同 host 串行、不同 host 并行，最多 MAX_HOST_WORKERS 组。
  const readItems = unreadSorted.slice(0, args.bodyTop);
  const readGroups = groupByHost(readItems, (message) => hostById.get(message.account));
  const readOne = async (message) => {
    const out = await safeCallOnce(runEmail, [
      "--account", message.account,
      "read",
      "--uid", String(message.uid),
      "--folder", String(message.folder ?? ""),
      "--peek",
    ], { action: "read" });
    if (out.ok !== true) {
      message.snippet_error = errorText(errorInfo(out));
      return;
    }
    message.snippet = String(out.body ?? "").slice(0, SNIPPET_CHARS);
  };
  await runHostGroups(readGroups.groups, readGroups.allSerial ? 1 : MAX_HOST_WORKERS, async (group) => {
    for (const { item } of group) await readOne(item);
  });

  const data = {
    ok: okAccounts.length > 0,
    error: okAccounts.length > 0 ? "" : "所有邮箱账号都读取失败：" + failures.map((f) => `${f.id}（${errorText(f)}）`).join("；"),
    window,
    accounts,
    messages,
    totals: {
      accounts: accounts.length,
      mails: messages.length,
      unread: messages.filter((m) => !m.seen).length,
      attachments: messages.filter((m) => m.has_attachments).length,
      failedAccounts: failures.length,
    },
    failures,
  };
  return data;
}

function cell(value) {
  return String(value ?? "").replace(/\|/g, "\\|").replace(/\s+/g, " ").trim();
}

function fromText(message) {
  return Array.isArray(message.from) ? message.from.join("、") : String(message.from ?? "");
}

/** Markdown 只列摘要，不贴完整正文。 */
export function renderMarkdown(data) {
  const { window: win, totals: total, accounts, messages, failures } = data;
  const md = [];
  md.push(`# 邮件日报（${win.since} → ${win.before}）`);
  md.push("");
  md.push(
    `账号 ${total.accounts} 个，邮件 ${total.mails} 封（未读 ${total.unread}，带附件 ${total.attachments}），失败账号 ${total.failedAccounts} 个。`,
  );
  md.push("");
  md.push("| 账号 | 地址 | 邮件 | 未读 | 带附件 | 状态 |");
  md.push("|---|---|---:|---:|---:|---|");
  for (const account of accounts) {
    md.push(
      `| ${cell(account.label)}（${cell(account.id)}） | ${cell(account.address)} | ${account.total} | ${account.unread} | ${account.attachments} | ${account.status === "ok" ? "正常" : "失败"} |`,
    );
  }

  md.push("");
  md.push("## 需要你看");
  const attention = messages
    .filter((m) => !m.seen || m.has_attachments)
    .sort((a, b) => dateValue(b) - dateValue(a));
  if (attention.length === 0) {
    md.push("没有未读或带附件的邮件。");
  } else {
    for (const message of attention) {
      const flags = [];
      if (!message.seen) flags.push("未读");
      if (message.has_attachments) flags.push("有附件");
      const parts = [
        `[${message.account}] ${fromText(message)}`,
        `《${cell(message.subject) || "（无主题）"}》`,
        `${cell(message.date)}`,
        flags.length ? `（${flags.join("、")}）` : "",
      ];
      let line = `- ${parts.join(" ")}`;
      if ("snippet" in message) line += ` 摘要：${cell(message.snippet) || "（正文为空）"}`;
      if (message.snippet_error) line += ` 摘要读取失败：${cell(message.snippet_error)}`;
      md.push(line);
    }
  }

  md.push("");
  md.push("## 失败账号");
  if (failures.length === 0) {
    md.push("无。");
  } else {
    for (const failure of failures) {
      md.push(`- ${cell(failure.label)}（${cell(failure.id)}${failure.address ? `，${cell(failure.address)}` : ""}）：${cell(failure.code)} — ${cell(failure.message)}`);
    }
  }
  return md.join("\n");
}

/**
 * CLI 入口。依赖可注入（runEmail/now/homeDir/writeFileSync/consoleObj/processObj），
 * 测试不启动 Python、不连邮箱、不碰真实 home。
 */
export async function main(argv = process.argv.slice(2), deps = {}) {
  const {
    runEmail = defaultRunEmail,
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

  const data = await buildMailDigest({ args, now, runEmail });
  const markdown = renderMarkdown(data);
  const errors = [];
  if (!data.ok) errors.push(data.error);

  if (errors.length === 0 && args.save) {
    const dir = join(homeDir, ".allbot", "dot", "reports");
    const file = join(dir, `mail-${data.window.reportDate}.md`);
    try {
      mkdirSync(dir, { recursive: true });
      writeFileSync(file, markdown + "\n", "utf8");
      writeFileSync(join(dir, "mail-latest.md"), markdown + "\n", "utf8");
      if (args.json) consoleObj.error(`已保存：${file}`);
      else consoleObj.log(`已保存：${file}`);
    } catch (error) {
      const message = `保存邮件日报失败：${error?.message || "写文件失败"}`;
      errors.push(message);
      consoleObj.error(message);
    }
  }

  // stdout 全程只写一次：--json 是单条 JSON（失败时带 ok:false,error，
  // 仍保留窗口/失败账号等结构），非 --json 是 markdown；"已保存"提示走 stderr。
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
