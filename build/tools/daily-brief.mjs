#!/usr/bin/env node
/**
 * build/tools/daily-brief.mjs —— 每日总报：账本日报 + 邮件日报 + 微信汇总 + 表格摘要合成一份，按天落盘。
 *
 * 复用 daily-report.mjs / mail-digest.mjs / wechat-digest.mjs / table-digest.mjs，不重写汇总逻辑：
 * - 账本失败是致命错误（exit 1）；邮件全失败不致命（exit 0），
 *   成功账号的汇总照常保留，失败账号由邮件日报的「失败账号」段列出。
 * - 微信默认不接（--wechat 才启用），失败不致命（exit 0）：只在 stderr 提示一行，
 *   失败原因写进总报的 Markdown/JSON，不进 errors。
 * - 表格失败不致命（exit 0）：失败原因写进总报的 Markdown/JSON，不影响账本与邮件。
 * - 四者共用同一个 now 锚点，账本/邮件/微信窗口都是完整自然日（--days 1 即昨天）。
 * - --period day（默认）写 <reportDate>.md + daily-latest.md；
 *   --period week 按 7 个完整自然日汇总，写 week-<start>_<end>.md + weekly-latest.md，
 *   与日报文件完全分开。周报忽略用户传入的 --days（window.days 固定为 7）。
 *
 * 用法：node build/tools/daily-brief.mjs [--period day|week] [--days N] [--complete-days] [--no-mail]
 *   [--mail-limit N] [--mail-body-top N] [--db <路径>] [--json] [--save]
 *   [--table <路径> ...] [--table-max-rows N] [--table-max-cols N]
 *   [--wechat] [--wechat-max-chats N] [--wechat-limit N] [--wechat-snippet N]
 * --json 时 stdout 只有一条 JSON；「已保存」等人类提示一律走 stderr。
 */

import { mkdirSync as realMkdirSync, writeFileSync as realWriteFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";

import { buildDailyReport } from "./daily-report.mjs";
import { buildMailDigest, renderMarkdown as renderMailMarkdown } from "./mail-digest.mjs";
import { buildWechatDigest, renderMarkdown as renderWechatMarkdown } from "./wechat-digest.mjs";
import { buildTableDigest, renderMarkdown as renderTableMarkdown } from "./table-digest.mjs";

class ArgError extends Error {}

function clamp(n, min, max) {
  return Math.min(max, Math.max(min, n));
}

function intArg(value, fallback) {
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) ? n : fallback;
}

/** 未知参数抛 ArgError，由 main 转成 exitCode 2（不调 process.exit）。 */
export function parseArgv(argv) {
  const out = {
    days: 1,
    period: "day",
    completeDays: true, // 总报默认就是完整自然日；参数保留给计划任务
    noMail: false,
    mailLimit: 50,
    mailBodyTop: 3,
    db: "",
    json: false,
    save: false,
    tables: [],
    tableMaxRows: 200,
    tableMaxCols: 50,
    wechat: false,
    wechatMaxChats: 10,
    wechatLimit: 200,
    wechatSnippet: 120,
  };
  const next = (index, flag) => {
    const value = argv[index + 1];
    if (value === undefined) throw new ArgError(`${flag} 缺值`);
    return value;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--period") { out.period = next(i, arg); i += 1; }
    else if (arg.startsWith("--period=")) out.period = arg.slice(9);
    else if (arg === "--days") { out.days = intArg(next(i, arg), 1); i += 1; }
    else if (arg.startsWith("--days=")) out.days = intArg(arg.slice(7), 1);
    else if (arg === "--complete-days") out.completeDays = true;
    else if (arg === "--no-mail") out.noMail = true;
    else if (arg === "--mail-limit") { out.mailLimit = intArg(next(i, arg), 50); i += 1; }
    else if (arg.startsWith("--mail-limit=")) out.mailLimit = intArg(arg.slice(13), 50);
    else if (arg === "--mail-body-top") { out.mailBodyTop = intArg(next(i, arg), 3); i += 1; }
    else if (arg.startsWith("--mail-body-top=")) out.mailBodyTop = intArg(arg.slice(16), 3);
    else if (arg === "--db") { out.db = next(i, arg); i += 1; }
    else if (arg.startsWith("--db=")) out.db = arg.slice(5);
    else if (arg === "--json") out.json = true;
    else if (arg === "--save") out.save = true;
    else if (arg === "--table") { out.tables.push(next(i, arg)); i += 1; }
    else if (arg.startsWith("--table=")) out.tables.push(arg.slice(8));
    else if (arg === "--table-max-rows") { out.tableMaxRows = intArg(next(i, arg), 200); i += 1; }
    else if (arg.startsWith("--table-max-rows=")) out.tableMaxRows = intArg(arg.slice(17), 200);
    else if (arg === "--table-max-cols") { out.tableMaxCols = intArg(next(i, arg), 50); i += 1; }
    else if (arg.startsWith("--table-max-cols=")) out.tableMaxCols = intArg(arg.slice(17), 50);
    else if (arg === "--wechat") out.wechat = true;
    else if (arg === "--wechat-max-chats") { out.wechatMaxChats = intArg(next(i, arg), 10); i += 1; }
    else if (arg.startsWith("--wechat-max-chats=")) out.wechatMaxChats = intArg(arg.slice(19), 10);
    else if (arg === "--wechat-limit") { out.wechatLimit = intArg(next(i, arg), 200); i += 1; }
    else if (arg.startsWith("--wechat-limit=")) out.wechatLimit = intArg(arg.slice(15), 200);
    else if (arg === "--wechat-snippet") { out.wechatSnippet = intArg(next(i, arg), 120); i += 1; }
    else if (arg.startsWith("--wechat-snippet=")) out.wechatSnippet = intArg(arg.slice(17), 120);
    else throw new ArgError(`未知参数：${arg}`);
  }
  if (out.period !== "day" && out.period !== "week") {
    throw new ArgError(`非法 period：${out.period}（仅支持 day|week）`);
  }
  if (out.period === "week") out.days = 7; // 周报固定 7 个完整自然日，忽略 --days
  out.days = Math.max(1, out.days);
  out.mailLimit = clamp(out.mailLimit, 1, 100);
  out.mailBodyTop = Math.max(0, out.mailBodyTop);
  out.tableMaxRows = clamp(out.tableMaxRows, 1, 1000);
  out.tableMaxCols = clamp(out.tableMaxCols, 1, 200);
  out.wechatMaxChats = clamp(out.wechatMaxChats, 1, 50);
  out.wechatLimit = clamp(out.wechatLimit, 1, 1000);
  out.wechatSnippet = clamp(out.wechatSnippet, 20, 500);
  return out;
}

/**
 * 把子文档的标题降一级：# → ##、## → ###，
 * 这样一份总报里只有顶层那一个 H1。最多到 ###### 不再加深。
 */
export function demoteHeadings(markdown) {
  return String(markdown ?? "").replace(/^(#{1,6})(?=[\s])/gm, (_match, hashes) =>
    "#".repeat(Math.min(6, hashes.length + 1)),
  );
}

/**
 * 子文档嵌入总报：去掉自带的 H1（标题已由总报小节标题承担），其余标题降一级。
 * 表格与微信共用，避免总报里出现第二个 H1、或重复「微信/表格」标题。
 */
export function embedMarkdown(markdown) {
  const lines = String(markdown ?? "").split(/\r?\n/);
  const kept = [];
  let droppedH1 = false;
  for (const line of lines) {
    if (!droppedH1 && /^#\s/.test(line)) {
      droppedH1 = true;
      continue;
    }
    kept.push(line);
  }
  // 去掉 H1 后清掉紧随其后的空行，避免小节标题下出现多余空行。
  while (kept.length > 0 && kept[0] === "") kept.shift();
  return demoteHeadings(kept.join("\n"));
}

/**
 * 表格摘要在总报里挂在 `### 表格：<文件名>` 小节下：
 * 去掉自带的 H1（标题已由小节标题承担），其余标题降一级。
 */
export function embedTableMarkdown(data) {
  return embedMarkdown(renderTableMarkdown(data));
}

function localDateText(date) {
  const d = date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** 把本地 YYYY-MM-DD 解析成本地 00:00 的 Date；非法输入返回 null。 */
function parseLocalDate(text) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(text ?? ""));
  if (!m) return null;
  const date = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return Number.isNaN(date.getTime()) ? null : date;
}

/** 周报起点：end（报告日，完整天模式为昨天）往前 6 天，共 7 个完整自然日。 */
export function weekStartDate(reportDate) {
  const end = parseLocalDate(reportDate);
  if (!end) return reportDate;
  end.setDate(end.getDate() - 6); // 本地日期运算，自动跨月/跨年，无 UTC 偏移
  return localDateText(end);
}

/**
 * 组装总报 Markdown。邮件失败时仍完整渲染 mailData（成功账号 + 失败账号都在）。
 * 段落固定顺序：任务与花费 → 邮件 → 微信 → 表格。
 * period=week 时用 startDate ~ endDate（含端点）作标题；day 时标题只看 reportDate。
 * 子报告标题降级逻辑保持不变。
 */
export function composeMarkdown({
  reportDate,
  ledger,
  mail,
  noMail,
  wechat = null,
  noWechat = false,
  wechatSnippet = 120,
  renderWechat = renderWechatMarkdown,
  tables = [],
  period = "day",
  startDate = "",
  endDate = "",
}) {
  const title = period === "week"
    ? `# Charlie 每周总报（${startDate} ~ ${endDate || reportDate}）`
    : `# Charlie 每日总报（${reportDate}）`;
  const md = [title, "", "## 任务与花费", ""];
  if (ledger?.ok && ledger.markdown) md.push(demoteHeadings(ledger.markdown));
  else md.push(ledger?.error || "账本日报不可用。");
  md.push("", "## 邮件", "");
  if (noMail) md.push("本次未包含邮件（--no-mail）");
  else if (mail) md.push(demoteHeadings(renderMailMarkdown(mail)));
  else md.push("本次未包含邮件（账本日报失败，未调用邮件汇总）");

  md.push("", "## 微信", "");
  if (noWechat) md.push("本次未包含微信（--wechat 未给）");
  else if (wechat?.ok === true) {
    // 去掉微信子报告自带的 H1，其余标题降一级，总报只保留顶层一个 H1。
    md.push(embedMarkdown(renderWechat(wechat, wechatSnippet)));
  } else {
    // 失败只写错误码+可读原因，不带栈等内部细节。
    const code = wechat?.errorCode ? `${wechat.errorCode}：` : "";
    md.push(`微信汇总失败：${code}${wechat?.error || wechat?.message || "微信汇总调用失败"}`);
  }

  md.push("", "## 表格", "");
  if (!Array.isArray(tables) || tables.length === 0) {
    md.push("本次未包含表格（--table 未给）");
  } else {
    for (const data of tables) {
      const name = basename(String(data?.file || "")) || "未命名表格";
      md.push(`### 表格：${name}`, "");
      if (data?.ok) {
        md.push(embedTableMarkdown(data));
      } else {
        md.push(`表格读取失败：${data?.error || "unknown_error"}：${data?.message || "表格 helper 没回有效结果"}`);
      }
      md.push("");
    }
  }
  return md.join("\n").trimEnd();
}

/**
 * CLI 入口。依赖全部可注入（buildLedger/buildMail/buildWechat/renderWechat/now/homeDir/mkdirSync/
 * writeFileSync/consoleObj/processObj），测试不启动 Python、不连邮箱、不碰真实 home/微信库。
 */
export async function main(argv = process.argv.slice(2), deps = {}) {
  const {
    buildLedger = buildDailyReport,
    buildMail = buildMailDigest,
    buildWechat = buildWechatDigest,
    renderWechat = renderWechatMarkdown,
    buildTable = buildTableDigest,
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
    return { exitCode: 2, data: null, ledger: null, mail: null, wechat: null, markdown: "", errors: [error.message] };
  }

  const errors = [];
  const dbPath = args.db || join(homeDir, ".allbot", "dot", "ledger", "dot.db");
  let ledger = null;
  let mail = null;
  let wechat = null;
  const tables = [];

  try {
    ledger = buildLedger(dbPath, { days: args.days, now, completeDays: true });
  } catch (error) {
    ledger = { ok: false, error: `账本日报失败：${error?.message || "调用失败"}`, markdown: "", days: args.days, data: null };
  }
  const ledgerFailed = !ledger || ledger.ok !== true;
  if (ledgerFailed) {
    errors.push(ledger?.error || "账本日报失败");
    consoleObj.error(ledger?.error || "账本日报失败");
  }

  // 账本是致命错误：失败时不碰邮箱，直接走失败输出。
  if (!ledgerFailed && !args.noMail) {
    try {
      mail = await buildMail({
        args: { days: args.days, since: "", before: "", accounts: [], limit: args.mailLimit, bodyTop: args.mailBodyTop },
        now,
      });
    } catch (error) {
      mail = null;
    }
    if (!mail || mail.ok !== true) {
      // 邮件全失败不致命：失败原因只在 stderr 提示，账本部分照常出报、exit 0。
      consoleObj.error(`邮件汇总未完全成功：${mail?.error || "邮件日报失败"}`);
    }
  }

  // 微信默认不接；--wechat 才读本地解密库。失败不致命：只在 stderr 提示一行，
  // 结果（含失败原因）留作 Markdown/JSON 输出，不进 errors、不改 exitCode。
  if (args.wechat) {
    try {
      wechat = buildWechat({
        args: {
          days: args.days, since: "", until: "", chats: [],
          maxChats: args.wechatMaxChats, limit: args.wechatLimit, snippet: args.wechatSnippet,
          dbdecrypt: "", json: false, save: false,
        },
        now,
      });
    } catch (error) {
      wechat = { ok: false, errorCode: "wechat_failed", error: error?.message || "微信汇总调用失败" };
    }
    if (!wechat || wechat.ok !== true) {
      consoleObj.error(`微信汇总失败：${wechat?.error || wechat?.message || "微信汇总调用失败"}`);
    }
  }

  // 表格不致命：每张表最多调一次 buildTable，失败结果也保留在 tables 里。
  for (const file of args.tables) {
    let data;
    try {
      data = buildTable({
        args: { file, sheet: "", maxRows: args.tableMaxRows, maxCols: args.tableMaxCols },
      });
    } catch (error) {
      data = {
        ok: false,
        error: "table_failed",
        message: error?.message || "表格摘要调用失败",
        file,
        sheet: "",
        sheets: [],
        row_count: 0,
        col_count: 0,
        truncated_rows: false,
        truncated_cols: false,
        headers: [],
        columns: [],
        sample: [],
      };
    }
    tables.push(data);
    if (!data?.ok) {
      // 表格失败只提示，不计入 errors，不影响 exitCode。
      consoleObj.error(`表格读取失败：${data?.error || "unknown_error"}：${data?.message || "未知错误"}`);
    }
  }

  const reportDate = ledger?.data?.reportDate || mail?.window?.reportDate || localDateText(now);
  const startDate = weekStartDate(reportDate);
  const endDate = reportDate;
  const markdown = composeMarkdown({
    reportDate, ledger, mail, noMail: args.noMail,
    wechat, noWechat: !args.wechat, wechatSnippet: args.wechatSnippet, renderWechat,
    tables, period: args.period, startDate, endDate,
  });

  if (args.save) {
    try {
      const dir = join(homeDir, ".allbot", "dot", "reports");
      mkdirSync(dir, { recursive: true });
      const isWeek = args.period === "week";
      const file = join(dir, isWeek ? `week-${startDate}_${endDate}.md` : `${reportDate}.md`);
      const latest = isWeek ? "weekly-latest.md" : "daily-latest.md";
      writeFileSync(file, markdown + "\n", "utf8");
      writeFileSync(join(dir, latest), markdown + "\n", "utf8");
      consoleObj.error(`已保存：${file}`);
    } catch (error) {
      const message = `保存总${args.period === "week" ? "周" : "日"}报失败：${error?.message || "写文件失败"}`;
      errors.push(message);
      consoleObj.error(message);
    }
  }

  const output = {
    ok: errors.length === 0,
    reportDate,
    window: {
      days: args.days,
      completeDays: true,
      tableCount: tables.length,
      period: args.period,
      wechat: {
        enabled: args.wechat,
        maxChats: args.wechatMaxChats,
        limit: args.wechatLimit,
        snippet: args.wechatSnippet,
      },
      ...(args.period === "week" ? { startDate, endDate } : {}),
    },
    ledger,
    mail,
    wechat,
    tables,
    error: errors.join("；"),
    markdown,
  };

  // stdout 全程只写一次：--json 是单条 JSON，否则是 markdown；提示走 stderr。
  if (args.json) consoleObj.log(JSON.stringify(output, null, 2));
  else if (errors.length === 0) consoleObj.log(markdown);
  else consoleObj.error(output.error);

  const exitCode = errors.length === 0 ? 0 : 1;
  processObj.exitCode = exitCode;
  return { exitCode, data: output, ledger, mail, wechat, tables, markdown, errors };
}

const isDirectRun = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isDirectRun) void main();
