#!/usr/bin/env node
/**
 * build/tools/table-digest.mjs —— 表格摘要：把 CSV/TSV/XLSX/XLSM 汇总成结构化摘要。
 *
 * 数据来源只有 build/tools/table_read.py（只读 helper）；本工具不写源文件。
 * --json 时 stdout 只有一条 JSON，人类提示走 stderr；--save 写到
 * ~/.allbot/dot/reports/table-<文件名>-<本地今天>.md 和 table-latest.md。
 */

import { spawnSync } from "node:child_process";
import { mkdirSync as realMkdirSync, writeFileSync as realWriteFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HELPER = join(dirname(fileURLToPath(import.meta.url)), "table_read.py");
const SAMPLE_LIMIT = 5;

class ArgError extends Error {}

function pad2(n) {
  return String(n).padStart(2, "0");
}

function localDateText(date) {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

function intArg(value, fallback) {
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) ? n : fallback;
}

function clamp(n, min, max) {
  return Math.min(max, Math.max(min, n));
}

/** 未知参数/缺 --file 抛 ArgError，由 main 统一转成 exitCode 2。 */
export function parseArgv(argv) {
  const out = { file: "", sheet: "", maxRows: 200, maxCols: 50, json: false, save: false };
  const next = (index, flag) => {
    const value = argv[index + 1];
    if (value === undefined) throw new ArgError(`${flag} 缺值`);
    return value;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--file") { out.file = next(i, arg); i += 1; }
    else if (arg.startsWith("--file=")) out.file = arg.slice(7);
    else if (arg === "--sheet") { out.sheet = next(i, arg); i += 1; }
    else if (arg.startsWith("--sheet=")) out.sheet = arg.slice(8);
    else if (arg === "--max-rows") { out.maxRows = intArg(next(i, arg), 200); i += 1; }
    else if (arg.startsWith("--max-rows=")) out.maxRows = intArg(arg.slice(11), 200);
    else if (arg === "--max-cols") { out.maxCols = intArg(next(i, arg), 50); i += 1; }
    else if (arg.startsWith("--max-cols=")) out.maxCols = intArg(arg.slice(11), 50);
    else if (arg === "--json") out.json = true;
    else if (arg === "--save") out.save = true;
    else throw new ArgError(`未知参数：${arg}`);
  }
  if (!out.file.trim()) throw new ArgError("缺少必填参数 --file");
  out.maxRows = clamp(out.maxRows, 1, 1000);
  out.maxCols = clamp(out.maxCols, 1, 200);
  return out;
}

/** 默认实现：spawnSync 调 Python helper，只取 stdout 最后一条 JSON 行。 */
function defaultRunReader(args, deps = {}) {
  const python = deps.pythonPath || process.env.DOT_PYTHON || "python";
  let result;
  try {
    result = spawnSync(python, ["-I", HELPER, ...args], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 60_000,
      maxBuffer: 16 * 1024 * 1024,
    });
  } catch (error) {
    return { ok: false, error: "spawn_failed", message: error?.message || "表格 helper 启动失败" };
  }
  if (result.error) {
    return { ok: false, error: "spawn_failed", message: result.error.message };
  }
  if (result.status !== 0) {
    return { ok: false, error: "helper_failed", message: `表格 helper 退出码 ${result.status}` };
  }
  const lines = String(result.stdout ?? "")
    .trim()
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const jsonLine = lines.reverse().find((line) => line.startsWith("{"));
  if (!jsonLine) {
    return { ok: false, error: "bad_helper_output", message: "表格 helper 没回 JSON" };
  }
  try {
    return JSON.parse(jsonLine);
  } catch {
    return { ok: false, error: "bad_helper_output", message: "表格 helper 回的 JSON 读不懂" };
  }
}

/** helper 异常/ok:false 都转成结构化错误，不往外抛栈。 */
function safeCall(runReader, args) {
  try {
    const out = runReader(args);
    if (out && typeof out === "object" && out.ok === true) return out;
    return {
      ok: false,
      error: out?.error || "helper_failed",
      message: out?.message || "表格 helper 没回有效结果",
    };
  } catch (error) {
    return { ok: false, error: "spawn_failed", message: error?.message || "表格 helper 调用失败" };
  }
}

function isEmpty(value) {
  return value === null || value === undefined || (typeof value === "string" && value.trim() === "");
}

/** 数字解析：数字本身或纯数字字符串（允许首尾空白、千分位逗号）。 */
function numberValue(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "string") return null;
  const text = value.trim().replace(/,/g, "");
  if (!text) return null;
  const n = Number(text);
  return Number.isFinite(n) ? n : null;
}

/** helper 已把 date/datetime 转成 ISO 字符串；这里只识别常见日期文本。 */
function isDateText(value) {
  if (typeof value !== "string") return false;
  return /^\d{4}[-/]\d{1,2}[-/]\d{1,2}(?:[T\s].*)?$/.test(value.trim());
}

function rounded(n) {
  return Math.round(n * 1e6) / 1e6;
}

function valueKind(value) {
  if (numberValue(value) !== null) return "number";
  if (isDateText(value)) return "date";
  return "text";
}

function columnDigest(headers, rows, index) {
  const name = String(headers[index] ?? "");
  const values = rows.map((row) => (Array.isArray(row) ? row[index] : undefined));
  const present = values.filter((value) => !isEmpty(value));
  const kinds = new Set(present.map(valueKind));
  let type = "empty";
  if (kinds.size === 1) type = [...kinds][0];
  else if (kinds.size > 1) type = "mixed";

  const column = { name, index, type, empty: values.length - present.length };
  if (type === "number") {
    const numbers = present.map(numberValue).filter((n) => n !== null);
    if (numbers.length > 0) {
      const sum = numbers.reduce((acc, n) => acc + n, 0);
      column.min = rounded(Math.min(...numbers));
      column.max = rounded(Math.max(...numbers));
      column.avg = rounded(sum / numbers.length);
      column.sum = rounded(sum);
    } else {
      column.min = null;
      column.max = null;
      column.avg = null;
      column.sum = null;
    }
  }
  if (type === "text" || type === "mixed") {
    const counts = new Map();
    for (const value of present) {
      const key = String(value);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    column.top = [...counts.entries()]
      .sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0])))
      .slice(0, SAMPLE_LIMIT)
      .map(([value, count]) => ({ value, count }));
  }
  return column;
}

/** 汇总核心。runReader(args) 可注入（测试用假 helper，不启动 Python）。 */
export function buildTableDigest({ args, runReader = defaultRunReader } = {}) {
  const readerArgs = [
    "--file", args.file,
    "--max-rows", String(args.maxRows),
    "--max-cols", String(args.maxCols),
  ];
  if (args.sheet) readerArgs.push("--sheet", args.sheet);
  const out = safeCall(runReader, readerArgs);
  if (out.ok !== true) {
    return {
      ok: false,
      error: String(out.error || "helper_failed"),
      message: String(out.message || "表格 helper 没回有效结果"),
      file: args.file,
      sheet: args.sheet || "",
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

  const headers = Array.isArray(out.headers) ? out.headers.map(String) : [];
  const rows = Array.isArray(out.rows) ? out.rows.filter((row) => Array.isArray(row)) : [];
  const columns = headers.map((_, index) => columnDigest(headers, rows, index));
  return {
    ok: true,
    file: String(out.file || args.file),
    sheet: String(out.sheet || args.sheet || ""),
    sheets: Array.isArray(out.sheets) ? out.sheets.map(String) : [],
    row_count: Number.isFinite(out.row_count) ? out.row_count : rows.length,
    col_count: Number.isFinite(out.col_count) ? out.col_count : headers.length,
    truncated_rows: Boolean(out.truncated_rows),
    truncated_cols: Boolean(out.truncated_cols),
    headers,
    columns,
    sample: rows.slice(0, SAMPLE_LIMIT),
  };
}

function cell(value) {
  return String(value ?? "").replace(/\|/g, "\\|").replace(/\s+/g, " ").trim();
}

function columnStat(column) {
  if (column.type === "number") {
    const suffix = column.sum === null ? "" : `，合计 ${column.sum}`;
    return `${column.min} ~ ${column.max}（avg ${column.avg}${suffix}）`;
  }
  if (Array.isArray(column.top) && column.top.length > 0) {
    return "Top：" + column.top.map((item) => `${item.value}(${item.count})`).join("、");
  }
  return "—";
}

/** Markdown 只列摘要和前 5 行样例，不贴整张表。 */
export function renderMarkdown(data) {
  const md = [];
  md.push(`# 表格摘要（${cell(basename(data.file || "")) || "未命名表格"}）`);
  md.push("");
  md.push(`- Sheet：${cell(data.sheet) || "（默认）"}`);
  md.push(`- 行数：${data.row_count}，列数：${data.col_count}`);
  md.push(`- 截断：行${data.truncated_rows ? "是" : "否"}，列${data.truncated_cols ? "是" : "否"}`);
  if (Array.isArray(data.sheets) && data.sheets.length > 0) {
    md.push(`- 工作表：${data.sheets.map(cell).join("、")}`);
  }
  md.push("");
  md.push("## 列摘要");
  md.push("| 列名 | 类型 | 空值 | 统计 |");
  md.push("|---|---|---:|---|");
  for (const column of data.columns) {
    md.push(`| ${cell(column.name)} | ${cell(column.type)} | ${column.empty} | ${cell(columnStat(column))} |`);
  }
  md.push("");
  md.push("## 前 5 行样例");
  if (data.sample.length === 0) {
    md.push("没有数据行。");
  } else {
    md.push(`| ${data.headers.map(cell).join(" | ")} |`);
    md.push(`|${data.headers.map(() => "---").join("|")}|`);
    for (const row of data.sample) {
      md.push(`| ${data.headers.map((_, i) => cell(row[i])).join(" | ")} |`);
    }
  }
  return md.join("\n");
}

/** 文件名安全化：去掉扩展名，只留中文/字母/数字/._-，其余折叠成 _。 */
export function safeFileName(file) {
  const stem = basename(String(file || "")).replace(/\.[^.]+$/, "");
  const cleaned = stem.replace(/[^A-Za-z0-9\u4e00-\u9fff._-]+/g, "_").replace(/_+/g, "_").replace(/^_+|_+$/g, "");
  if (!cleaned || /^\.+$/.test(cleaned)) return "table";
  return cleaned;
}

/**
 * CLI 入口。依赖可注入（runReader/now/homeDir/mkdirSync/writeFileSync/
 * consoleObj/processObj），测试不启动 Python、不碰真实 home。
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

  const data = buildTableDigest({ args, runReader });
  const markdown = renderMarkdown(data);
  const errors = [];
  if (!data.ok) errors.push(`${data.error}：${data.message}`);

  if (data.ok && args.save) {
    const dir = join(homeDir, ".allbot", "dot", "reports");
    const file = join(dir, `table-${safeFileName(args.file)}-${localDateText(now)}.md`);
    try {
      mkdirSync(dir, { recursive: true });
      writeFileSync(file, markdown + "\n", "utf8");
      writeFileSync(join(dir, "table-latest.md"), markdown + "\n", "utf8");
      consoleObj.error(`已保存：${file}`);
    } catch (error) {
      const message = `保存表格摘要失败：${error?.message || "写文件失败"}`;
      errors.push(message);
      consoleObj.error(message);
    }
  }

  // stdout 全程只写一次：--json 是单条 JSON（失败时带 ok:false,error），
  // 非 --json 成功是 markdown；"已保存"提示走 stderr。
  if (args.json) {
    const common = { markdown };
    const output = errors.length > 0
      ? { ...data, ...common, ok: false, error: errors.join("；"), message: errors.join("；") }
      : { ...data, ...common };
    consoleObj.log(JSON.stringify(output, null, 2));
  } else if (errors.length === 0) {
    consoleObj.log(markdown);
  } else {
    consoleObj.error(errors.join("；"));
  }

  const exitCode = errors.length === 0 ? 0 : 1;
  processObj.exitCode = exitCode;
  return { exitCode, data, markdown, errors };
}

const isDirectRun = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isDirectRun) void main();
